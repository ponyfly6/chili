//! bubblewrap argument planning (design §4, §8.3).
//!
//! Layout inside the sandbox:
//! - `/` is the host root, read-only (`--ro-bind / /`): whole-disk read.
//! - `/dev` is a minimal devtmpfs, `/dev/shm` a private tmpfs, `/proc` fresh.
//! - `/tmp` is the host-created private temp directory (or a tmpfs); the host
//!   `/tmp` stays readable at `/run/chili/host-tmp`.
//! - `/run` is rebuilt as a read-only tmpfs re-binding every host entry, so
//!   `/run/chili` can exist without writing to the host (and `/run/WSL` can be
//!   left out on WSL2).
//! - Write roots are bound read-write. Protected objects inside them are bound
//!   read-only on top; their ancestor directories inside the write root are
//!   bound onto themselves so `rename`/`rmdir` of them fails with `EBUSY`.
//!   Absent protected objects get a placeholder: `/dev/null` for files, an
//!   empty read-only tmpfs for directories.
//!
//! Mount ordering and the placeholder technique follow Codex
//! `linux-sandbox/src/bwrap.rs` (Apache-2.0).

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use crate::error::{Error, Result};
use crate::placeholders::{self, Claim, PlaceholderKind, Registration};
use crate::policy::{normalized_absolute, SandboxPolicy, TargetKind};
use crate::prescan;
use crate::write_targets::{self, Created};

pub const HOST_TMP_VIEW: &str = "/run/chili/host-tmp";
/// The helper itself, read-only at a fixed path inside every sandbox. Its host
/// location may be masked there (`/tmp`, `/dev/shm`, ...), and the probe runs
/// it as the sandboxed command.
pub const HELPER_VIEW: &str = "/run/chili/bin/chili-linux-sandbox";

#[derive(Debug, Clone)]
pub struct MountOptions {
    pub mount_proc: bool,
    pub disable_userns: bool,
    pub mask_wsl: bool,
    pub hardlink_prescan: bool,
    /// Host path of this helper binary, bound at `HELPER_VIEW`.
    pub helper_exe: Option<PathBuf>,
}

pub struct MountPlan {
    pub args: Vec<OsString>,
    /// Mount points whose disappearance means a protection was lost.
    pub expected_mounts: Vec<PathBuf>,
    pub placeholders: Vec<Registration>,
    /// Each write root and the inode the sandbox must see mounted there.
    pub root_identities: Vec<(PathBuf, u64, u64)>,
    /// Objects created on the host for pending grants.
    pub created: Vec<Created>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Op {
    // Ordering within the same path: ancestors first, protections last.
    AncestorBind,
    ReadOnly,
    PlaceholderFile,
    PlaceholderDir,
    MaskDir,
    MaskFile,
}

fn depth(path: &Path) -> usize {
    path.components().count()
}

fn canonical_existing(raw: &str, what: &str) -> Result<PathBuf> {
    let path = normalized_absolute(raw, what)?;
    let canonical = std::fs::canonicalize(&path).map_err(|err| Error::policy(format!("{what} {raw}: {err}")))?;
    if canonical != path {
        return Err(Error::policy(format!("{what} must be canonical (no symlinks): {raw} resolves to {}", canonical.display())));
    }
    Ok(path)
}

/// Walk `path` from `/`; report the first missing component and refuse
/// symlinks below `root` (a mutable symlink makes any mount racy).
fn first_missing_component(path: &Path, root: &Path) -> Result<Option<PathBuf>> {
    let mut current = PathBuf::from("/");
    for component in path.components() {
        let Component::Normal(part) = component else { continue };
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() && current.starts_with(root) {
                    return Err(Error::policy(format!(
                        "protected object {} goes through a symlink inside a write root ({}); refusing to start",
                        path.display(),
                        current.display()
                    )));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Some(current)),
            Err(err) => return Err(Error::io(format!("stat {}", current.display()), err)),
        }
    }
    Ok(None)
}

