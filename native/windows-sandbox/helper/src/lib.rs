//! Chili Windows sandbox helper — prototype.
//!
//! What exists today:
//! - `launch_guard`: classification of WSL entry points (pure, unit-tested on every host).
//! - `job_guard` (Windows): Job Object ownership of a process tree plus a completion-port
//!   monitor that terminates WSL launchers that join the job.
//! - `probe`: the JSON report the TypeScript backend parses. The prototype always reports
//!   itself unavailable, so restricted Bash stays disabled on Windows.
//!
//! Token, ACL, WFP and IPC boundaries are deliberately not implemented until the
//! spike suite (`../spike`) has qualified a design (design §8.4).

pub mod cmdline;
pub mod launch_guard;
pub mod probe;

#[cfg(windows)]
pub mod job_guard;
#[cfg(windows)]
pub mod win;
