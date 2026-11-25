//! Best-effort per-tree cgroup (design §8.3: "内核支持时").
//!
//! When the helper's own cgroup v2 directory is writable (systemd user
//! delegation, or a delegated container cgroup), the sandbox is started in a
//! child cgroup. Teardown writes `cgroup.kill` (Linux >= 5.14) and removes the
//! directory. The PID namespace already guarantees tree teardown; the cgroup
//! adds accounting and a second, namespace-independent kill switch.

use std::path::PathBuf;
use std::time::Duration;

pub struct Cgroup {
    dir: PathBuf,
}

impl Cgroup {
    pub fn create() -> Option<Self> {
        let content = std::fs::read_to_string("/proc/self/cgroup").ok()?;
        let relative = content.lines().find_map(|line| line.strip_prefix("0::"))?;
        let base = PathBuf::from("/sys/fs/cgroup").join(relative.trim_start_matches('/'));
        let dir = base.join(format!("chili-sandbox-{}", std::process::id()));
        std::fs::create_dir(&dir).ok()?;
        Some(Self { dir })
    }

    pub fn procs_path(&self) -> PathBuf {
        self.dir.join("cgroup.procs")
    }

    pub fn path(&self) -> &PathBuf {
        &self.dir
    }

    pub fn kill_and_remove(self) {
        let _ = std::fs::write(self.dir.join("cgroup.kill"), b"1");
        for _ in 0..50 {
            if std::fs::remove_dir(&self.dir).is_ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Whether a per-tree cgroup could be created right now (for diagnostics).
pub fn available() -> bool {
    match Cgroup::create() {
        Some(group) => {
            let ok = group.path().join("cgroup.procs").exists();
            group.kill_and_remove();
            ok
        }
        None => false,
    }
}