fn push(args: &mut Vec<OsString>, items: &[&str]) {
    args.extend(items.iter().map(OsString::from));
}

fn push_path(args: &mut Vec<OsString>, flag: &str, src: &Path, dst: &Path) {
    args.push(flag.into());
    args.push(src.as_os_str().to_owned());
    args.push(dst.as_os_str().to_owned());
}

fn run_rebuild_args(args: &mut Vec<OsString>, options: &MountOptions) {
    let Ok(meta) = std::fs::symlink_metadata("/run") else { return };
    if !meta.is_dir() {
        return;
    }
    push(args, &["--tmpfs", "/run"]);
    let mut entries: Vec<_> = std::fs::read_dir("/run").map(|it| it.flatten().collect()).unwrap_or_default();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name();
        if name == "chili" || (options.mask_wsl && name == "WSL") {
            continue;
        }
        let path = entry.path();
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if let Ok(target) = std::fs::read_link(&path) {
                    args.push("--symlink".into());
                    args.push(target.into_os_string());
                    args.push(path.into_os_string());
                }
            }
            Ok(_) => push_path(args, "--ro-bind-try", &path, &path),
            Err(_) => {}
        }
    }
    push(args, &["--dir", "/run/chili"]);
    if Path::new("/tmp").is_dir() {
        push(args, &["--ro-bind", "/tmp", HOST_TMP_VIEW]);
    }
    if let Some(exe) = &options.helper_exe {
        push(args, &["--dir", "/run/chili/bin"]);
        push_path(args, "--ro-bind", exe, Path::new(HELPER_VIEW));
    }
    push(args, &["--remount-ro", "/run"]);
}

struct WriteRoot {
    path: PathBuf,
    kind: TargetKind,
}

fn containing_root<'a>(roots: &'a [WriteRoot], path: &Path) -> Option<&'a WriteRoot> {
    roots
        .iter()
        .filter(|root| match root.kind {
            TargetKind::Tree => path.starts_with(&root.path),
            TargetKind::File => path == root.path,
        })
        .max_by_key(|root| depth(&root.path))
}

/// Host `/tmp` is replaced by the private tmp; a cwd that only exists in the
/// host `/tmp` is reachable read-only through the host-tmp view.
fn cwd_view(cwd: &Path, roots: &[WriteRoot], private_tmp: Option<&Path>) -> PathBuf {
    if let Some(tmp) = private_tmp {
        if let Ok(rel) = cwd.strip_prefix(tmp) {
            return Path::new("/tmp").join(rel);
        }
    }
    if containing_root(roots, cwd).is_some() {
        return cwd.to_path_buf();
    }
    match cwd.strip_prefix("/tmp") {
        Ok(rel) => Path::new(HOST_TMP_VIEW).join(rel),
        Err(_) => cwd.to_path_buf(),
    }
}

pub fn plan(policy: &SandboxPolicy, cwd: &Path, options: &MountOptions) -> Result<MountPlan> {
    let mut created = Vec::new();
    match plan_with(policy, cwd, options, &mut created) {
        Ok(mut plan) => {
            plan.created = created;
            Ok(plan)
        }
        Err(err) => {
            // Nothing will run: undo the pending grants created so far.
            write_targets::remove_untouched(created);
            Err(err)
        }
    }
}

