//! Launch-time hardlink scan (design §4.2).
//!
//! Every regular file with `st_nlink > 1` found under a write root is counted.
//! When all of an inode's links were found inside the write roots the file is
//! safe; otherwise at least one link lives outside and the in-root paths must
//! be read-only. Links that sit inside protected objects do not count as
//! "inside": writing through the alias would modify protected content.
//!
//! Package-manager link farms (pnpm's `node_modules/.pnpm`, Bun's default
//! hardlink backend on Linux) are handled per directory: the top-most
//! `node_modules` that contains an alias becomes one read-only mount instead of
//! thousands of file mounts.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::ffi::OsStr;
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

use crate::error::{Error, Result};

pub struct Limits {
    pub max_entries: usize,
    pub max_alias_mounts: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self { max_entries: 2_000_000, max_alias_mounts: 4096 }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ScanResult {
    /// Individual files to mount read-only.
    pub files: Vec<PathBuf>,
    /// Package link-farm directories to mount read-only as a whole.
    pub trees: Vec<PathBuf>,
    pub entries: usize,
}

pub fn scan(roots: &[PathBuf], skip: &HashSet<PathBuf>, limits: &Limits) -> Result<ScanResult> {
    let mut inodes: HashMap<(u64, u64), (u64, Vec<(PathBuf, Option<PathBuf>)>)> = HashMap::new();
    let mut entries = 0usize;
    let mut visited_dirs: HashSet<(u64, u64)> = HashSet::new();
    for root in roots {
        let Ok(meta) = std::fs::symlink_metadata(root) else { continue };
        let farm = None;
        if meta.is_file() {
            if meta.nlink() > 1 && !skip.contains(root) {
                inodes.entry((meta.dev(), meta.ino())).or_insert((meta.nlink(), Vec::new())).1.push((root.clone(), farm));
            }
            continue;
        }
        if !meta.is_dir() {
            continue;
        }
        let mut stack: Vec<(PathBuf, Option<PathBuf>)> = vec![(root.clone(), farm)];
        while let Some((dir, farm)) = stack.pop() {
            if skip.contains(&dir) {
                continue;
            }
            let Ok(dir_meta) = std::fs::symlink_metadata(&dir) else { continue };
            if !visited_dirs.insert((dir_meta.dev(), dir_meta.ino())) {
                continue; // nested write roots
            }
            let Ok(read) = std::fs::read_dir(&dir) else { continue };
            for entry in read.flatten() {
                entries += 1;
                if entries > limits.max_entries {
                    return Err(Error::setup(format!(
                        "hardlink prescan limit exceeded ({} entries under the write roots); restricted Bash is unavailable for this workspace",
                        limits.max_entries
                    )));
                }
                let path = entry.path();
                let Ok(meta) = entry.metadata() else { continue };
                if meta.is_dir() {
                    let farm = farm.clone().or_else(|| (entry.file_name() == OsStr::new("node_modules")).then(|| path.clone()));
                    stack.push((path, farm));
                } else if meta.is_file() && meta.nlink() > 1 && !skip.contains(&path) {
                    inodes.entry((meta.dev(), meta.ino())).or_insert((meta.nlink(), Vec::new())).1.push((path, farm.clone()));
                }
            }
        }
    }
    let mut files = BTreeSet::new();
    let mut trees = BTreeSet::new();
    for (_, (nlink, links)) in inodes {
        if links.len() as u64 >= nlink {
            continue;
        }
        for (path, farm) in links {
            match farm {
                Some(farm) => trees.insert(farm),
                None => files.insert(path),
            };
        }
    }
    if files.len() + trees.len() > limits.max_alias_mounts {
        return Err(Error::setup(format!(
            "{} files under the write roots are hard links to files outside them (limit {}); restricted Bash is unavailable for this workspace",
            files.len() + trees.len(),
            limits.max_alias_mounts
        )));
    }
    Ok(ScanResult { files: files.into_iter().collect(), trees: trees.into_iter().collect(), entries })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chili-prescan-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn classifies_aliases() {
        let base = tempdir("aliases");
        let ws = base.join("ws");
        let outside = base.join("outside");
        std::fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret"), "x").unwrap();
        std::fs::hard_link(outside.join("secret"), ws.join("alias")).unwrap();
        std::fs::write(ws.join("a"), "a").unwrap();
        std::fs::hard_link(ws.join("a"), ws.join("b")).unwrap(); // both links inside: safe
        std::fs::write(outside.join("store"), "s").unwrap();
        std::fs::hard_link(outside.join("store"), ws.join("node_modules/pkg/index.js")).unwrap();
        let result = scan(&[ws.clone()], &HashSet::new(), &Limits::default()).unwrap();
        assert_eq!(result.files, vec![ws.join("alias")]);
        assert_eq!(result.trees, vec![ws.join("node_modules")]);

        // A link inside a protected object does not count as "inside".
        std::fs::create_dir_all(ws.join(".git")).unwrap();
        std::fs::hard_link(ws.join("a"), ws.join(".git/config")).unwrap();
        let skip: HashSet<PathBuf> = [ws.join(".git/config")].into_iter().collect();
        let result = scan(&[ws.clone()], &skip, &Limits::default()).unwrap();
        assert!(result.files.contains(&ws.join("a")) && result.files.contains(&ws.join("b")));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn enforces_limits() {
        let base = tempdir("limits");
        for i in 0..5 {
            std::fs::write(base.join(format!("f{i}")), "x").unwrap();
        }
        let limits = Limits { max_entries: 3, max_alias_mounts: 10 };
        assert!(scan(&[base.clone()], &HashSet::new(), &limits).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
