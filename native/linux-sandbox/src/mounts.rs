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
    /// The command line: regular files under host `/tmp` named on it stay readable at their path.
    pub argv: Vec<OsString>,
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
    // Ordering within the same path: write roots and ancestors first, protections last.
    WriteRoot,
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

/// Absent Git control files that Git reads as soon as they exist (pointer
/// files, `config.worktree`, include files). Their `.lock` siblings are never
/// read and keep their placeholders, so a write through Git's locking fails.
/// Must match `readsWhenPresent` in packages/tools/src/sandbox/linux/backend.ts.
pub fn reads_when_present(object: &crate::policy::ProtectedObject) -> bool {
    let reason = object.reason.as_deref().unwrap_or("");
    let name = Path::new(&object.path).file_name().and_then(|name| name.to_str()).unwrap_or("");
    matches!(reason, "git-control" | "git-pointer") && !name.ends_with(".lock")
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

/// Defense in depth: a write root inside (or equal to) a protected object would
/// be mounted writable over that object's read-only mount. The policy compiler
/// should never produce one; if it does, refuse the launch. Allowed: paths
/// inside a protected tree's declared exceptions (CHILI_HOME's `memory/`),
/// and a grant for exactly a Git control object (core lifts that protection).
fn refuse_roots_inside_protected(policy: &SandboxPolicy) -> Result<()> {
    let fs = &policy.filesystem;
    for root in &fs.write_roots {
        let path = normalized_absolute(&root.path, "write root")?;
        for object in &fs.protected_objects {
            let protected = normalized_absolute(&object.path, "protected object")?;
            // For a file, anything below it could only exist if it were a directory: refused too.
            if !path.starts_with(&protected) {
                continue;
            }
            // An exception counts only strictly inside its own tree.
            let excepted = object.kind == TargetKind::Tree && object.except.iter().any(|kept| {
                normalized_absolute(kept, "protected exception").is_ok_and(|kept| kept != protected && kept.starts_with(&protected) && path.starts_with(kept))
            });
            let reason = object.reason.as_deref().unwrap_or("protected");
            let exact_git_grant = path == protected && root.is_grant() && matches!(reason, "git-control" | "git-pointer" | "git-hooks");
            if excepted || exact_git_grant {
                continue;
            }
            return Err(Error::policy(format!(
                "write root {} lies inside the protected object {} ({reason}); refusing to start",
                path.display(),
                protected.display()
            )));
        }
    }
    Ok(())
}

fn plan_with(policy: &SandboxPolicy, cwd: &Path, options: &MountOptions, created: &mut Vec<Created>) -> Result<MountPlan> {
    refuse_roots_inside_protected(policy)?;
    let fs = &policy.filesystem;
    if !fs.read_all {
        return Err(Error::unsupported("filesystem.readAll=false is not supported (phase one is whole-disk read)".into()));
    }
    // An exact grant for a Git control object opens that object, as core does (design §4.1);
    // the check above has refused every other protected object at a granted path.
    let granted: HashSet<PathBuf> = fs.write_roots.iter().filter(|root| root.is_grant())
        .filter_map(|root| normalized_absolute(&root.path, "write root").ok()).collect();
    let protected_objects: Vec<&crate::policy::ProtectedObject> = fs.protected_objects.iter()
        .filter(|object| !normalized_absolute(&object.path, "protected object").is_ok_and(|path| granted.contains(&path)))
        .collect();

    // A root inside another tree root (and not inside a protected tree) is already
    // writable once its protection is lifted: mounting it separately would turn
    // Git's lock-and-rename into EEXIST/EBUSY. It is still kind- and identity-checked.
    let tree_roots: Vec<PathBuf> = fs.write_roots.iter().filter(|root| root.kind == TargetKind::Tree)
        .filter_map(|root| normalized_absolute(&root.path, "write root").ok()).collect();
    let protected_trees_in_policy: Vec<PathBuf> = protected_objects.iter().filter(|object| object.kind == TargetKind::Tree)
        .filter_map(|object| normalized_absolute(&object.path, "protected object").ok()).collect();
    let mut resolved = Vec::new();
    for root in &fs.write_roots {
        let path = normalized_absolute(&root.path, "write root")?;
        let covered = tree_roots.iter().any(|tree| tree != &path && path.starts_with(tree))
            && !protected_trees_in_policy.iter().any(|tree| path.starts_with(tree));
        if covered {
            write_targets::validate_covered(root)?;
        } else {
            resolved.push(write_targets::resolve(root, created)?);
        }
    }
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

    for object in protected_objects {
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
                if missing == path && object.kind == TargetKind::File && reads_when_present(object) {
                    // Git reads these as soon as they exist, so any placeholder breaks it
                    // (defect D5). The Host checks them after the tree ends and quarantines
                    // what was created; renames of their ancestors stay blocked.
                    ancestors_for.push((missing, root_path));
                    continue;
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

    // Regular files under host /tmp named on the command line (a Git helper's patch
    // file, a script) are read-only at the same path in the private /tmp.
    let mut host_tmp_files = 0;
    for arg in options.argv.iter().skip(1) {
        let Some(text) = arg.to_str() else { continue };
        let Ok(path) = normalized_absolute(text, "argument") else { continue };
        if !path.starts_with("/tmp") || path == Path::new("/tmp") || host_tmp_files >= 16 {
            continue;
        }
        if containing_root(&roots, &path).is_some() || private_tmp.as_deref().is_some_and(|tmp| path.starts_with(tmp)) {
            continue;
        }
        let regular = std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file());
        if regular && std::fs::canonicalize(&path).is_ok_and(|real| real == path) {
            push_path(&mut args, "--ro-bind", &path, &path);
            host_tmp_files += 1;
        }
    }

    let mut expected = Vec::new();
    let mut ordered: Vec<(PathBuf, Op)> = ops.into_iter().filter(|(path, op)| *op != Op::AncestorBind || !roots.iter().any(|root| &root.path == path)).collect();
    // One depth-sorted order: a grant inside a protected tree is mounted after (on top of) that tree.
    ordered.extend(roots.iter().map(|root| (root.path.clone(), Op::WriteRoot)));
    ordered.sort_by(|(a, op_a), (b, op_b)| depth(a).cmp(&depth(b)).then(op_a.cmp(op_b)).then(a.cmp(b)));
    for (host, op) in ordered {
        let view = to_view(&host);
        match op {
            Op::WriteRoot | Op::AncestorBind => push_path(&mut args, "--bind", &host, &view),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_git_reads_when_present_get_no_placeholder() {
        let base = std::env::temp_dir().join(format!("chili-mounts-d5-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("ws/.git")).unwrap();
        let ws = std::fs::canonicalize(base.join("ws")).unwrap();
        let w = ws.display();
        let policy = crate::policy::parse(&format!(
            r#"{{"filesystem":{{"readAll":true,"writeRoots":[{{"path":"{w}","kind":"tree"}}],"protectedObjects":[
                {{"path":"{w}/.git/commondir","kind":"file","absent":true,"reason":"git-pointer"}},
                {{"path":"{w}/.git/commondir.lock","kind":"file","absent":true,"reason":"git-pointer"}},
                {{"path":"{w}/.git/config.worktree","kind":"file","absent":true,"reason":"git-control"}},
                {{"path":"{w}/.chili","kind":"tree","absent":true,"reason":"agent-metadata"}}]}},"network":{{}}}}"#
        ))
        .unwrap();
        let options = MountOptions { mount_proc: true, disable_userns: false, mask_wsl: false, hardlink_prescan: false, helper_exe: None, argv: Vec::new() };
        let plan = plan(&policy, &ws, &options).unwrap();
        let args: Vec<String> = plan.args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let null_bound = |path: String| args.windows(3).any(|win| win[0] == "--ro-bind" && win[1] == "/dev/null" && win[2] == path);
        assert!(!null_bound(format!("{w}/.git/commondir")), "Git would fail to read a commondir placeholder");
        assert!(!null_bound(format!("{w}/.git/config.worktree")));
        assert!(null_bound(format!("{w}/.git/commondir.lock")), "lock files keep their placeholder");
        assert!(args.windows(2).any(|win| win[0] == "--tmpfs" && win[1] == format!("{w}/.chili")));
        // Renaming the parent stays refused: .git is still a mount point.
        assert!(args.windows(3).any(|win| win[0] == "--bind" && win[1] == format!("{w}/.git") && win[2] == format!("{w}/.git")));
        crate::placeholders::release(plan.placeholders);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn approved_control_files_inside_the_workspace_are_not_separate_mounts() {
        let base = std::env::temp_dir().join(format!("chili-mounts-cover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("ws/.git/hooks")).unwrap();
        std::fs::write(base.join("ws/.git/config"), "[core]\n").unwrap();
        std::fs::write(base.join("ws/.git/hooks/pre-commit"), "#!/bin/sh\n").unwrap();
        let ws = std::fs::canonicalize(base.join("ws")).unwrap();
        let w = ws.display();
        // Core lifted the protection of exactly .git/config and its lock, and granted both.
        let policy = crate::policy::parse(&format!(
            r#"{{"filesystem":{{"readAll":true,"writeRoots":[
                {{"path":"{w}","kind":"tree","origin":"workspace"}},{{"path":"{w}/.git","kind":"tree","origin":"git"}},
                {{"path":"{w}/.git/config","kind":"file","origin":"grant"}},{{"path":"{w}/.git/config.lock","kind":"file","origin":"grant"}}],
              "protectedObjects":[{{"path":"{w}/.git/hooks","kind":"tree","reason":"git-hooks"}}]}},"network":{{}}}}"#
        ))
        .unwrap();
        let options = MountOptions { mount_proc: true, disable_userns: false, mask_wsl: false, hardlink_prescan: false, helper_exe: None, argv: Vec::new() };
        let plan = plan(&policy, &ws, &options).unwrap();
        let args: Vec<String> = plan.args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let index = |flag: &str, path: String| args.windows(3).position(|win| win[0] == flag && win[1] == path && win[2] == path);
        assert!(index("--bind", format!("{w}/.git/config")).is_none(), "covered by the workspace root: no file mount (rename would be EBUSY)");
        assert!(!ws.join(".git/config.lock").exists(), "a covered pending grant is not pre-created (Git's O_EXCL lock must work)");
        assert!(plan.created.is_empty());
        assert!(index("--ro-bind", format!("{w}/.git/hooks")).is_some(), "hooks stay read-only");
        crate::placeholders::release(plan.placeholders);
        let _ = std::fs::remove_dir_all(&base);
    }

    fn plan_for(json: String) -> Result<MountPlan> {
        let policy = crate::policy::parse(&json).unwrap();
        let options = MountOptions { mount_proc: true, disable_userns: false, mask_wsl: false, hardlink_prescan: false, helper_exe: None, argv: Vec::new() };
        plan(&policy, Path::new("/"), &options)
    }

    #[test]
    fn write_roots_inside_protected_objects_are_refused() {
        let base = std::env::temp_dir().join(format!("chili-mounts-inside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for dir in ["ws/.chili/sub", "ws/state/chili/memory", "ws/.git/hooks"] {
            std::fs::create_dir_all(base.join(dir)).unwrap();
        }
        std::fs::write(base.join("ws/.git/config"), "[core]\n").unwrap();
        let ws = std::fs::canonicalize(base.join("ws")).unwrap();
        let w = ws.display();
        let policy = |roots: &str, objects: &str| format!(r#"{{"filesystem":{{"readAll":true,"writeRoots":[{{"path":"{w}","kind":"tree","origin":"workspace"}},{roots}],"protectedObjects":[{objects}]}},"network":{{}}}}"#);
        let chili = format!(r#"{{"path":"{w}/.chili","kind":"tree","reason":"agent-metadata"}}"#);
        let home = format!(r#"{{"path":"{w}/state/chili","kind":"tree","reason":"agent-metadata","except":["{w}/state/chili/memory"]}}"#);
        let hooks = format!(r#"{{"path":"{w}/.git/hooks","kind":"tree","reason":"git-hooks"}}"#);
        let config = format!(r#"{{"path":"{w}/.git/config","kind":"file","reason":"git-control"}}"#);

        // A delegated root inside the workspace's .chili, the CHILI_HOME tree, or a hooks directory: refused.
        for (root, object) in [
            (format!(r#"{{"path":"{w}/.chili/sub","kind":"tree","origin":"workspace"}}"#), chili.clone()),
            (format!(r#"{{"path":"{w}/state/chili","kind":"tree","origin":"grant"}}"#), home.clone()),
            (format!(r#"{{"path":"{w}/.git/hooks/pre-commit","kind":"file","origin":"grant"}}"#), hooks.clone()),
            // Equal to a Git control object but not an exact grant (a delegated workspace root): refused.
            (format!(r#"{{"path":"{w}/.git/config","kind":"file","origin":"workspace"}}"#), config.clone()),
        ] {
            let error = plan_for(policy(&root, &object)).err().expect("refused");
            assert!(matches!(error, Error::Policy(_)) && error.to_string().contains("inside the protected object"), "{error}");
        }
        // An "exception" that is not strictly inside its tree does not count.
        let bogus = format!(r#"{{"path":"{w}/state/chili","kind":"tree","reason":"agent-metadata","except":["{w}/state/chili","{w}"]}}"#);
        let error = plan_for(policy(&format!(r#"{{"path":"{w}/state/chili","kind":"tree","origin":"grant"}}"#), &bogus)).err().expect("refused");
        assert!(matches!(error, Error::Policy(_)), "{error}");
        // A second, non-Git protection at a granted Git path is never lifted.
        let alias = format!(r#"{config},{{"path":"{w}/.git/config","kind":"file","reason":"hardlink-alias"}}"#);
        assert!(plan_for(policy(&format!(r#"{{"path":"{w}/.git/config","kind":"file","origin":"grant"}}"#), &alias)).is_err());
        // The declared exception and an exact Git control grant are fine.
        assert!(plan_for(policy(&format!(r#"{{"path":"{w}/state/chili/memory","kind":"tree","origin":"workspace"}}"#), &home)).is_ok());
        let opened = plan_for(policy(&format!(r#"{{"path":"{w}/.git/config","kind":"file","origin":"grant"}}"#), &config)).expect("exact grant");
        // The grant opens that object: no read-only mount of it remains.
        assert!(!opened.args.windows(2).any(|pair| pair[0] == "--ro-bind" && pair[1] == OsString::from(format!("{w}/.git/config"))), "{:?}", opened.args);
        crate::placeholders::release(opened.placeholders);
        let _ = std::fs::remove_dir_all(&base);
    }
}