fn plan_with(policy: &SandboxPolicy, cwd: &Path, options: &MountOptions, created: &mut Vec<Created>) -> Result<MountPlan> {
    let fs = &policy.filesystem;
    if !fs.read_all {
        return Err(Error::unsupported("filesystem.readAll=false is not supported (phase one is whole-disk read)".into()));
    }

    let resolved = fs.write_roots.iter().map(|root| write_targets::resolve(root, created)).collect::<Result<Vec<_>>>()?;
    let root_identities: Vec<(PathBuf, u64, u64)> = resolved.iter().map(|root| (root.path.clone(), root.dev, root.ino)).collect();
    let mut roots: Vec<WriteRoot> = resolved.into_iter().map(|root| WriteRoot { path: root.path, kind: root.kind }).collect();
    roots.sort_by_key(|root| depth(&root.path));
    let private_tmp = fs.private_tmp.as_deref().map(|raw| canonical_existing(raw, "privateTmp")).transpose()?;
    if let Some(tmp) = &private_tmp {
        if !tmp.is_dir() {
            return Err(Error::policy(format!("privateTmp {} is not a directory", tmp.display())));
        }
    }

    // Path -> strongest operation for that path.
    let mut ops: BTreeMap<PathBuf, Op> = BTreeMap::new();
    let mut protected_trees: Vec<PathBuf> = Vec::new();
    let mut skip_scan: HashSet<PathBuf> = HashSet::new();
    let mut placeholders: Vec<Registration> = Vec::new();
    let mut ancestors_for: Vec<(PathBuf, PathBuf)> = Vec::new(); // (object, write root)

    for object in &fs.protected_objects {
        let path = normalized_absolute(&object.path, "protected object")?;
        let Some(root) = containing_root(&roots, &path) else { continue }; // already read-only
        let root_path = root.path.clone();
        match first_missing_component(&path, &root_path)? {
            None => {
                let meta = std::fs::symlink_metadata(&path).map_err(|err| Error::io(format!("stat {}", path.display()), err))?;
                // An empty file/dir here may be another helper's placeholder:
                // share it through the refcount instead of binding a source
                // that the other helper may delete before bwrap uses it.
                let kind = if meta.is_dir() { PlaceholderKind::Dir } else { PlaceholderKind::File };
                let empty = if meta.is_dir() { std::fs::read_dir(&path).map(|mut it| it.next().is_none()).unwrap_or(false) } else { meta.is_file() && meta.len() == 0 };
                let claimed = if empty { placeholders::claim(&path, kind)? } else { Claim::Exists };
                match claimed {
                    Claim::Placeholder(registration) => {
                        ops.insert(path.clone(), if kind == PlaceholderKind::File { Op::PlaceholderFile } else { Op::PlaceholderDir });
                        placeholders.push(registration);
                    }
                    Claim::Exists => {
                        if meta.is_dir() {
                            protected_trees.push(path.clone());
                        }
                        ops.insert(path.clone(), Op::ReadOnly);
                    }
                }
                skip_scan.insert(path.clone());
                ancestors_for.push((path, root_path));
            }
            Some(missing) => {
                if !missing.starts_with(&root_path) {
                    continue; // parent outside the write roots: cannot be created anyway
                }
                let kind = if missing == path && object.kind == TargetKind::File { PlaceholderKind::File } else { PlaceholderKind::Dir };
                match placeholders::claim(&missing, kind)? {
                    Claim::Placeholder(registration) => {
                        ops.insert(missing.clone(), if kind == PlaceholderKind::File { Op::PlaceholderFile } else { Op::PlaceholderDir });
                        placeholders.push(registration);
                    }
                    Claim::Exists => {
                        ops.insert(missing.clone(), Op::ReadOnly);
                    }
                }
                skip_scan.insert(missing.clone());
                ancestors_for.push((missing, root_path));
            }
        }
    }

    for raw in &fs.protected_ancestors {
        let path = normalized_absolute(raw, "protected ancestor")?;
        if let Some(root) = containing_root(&roots, &path) {
            if path != root.path {
                if let Ok(meta) = std::fs::symlink_metadata(&path) {
                    if meta.is_dir() {
                        ops.entry(path).or_insert(Op::AncestorBind);
                    }
                }
            }
        }
    }
    for (object, root) in ancestors_for {
        let mut current = object.parent().map(Path::to_path_buf);
        while let Some(dir) = current {
            if dir == root || !dir.starts_with(&root) {
                break;
            }
            ops.entry(dir.clone()).or_insert(Op::AncestorBind);
            current = dir.parent().map(Path::to_path_buf);
        }
    }

    for raw in &fs.deny_read {
        let path = normalized_absolute(raw, "denyRead path")?;
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => {
                ops.insert(path, Op::MaskDir);
            }
            Ok(meta) if !meta.file_type().is_symlink() => {
                ops.insert(path, Op::MaskFile);
            }
            _ => {}
        }
    }

    if options.hardlink_prescan {
        let mut scan_roots: Vec<PathBuf> = roots.iter().map(|root| root.path.clone()).collect();
        if let Some(tmp) = &private_tmp {
            scan_roots.push(tmp.clone());
        }
        let result = prescan::scan(&scan_roots, &skip_scan, &prescan::Limits::default())?;
        for path in result.files.into_iter().chain(result.trees) {
            ops.entry(path).or_insert(Op::ReadOnly);
        }
    }

    // Ancestors inside an existing protected tree are read-only already.
    ops.retain(|path, op| *op != Op::AncestorBind || !protected_trees.iter().any(|tree| path.starts_with(tree) && path != tree));

    let to_view = |host: &Path| -> PathBuf {
        if let Some(tmp) = &private_tmp {
            if let Ok(rel) = host.strip_prefix(tmp) {
                return Path::new("/tmp").join(rel);
            }
        }
        host.to_path_buf()
    };

    let mut args: Vec<OsString> = Vec::new();
    push(&mut args, &["--unshare-user", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-cgroup-try"]);
    push(&mut args, &["--die-with-parent", "--new-session", "--cap-drop", "ALL", "--as-pid-1"]);
    if options.disable_userns {
        push(&mut args, &["--disable-userns"]);
    }
    push(&mut args, &["--ro-bind", "/", "/", "--dev", "/dev"]);
    if options.mount_proc {
        push(&mut args, &["--proc", "/proc"]);
    }
    push(&mut args, &["--tmpfs", "/dev/shm"]);
    match &private_tmp {
        Some(tmp) => push_path(&mut args, "--bind", tmp, Path::new("/tmp")),
        None => push(&mut args, &["--tmpfs", "/tmp"]),
    }
    run_rebuild_args(&mut args, options);

    let mut expected = Vec::new();
    for root in &roots {
        push_path(&mut args, "--bind", &root.path, &root.path);
        expected.push(root.path.clone());
    }
    let mut ordered: Vec<(PathBuf, Op)> = ops.into_iter().collect();
    ordered.sort_by(|(a, op_a), (b, op_b)| depth(a).cmp(&depth(b)).then(op_a.cmp(op_b)).then(a.cmp(b)));
    for (host, op) in ordered {
        let view = to_view(&host);
        match op {
            Op::AncestorBind => push_path(&mut args, "--bind", &host, &view),
            Op::ReadOnly => push_path(&mut args, "--ro-bind", &host, &view),
            Op::PlaceholderFile | Op::MaskFile => push_path(&mut args, "--ro-bind", Path::new("/dev/null"), &view),
            Op::PlaceholderDir | Op::MaskDir => {
                let perms = if op == Op::MaskDir { "0000" } else { "0555" };
                push(&mut args, &["--perms", perms]);
                args.push("--tmpfs".into());
                args.push(view.clone().into_os_string());
                args.push("--remount-ro".into());
                args.push(view.clone().into_os_string());
            }
        }
        expected.push(view);
    }

    let cwd = normalized_absolute(cwd.to_str().ok_or_else(|| Error::policy("cwd must be UTF-8".into()))?, "cwd")?;
    args.push("--chdir".into());
    args.push(cwd_view(&cwd, &roots, private_tmp.as_deref()).into_os_string());

    Ok(MountPlan { args, expected_mounts: expected, placeholders, root_identities, created: Vec::new() })
}
