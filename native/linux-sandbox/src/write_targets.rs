//! Write roots: strict kinds, approval identity, and pending targets.
//!
//! - A `file` target must be a regular file (never a directory, never a
//!   symlink) or not exist yet; a `tree` target must be a real directory. A
//!   target is never widened to the kind it happens to have on disk.
//! - When the approval carries an identity (contract `SandboxObjectIdentity`)
//!   the current object must still be that object: same dev+ino+type for an
//!   existing one; for a pending one, the same real parent (dev+ino) and the
//!   same remaining names, and still absent.
//! - A pending grant cannot be bind-mounted until it exists. The helper creates
//!   it on the host before the sandbox starts, anchored at a directory fd of
//!   the verified parent (`mkdirat`/`openat` with `O_EXCL|O_NOFOLLOW`), so no
//!   path component can be swapped in between. Binding the parent instead
//!   would let the command create any sibling, which widens a single-file
//!   approval. The outer stage later checks inside the sandbox that each
//!   mount shows exactly the recorded inode, and removes objects it created
//!   if the command never touched them.

use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};
use crate::policy::{normalized_absolute, ObjectIdentity, TargetKind, WriteTarget};

#[derive(Debug, Clone)]
pub struct ResolvedRoot {
    pub path: PathBuf,
    pub kind: TargetKind,
    pub dev: u64,
    pub ino: u64,
}

/// An object the helper created for a pending grant; removed afterwards if untouched.
#[derive(Debug, Clone)]
pub struct Created {
    pub path: PathBuf,
    pub is_dir: bool,
    dev: u64,
    ino: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

const RESERVED: [&str; 7] = ["/", "/tmp", "/run", "/dev", "/proc", "/sys", "/run/chili"];

fn check_reserved(path: &Path) -> Result<()> {
    if RESERVED.iter().any(|reserved| path == Path::new(reserved))
        || ["/proc", "/dev", "/sys", "/run/chili"].iter().any(|prefix| path.starts_with(prefix))
    {
        return Err(Error::policy(format!("write root {} is not allowed", path.display())));
    }
    Ok(())
}

fn file_type_name(meta: &std::fs::Metadata) -> &'static str {
    let kind = meta.file_type();
    if kind.is_file() {
        "file"
    } else if kind.is_dir() {
        "directory"
    } else if kind.is_symlink() {
        "symlink"
    } else {
        "other"
    }
}

fn kind_name(kind: TargetKind) -> &'static str {
    match kind {
        TargetKind::File => "single file",
        TargetKind::Tree => "directory tree",
    }
}

fn cstr(bytes: &[u8]) -> Result<CString> {
    CString::new(bytes).map_err(|_| Error::policy("path contains NUL".into()))
}

fn fstat(fd: RawFd) -> io::Result<libc::stat> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(st)
}

