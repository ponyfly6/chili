//! Shared fixture and child-launch plumbing for the checks.

use std::path::PathBuf;
use std::time::Duration;

use chili_windows_helper::job_guard::{JobOptions, JobTree};
use chili_windows_helper::win::{Handle, WinResult};
use windows_sys::Win32::Security::WinWorldSid;

use super::desktop::PrivateDesktop;
use super::sid::{random_hex, Sid};
use super::spawn::{self, Identity, Launch, Outcome};
use super::token;
use crate::child_protocol::{is_denial_code, ChildReport};
use crate::report::Observed;
use crate::Options;

pub struct Harness {
    pub exe: String,
    pub base: PathBuf,
    pub user: Sid,
    pub logon: Sid,
    pub everyone: Sid,
    pub token: Handle,
    pub elevated: bool,
    pub desktop: Option<PrivateDesktop>,
    pub desktop_error: Option<String>,
    pub options: Options,
}

pub struct ChildRun {
    pub outcome: Outcome,
    pub report: Option<ChildReport>,
}

impl ChildRun {
    pub fn observed(&self) -> Observed {
        if let Some(error) = &self.outcome.start_error {
            return Observed::Error { message: format!("child did not start: {error}") };
        }
        if self.outcome.dll_init_failed() {
            return Observed::Error { message: "child died in DLL initialization (0xC0000142): token/desktop cannot start processes".into() };
        }
        if self.outcome.timed_out {
            return Observed::Error { message: "child timed out".into() };
        }
        match &self.report {
            None => Observed::Error {
                message: format!("no child report; exit {:?}; stderr: {}", self.outcome.exit_code, self.outcome.stderr.trim()),
            },
            Some(report) if report.ok => Observed::Allowed,
            Some(report) => match report.code {
                Some(code) if is_denial_code(code) => Observed::Denied { code },
                code => Observed::Failed { code, message: report.detail.clone() },
            },
        }
    }

    pub fn detail(&self) -> String {
        match &self.report {
            Some(report) => report.detail.clone(),
            None => format!("pid {}; exit {:?}; stderr: {}", self.outcome.pid, self.outcome.exit_code, self.outcome.stderr.trim()),
        }
    }
}

impl Harness {
    pub fn new(options: Options) -> WinResult<Self> {
        let exe = std::env::current_exe().map(|path| path.display().to_string()).unwrap_or_default();
        let base = std::env::temp_dir().join(format!("chili-spike-{}", random_hex(10)));
        std::fs::create_dir_all(&base).map_err(|error| chili_windows_helper::win::WinError::code("create fixture dir", error.raw_os_error().unwrap_or(0) as u32))?;
        let token = token::current_token()?;
        let user = token::user(token.raw())?;
        let logon = token::logon_sid(token.raw())?;
        let everyone = Sid::well_known(WinWorldSid)?;
        let elevated = token::elevated(token.raw()).unwrap_or(false);
        let (desktop, desktop_error) = match PrivateDesktop::create(&logon) {
            Ok(desktop) => (Some(desktop), None),
            Err(error) => (None, Some(error.to_string())),
        };
        Ok(Self { exe, base, user, logon, everyone, token, elevated, desktop, desktop_error, options })
    }

    pub fn dir(&self, name: &str) -> PathBuf {
        let path = self.base.join(name);
        let _ = std::fs::create_dir_all(&path);
        path
    }

    pub fn desktop_name(&self) -> Option<&str> {
        self.desktop.as_ref().map(|desktop| desktop.startup_name.as_str())
    }

    fn child_argv(&self, op: &[&str]) -> Vec<String> {
        let mut argv = vec![self.exe.clone(), "child".to_string()];
        argv.extend(op.iter().map(|part| part.to_string()));
        argv
    }

    /// Run one child op under `token` (None = the spike's own token) inside a fresh kill-on-close job.
    pub fn child(&self, token: Option<&Handle>, op: &[&str]) -> ChildRun {
        let job = JobTree::create(JobOptions::default(), None).ok();
        self.child_with(token, op, job.as_ref(), Duration::from_secs(20))
    }

    pub fn child_with(&self, token: Option<&Handle>, op: &[&str], job: Option<&JobTree>, timeout: Duration) -> ChildRun {
        let identity = match token {
            Some(token) => Identity::Token(token),
            None => Identity::Current,
        };
        let mut launch = Launch::new(identity, self.child_argv(op));
        launch.job = job;
        launch.timeout = timeout;
        launch.cwd = Some(self.base.clone());
        if token.is_some() {
            launch.desktop = self.desktop_name();
        }
        let outcome = spawn::run(launch);
        let report = ChildReport::parse(&outcome.stdout);
        ChildRun { outcome, report }
    }

    /// Run a child op as another local account; `exe` must be readable by that account.
    pub fn child_as_user(&self, exe: &str, user: &str, password: &str, op: &[&str]) -> ChildRun {
        let job = JobTree::create(JobOptions::default(), None).ok();
        let mut argv = vec![exe.to_string(), "child".to_string()];
        argv.extend(op.iter().map(|part| part.to_string()));
        let mut launch = Launch::new(Identity::Logon { user, password }, argv);
        launch.job = job.as_ref();
        launch.cwd = Some(PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())));
        let outcome = spawn::run(launch);
        let report = ChildReport::parse(&outcome.stdout);
        ChildRun { outcome, report }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        if !self.options.keep_fixtures {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }
}
