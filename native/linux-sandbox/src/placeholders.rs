//! Bookkeeping for placeholder mount targets.
//!
//! An absent protected object is blocked by mounting a placeholder on its
//! path. bubblewrap creates the mount target on the host (the parent is a
//! writable bind mount), so the empty file or directory outlives the sandbox
//! and must be removed afterwards. The spike showed that unlinking a
//! placeholder on the host silently detaches the mount inside every other
//! sandbox that still uses it, so removal is reference-counted with `flock`:
//! each helper holds a shared lock on a per-path lock file while it runs and
//! only removes the placeholder if it can take the exclusive lock at the end.
//! The mount watchdog in `outer.rs` fail-closes any remaining race.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

const MARKER: &[u8] = b"chili-placeholder\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaceholderKind {
    File,
    Dir,
}

pub struct Registration {
    pub path: PathBuf,
    pub kind: PlaceholderKind,
    lock: File,
}

fn lock_dir() -> Result<PathBuf> {
    let uid = unsafe { libc::geteuid() };
    // Derived from the uid only, never from the caller's environment: every
    // helper of this user must agree on the same lock files.
    let runtime = PathBuf::from(format!("/run/user/{uid}"));
    let runtime_ok = std::fs::symlink_metadata(&runtime).is_ok_and(|meta| meta.is_dir() && meta.uid() == uid);
    let candidates = [
        runtime_ok.then(|| runtime.join("chili-linux-sandbox")),
        Some(PathBuf::from(format!("/tmp/chili-linux-sandbox-{uid}"))),
    ];
    for dir in candidates.into_iter().flatten() {
        let _ = std::fs::DirBuilder::new().mode(0o700).create(&dir);
        let Ok(meta) = std::fs::symlink_metadata(&dir) else { continue };
        if meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0 {
            return Ok(dir);
        }
    }
    Err(Error::setup("no private lock directory for placeholder bookkeeping"))
}

fn lock_name(path: &Path) -> String {
    // FNV-1a; collisions only make two paths share one (conservative) lock.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in path.as_os_str().as_encoded_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}.lock")
}

fn flock(file: &File, op: libc::c_int) -> bool {
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), op) } == 0 {
            return true;
        }
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return false;
        }
    }
}

fn read_marker(file: &mut File) -> bool {
    let mut buf = Vec::new();
    file.seek(SeekFrom::Start(0)).is_ok() && file.read_to_end(&mut buf).is_ok() && buf == MARKER
}

fn write_marker(file: &mut File, on: bool) {
    let _ = file.set_len(0);
    if on {
        let _ = file.seek(SeekFrom::Start(0));
        let _ = file.write_all(MARKER);
    }
}

/// Empty regular file or empty directory: what bubblewrap leaves behind.
fn looks_like_placeholder(path: &Path, kind: PlaceholderKind) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return false };
    match kind {
        PlaceholderKind::File => meta.is_file() && meta.len() == 0,
        PlaceholderKind::Dir => meta.is_dir() && std::fs::read_dir(path).map(|mut it| it.next().is_none()).unwrap_or(false),
    }
}

pub enum Claim {
    /// Mount a placeholder here (absent, or a placeholder left by another helper).
    Placeholder(Registration),
    /// The object exists for real now; protect it like any existing object.
    Exists,
}

pub fn claim(path: &Path, kind: PlaceholderKind) -> Result<Claim> {
    let dir = lock_dir()?;
    let mut lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
        .open(dir.join(lock_name(path)))
        .map_err(|err| Error::io("open placeholder lock", err))?;
    // Other sandboxes holding this lock shared means the path's state is fixed until they all exit:
    // share it instead of waiting for them. A blocking exclusive lock here made every launch in a
    // workspace wait for any long-running sandbox there (an MCP stdio server, a background dev server).
    if !flock(&lock, libc::LOCK_EX | libc::LOCK_NB) {
        if !flock(&lock, libc::LOCK_SH) {
            return Err(Error::last_os("lock placeholder"));
        }
        let exists = std::fs::symlink_metadata(path).is_ok();
        if read_marker(&mut lock) && (!exists || looks_like_placeholder(path, kind)) {
            // A placeholder its creator marked (bubblewrap may still be creating the mount target).
            return Ok(Claim::Placeholder(Registration { path: path.to_path_buf(), kind, lock }));
        }
        if exists {
            return Ok(Claim::Exists);
        }
        // Absent and unmarked: only the exclusive path may mark a new placeholder (otherwise nobody
        // would remove it afterwards). Rare; wait for the holders as before.
    }
    if !flock(&lock, libc::LOCK_EX) {
        return Err(Error::last_os("lock placeholder"));
    }
    let exists = std::fs::symlink_metadata(path).is_ok();
    // Re-check under the lock: a placeholder seen during planning may have
    // been removed by its owner meanwhile; then bubblewrap recreates it.
    let claim = if !exists {
        write_marker(&mut lock, true);
        true
    } else if read_marker(&mut lock) && looks_like_placeholder(path, kind) {
        true
    } else {
        write_marker(&mut lock, false);
        false
    };
    // Conversion is not atomic; a concurrent cleanup in the gap is caught by
    // the mount watchdog (fail closed) rather than leaving a hole.
    flock(&lock, libc::LOCK_SH);
    if claim {
        Ok(Claim::Placeholder(Registration { path: path.to_path_buf(), kind, lock }))
    } else {
        Ok(Claim::Exists)
    }
}

/// Remove placeholders nobody else is using. Called after the sandbox exited.
pub fn release(registrations: Vec<Registration>) {
    // Deepest first so nested placeholder directories can be removed.
    let mut registrations = registrations;
    registrations.sort_by_key(|r| std::cmp::Reverse(r.path.components().count()));
    for mut registration in registrations {
        if !flock(&registration.lock, libc::LOCK_EX | libc::LOCK_NB) {
            continue; // another sandbox still relies on it
        }
        if read_marker(&mut registration.lock) && looks_like_placeholder(&registration.path, registration.kind) {
            let removed = match registration.kind {
                PlaceholderKind::File => std::fs::remove_file(&registration.path),
                PlaceholderKind::Dir => std::fs::remove_dir(&registration.path),
            };
            if removed.is_ok() || !registration.path.exists() {
                write_marker(&mut registration.lock, false);
            }
        } else if !looks_like_placeholder(&registration.path, registration.kind) {
            // Something real now lives there (created by the host meanwhile).
            write_marker(&mut registration.lock, false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_claim_shares_a_held_placeholder_instead_of_waiting() {
        let dir = std::env::temp_dir().join(format!("chili-placeholder-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("commondir");
        let _ = std::fs::remove_file(&path);
        let first = match claim(&path, PlaceholderKind::File).expect("first claim") {
            Claim::Placeholder(registration) => registration,
            Claim::Exists => panic!("an absent object must get a placeholder"),
        };
        let (done, wait) = std::sync::mpsc::channel();
        let shared = path.clone();
        std::thread::spawn(move || { let _ = done.send(matches!(claim(&shared, PlaceholderKind::File), Ok(Claim::Placeholder(_)))); });
        let second = wait.recv_timeout(std::time::Duration::from_secs(2)).expect("the second claim must not wait for the first sandbox");
        assert!(second, "the second claim shares the placeholder");
        release(vec![first]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