fn open_dir_nofollow(dirfd: RawFd, name: &CString) -> io::Result<OwnedFd> {
    let fd = unsafe { libc::openat(dirfd, name.as_ptr(), libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

pub fn resolve(target: &WriteTarget, created: &mut Vec<Created>) -> Result<ResolvedRoot> {
    let path = normalized_absolute(&target.path, "write root")?;
    check_reserved(&path)?;
    match std::fs::symlink_metadata(&path) {
        Ok(meta) => resolve_existing(target, path, &meta),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if !target.is_grant() {
                return Err(Error::policy(format!("write root {} does not exist", path.display())));
            }
            create_pending(target, path, created)
        }
        Err(err) => Err(Error::io(format!("stat {}", path.display()), err)),
    }
}

fn resolve_existing(target: &WriteTarget, path: PathBuf, meta: &std::fs::Metadata) -> Result<ResolvedRoot> {
    let actual = file_type_name(meta);
    let fits = match target.kind {
        TargetKind::File => meta.file_type().is_file(),
        TargetKind::Tree => meta.file_type().is_dir(),
    };
    if !fits {
        return Err(Error::policy(format!(
            "write target {} was approved as a {} but is a {actual}; refusing to start",
            path.display(),
            kind_name(target.kind)
        )));
    }
    let canonical = std::fs::canonicalize(&path).map_err(|err| Error::io(format!("resolve {}", path.display()), err))?;
    if canonical != path {
        return Err(Error::policy(format!(
            "write root must be canonical (no symlinks): {} resolves to {}",
            path.display(),
            canonical.display()
        )));
    }
    match &target.identity {
        None => {}
        Some(ObjectIdentity::Existing { dev, ino, kind }) => {
            if (*dev, *ino) != (meta.dev(), meta.ino()) || kind != actual {
                return Err(Error::policy(format!(
                    "write target {} is not the object that was approved (it was replaced); request the call again",
                    path.display()
                )));
            }
        }
        Some(ObjectIdentity::Pending { .. }) => {
            return Err(Error::policy(format!(
                "write target {} was approved as not yet existing but now exists; request the call again",
                path.display()
            )));
        }
    }
    Ok(ResolvedRoot { path, kind: target.kind, dev: meta.dev(), ino: meta.ino() })
}

/// Nearest existing ancestor and the names below it.
fn split_pending(path: &Path) -> Result<(PathBuf, Vec<String>)> {
    let mut parent = path.to_path_buf();
    let mut remaining = Vec::new();
    loop {
        let name = parent.file_name().ok_or_else(|| Error::policy(format!("no existing parent for {}", path.display())))?;
        remaining.push(name.to_string_lossy().into_owned());
        parent.pop();
        match std::fs::symlink_metadata(&parent) {
            Ok(_) => break,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(Error::io(format!("stat {}", parent.display()), err)),
        }
    }
    remaining.reverse();
    Ok((parent, remaining))
}

/// Check a write root that another tree root already makes writable: same
/// kind and identity rules as `resolve`, but nothing is created or mounted,
/// so programs keep their own create/rename semantics for it (Git writes
/// `config` through `config.lock` and a rename).
pub fn validate_covered(target: &WriteTarget) -> Result<PathBuf> {
    let path = normalized_absolute(&target.path, "write root")?;
    check_reserved(&path)?;
    match std::fs::symlink_metadata(&path) {
        Ok(meta) => resolve_existing(target, path, &meta).map(|root| root.path),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if !target.is_grant() {
                return Err(Error::policy(format!("write root {} does not exist", path.display())));
            }
            verify_pending_parent(target, &path)?;
            Ok(path)
        }
        Err(err) => Err(Error::io(format!("stat {}", path.display()), err)),
    }
}

/// The pending identity's parent still is the approved one; returns its fd and the names below it.
fn verify_pending_parent(target: &WriteTarget, path: &Path) -> Result<(OwnedFd, PathBuf, Vec<String>)> {
    let (parent, remaining) = split_pending(path)?;
    if let Some(identity) = &target.identity {
        match identity {
            ObjectIdentity::Pending { parent: approved, remaining: names } => {
                if Path::new(&approved.path) != parent || names != &remaining {
                    return Err(Error::policy(format!(
                        "pending write target {} no longer has the approved parent {}; request the call again",
                        path.display(),
                        approved.path
                    )));
                }
            }
            ObjectIdentity::Existing { .. } => {
                return Err(Error::policy(format!("approved write target {} was removed; request the call again", path.display())));
            }
        }
    }
    if remaining.iter().any(|name| name.is_empty() || name == "." || name == ".." || name.contains('/')) {
        return Err(Error::policy(format!("invalid pending write target {}", path.display())));
    }
    let canonical = std::fs::canonicalize(&parent).map_err(|err| Error::io(format!("resolve {}", parent.display()), err))?;
    if canonical != parent {
        return Err(Error::policy(format!("the parent of {} goes through a symlink; refusing to create it", path.display())));
    }
    let parent_c = cstr(parent.as_os_str().as_bytes())?;
    let dirfd = open_dir_nofollow(libc::AT_FDCWD, &parent_c).map_err(|err| Error::io(format!("open {}", parent.display()), err))?;
    let st = fstat(dirfd.as_raw_fd()).map_err(|err| Error::io("fstat parent", err))?;
    if let Some(ObjectIdentity::Pending { parent: approved, .. }) = &target.identity {
        if (approved.dev, approved.ino) != (st.st_dev as u64, st.st_ino as u64) {
            return Err(Error::policy(format!(
                "the parent {} of pending write target {} was replaced after approval; request the call again",
                parent.display(),
                path.display()
            )));
        }
    }
    Ok((dirfd, parent, remaining))
}

fn create_pending(target: &WriteTarget, path: PathBuf, created: &mut Vec<Created>) -> Result<ResolvedRoot> {
    let (mut dirfd, parent, remaining) = verify_pending_parent(target, &path)?;
    let mut current = parent.clone();
    let last = remaining.len() - 1;
    for (index, name) in remaining.iter().enumerate() {
        current.push(name);
        let name_c = cstr(name.as_bytes())?;
        let final_file = index == last && target.kind == TargetKind::File;
        if final_file {
            let fd = unsafe {
                libc::openat(dirfd.as_raw_fd(), name_c.as_ptr(), libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o666)
            };
            if fd < 0 {
                return Err(Error::io(format!("create approved file {}", current.display()), io::Error::last_os_error()));
            }
            let file = unsafe { OwnedFd::from_raw_fd(fd) };
            let st = fstat(file.as_raw_fd()).map_err(|err| Error::io("fstat created file", err))?;
            created.push(Created::from_stat(&current, false, &st));
            return Ok(ResolvedRoot { path, kind: target.kind, dev: st.st_dev as u64, ino: st.st_ino as u64 });
        }
        if unsafe { libc::mkdirat(dirfd.as_raw_fd(), name_c.as_ptr(), 0o777) } != 0 {
            return Err(Error::io(format!("create approved directory {}", current.display()), io::Error::last_os_error()));
        }
        dirfd = open_dir_nofollow(dirfd.as_raw_fd(), &name_c).map_err(|err| Error::io(format!("open {}", current.display()), err))?;
        let st = fstat(dirfd.as_raw_fd()).map_err(|err| Error::io("fstat created directory", err))?;
        created.push(Created::from_stat(&current, true, &st));
    }
    let st = fstat(dirfd.as_raw_fd()).map_err(|err| Error::io("fstat created directory", err))?;
    Ok(ResolvedRoot { path, kind: target.kind, dev: st.st_dev as u64, ino: st.st_ino as u64 })
}

impl Created {
    fn from_stat(path: &Path, is_dir: bool, st: &libc::stat) -> Self {
        Self {
            path: path.to_path_buf(),
            is_dir,
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
            mtime: (st.st_mtime, st.st_mtime_nsec),
            ctime: (st.st_ctime, st.st_ctime_nsec),
        }
    }

    /// A created file is untouched while it is the same inode, empty, and its
    /// times never moved (so `touch` or `: > f` keep it). A created directory
    /// only needs to be the same inode and empty: creating, and later removing,
    /// our own entries inside it changes its times.
    fn untouched(&self) -> bool {
        let Ok(meta) = std::fs::symlink_metadata(&self.path) else { return false };
        if (meta.dev(), meta.ino()) != (self.dev, self.ino) {
            return false;
        }
        if self.is_dir {
            return meta.is_dir() && std::fs::read_dir(&self.path).map(|mut entries| entries.next().is_none()).unwrap_or(false);
        }
        meta.is_file() && meta.len() == 0 && (meta.mtime(), meta.mtime_nsec()) == self.mtime && (meta.ctime(), meta.ctime_nsec()) == self.ctime
    }
}

/// Remove what the helper created for pending grants if the command never used it.
pub fn remove_untouched(created: Vec<Created>) {
    for object in created.into_iter().rev() {
        if !object.untouched() {
            continue;
        }
        let _ = if object.is_dir { std::fs::remove_dir(&object.path) } else { std::fs::remove_file(&object.path) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::ParentIdentity;

    fn tempdir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chili-write-targets-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::canonicalize(dir).unwrap()
    }

    fn target(path: &Path, kind: TargetKind, identity: Option<ObjectIdentity>) -> WriteTarget {
        WriteTarget { path: path.to_string_lossy().into_owned(), kind, origin: Some("grant".into()), identity }
    }

    #[test]
    fn file_targets_never_widen_to_trees() {
        let base = tempdir("kinds");
        std::fs::create_dir(base.join("dir")).unwrap();
        std::fs::write(base.join("file"), "x").unwrap();
        std::os::unix::fs::symlink(base.join("file"), base.join("link")).unwrap();
        let mut created = Vec::new();
        let err = resolve(&target(&base.join("dir"), TargetKind::File, None), &mut created).unwrap_err();
        assert!(err.to_string().contains("approved as a single file but is a directory"), "{err}");
        assert!(resolve(&target(&base.join("link"), TargetKind::File, None), &mut created).unwrap_err().to_string().contains("symlink"));
        assert!(resolve(&target(&base.join("file"), TargetKind::Tree, None), &mut created).is_err());
        let ok = resolve(&target(&base.join("file"), TargetKind::File, None), &mut created).unwrap();
        assert_eq!(ok.kind, TargetKind::File);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn identity_must_match() {
        let base = tempdir("identity");
        std::fs::write(base.join("file"), "x").unwrap();
        let meta = std::fs::metadata(base.join("file")).unwrap();
        let mut created = Vec::new();
        let same = ObjectIdentity::Existing { dev: meta.dev(), ino: meta.ino(), kind: "file".into() };
        assert!(resolve(&target(&base.join("file"), TargetKind::File, Some(same.clone())), &mut created).is_ok());
        std::fs::remove_file(base.join("file")).unwrap();
        std::fs::write(base.join("other"), "y").unwrap(); // keep the old inode number from being reused
        std::fs::write(base.join("file"), "x").unwrap();
        let err = resolve(&target(&base.join("file"), TargetKind::File, Some(same)), &mut created).unwrap_err();
        assert!(err.to_string().contains("replaced"), "{err}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn pending_targets_are_created_under_the_verified_parent() {
        let base = tempdir("pending");
        let parent_meta = std::fs::metadata(&base).unwrap();
        let identity = ObjectIdentity::Pending {
            parent: ParentIdentity { path: base.to_string_lossy().into_owned(), dev: parent_meta.dev(), ino: parent_meta.ino() },
            remaining: vec!["new".into(), "out.txt".into()],
        };
        let mut created = Vec::new();
        let root = resolve(&target(&base.join("new/out.txt"), TargetKind::File, Some(identity.clone())), &mut created).unwrap();
        assert_eq!(std::fs::metadata(base.join("new/out.txt")).unwrap().ino(), root.ino);
        assert_eq!(created.len(), 2);
        remove_untouched(created);
        assert!(!base.join("new").exists());

        // Touched objects are kept.
        let mut created = Vec::new();
        resolve(&target(&base.join("new/out.txt"), TargetKind::File, Some(identity.clone())), &mut created).unwrap();
        std::fs::write(base.join("new/out.txt"), "written").unwrap();
        remove_untouched(created);
        assert_eq!(std::fs::read_to_string(base.join("new/out.txt")).unwrap(), "written");

        // Now it exists: the pending approval no longer matches.
        let mut created = Vec::new();
        assert!(resolve(&target(&base.join("new/out.txt"), TargetKind::File, Some(identity)), &mut created).unwrap_err().to_string().contains("now exists"));

        // A replaced parent is refused.
        let other = base.join("p2");
        std::fs::create_dir(&other).unwrap();
        let wrong = ObjectIdentity::Pending {
            parent: ParentIdentity { path: other.to_string_lossy().into_owned(), dev: parent_meta.dev(), ino: parent_meta.ino() },
            remaining: vec!["x".into()],
        };
        assert!(resolve(&target(&other.join("x"), TargetKind::File, Some(wrong)), &mut created).unwrap_err().to_string().contains("replaced"));
        assert!(!other.join("x").exists());
        let _ = std::fs::remove_dir_all(&base);
    }
}
