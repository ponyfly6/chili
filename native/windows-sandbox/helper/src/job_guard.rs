//! Job Object ownership of a sandboxed process tree, plus the WSL launch guard.
//!
//! Design §8.4: create the root suspended, put it in a Job that forbids
//! breakaway and kills on close, install the boundaries, then resume. The
//! lease is released only when the Job's active process count reaches zero.
//!
//! The guard listens on the Job's completion port for
//! `JOB_OBJECT_MSG_NEW_PROCESS` and terminates any member whose image is a WSL
//! entry point (see `launch_guard`). This is a post-creation kill: the new
//! process may run briefly before it is terminated, so on its own it is a
//! `partial` control. The spike (W1) measures the latency and whether a WSL
//! command can still cause a side effect.

use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;
use windows_sys::Win32::Foundation::{FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows_sys::Win32::System::IO::{CreateIoCompletionPort, GetQueuedCompletionStatus, PostQueuedCompletionStatus, OVERLAPPED};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectAssociateCompletionPortInformation,
    JobObjectBasicAccountingInformation, JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::SystemInformation::GetSystemTimePreciseAsFileTime;
use windows_sys::Win32::System::SystemServices::{JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO, JOB_OBJECT_MSG_NEW_PROCESS};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, TerminateProcess, INFINITE, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};

use crate::launch_guard::{classify_version_names, BlockedLauncher, GuardEnv, GuardPolicy};
use crate::win::{from_wide, wide, Handle, WinError, WinResult};

/// Exit code given to processes the guard terminates ("C0DE 0057" ≈ "code: wsl").
pub const GUARD_EXIT_CODE: u32 = 0xC0DE_0057;
const STOP_KEY: usize = usize::MAX;

#[derive(Clone, Debug, Serialize)]
pub struct GuardEvent {
    pub pid: u32,
    pub image: Option<String>,
    pub verdict: Option<BlockedLauncher>,
    pub terminated: bool,
    /// Time from process creation (kernel timestamp) until TerminateProcess returned.
    pub micros_since_creation: Option<u64>,
    pub error: Option<String>,
}

#[derive(Default)]
struct Shared {
    events: Mutex<Vec<GuardEvent>>,
    zero: Mutex<bool>,
    zero_changed: Condvar,
}

#[derive(Clone, Copy, Debug)]
pub struct JobOptions {
    pub allow_breakaway: bool,
    pub kill_on_close: bool,
}

impl Default for JobOptions {
    fn default() -> Self {
        Self { allow_breakaway: false, kill_on_close: true }
    }
}

/// A Job Object with an optional completion-port monitor.
pub struct JobTree {
    job: Handle,
    port: Handle,
    shared: Arc<Shared>,
    monitor: Option<JoinHandle<()>>,
}

impl JobTree {
    /// Create the job. When `guard` is Some, WSL launchers joining the job are terminated.
    pub fn create(options: JobOptions, guard: Option<GuardPolicy>) -> WinResult<Self> {
        let job = unsafe { Handle::from_raw(CreateJobObjectW(std::ptr::null(), std::ptr::null())) };
        if !job.is_valid() {
            return Err(WinError::last("CreateJobObjectW"));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        let mut flags = JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        if options.kill_on_close {
            flags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        }
        if options.allow_breakaway {
            flags |= JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        }
        limits.BasicLimitInformation.LimitFlags = flags;
        let ok = unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(WinError::last("SetInformationJobObject(ExtendedLimit)"));
        }
        let port = unsafe { Handle::from_raw(CreateIoCompletionPort(INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1)) };
        if !port.is_valid() {
            return Err(WinError::last("CreateIoCompletionPort"));
        }
        let association = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
            CompletionKey: job.raw(),
            CompletionPort: port.raw(),
        };
        let ok = unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectAssociateCompletionPortInformation,
                &association as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
            )
        };
        if ok == 0 {
            return Err(WinError::last("SetInformationJobObject(AssociateCompletionPort)"));
        }
        let shared = Arc::new(Shared::default());
        let port_raw = port.raw() as usize;
        let thread_shared = Arc::clone(&shared);
        let env = GuardEnv::from_process_env();
        let monitor = std::thread::Builder::new()
            .name("chili-job-monitor".into())
            .spawn(move || monitor_loop(port_raw as HANDLE, thread_shared, guard, env))
            .map_err(|error| WinError::code("spawn monitor thread", error.raw_os_error().unwrap_or(0) as u32))?;
        Ok(Self { job, port, shared, monitor: Some(monitor) })
    }

    pub fn raw(&self) -> HANDLE {
        self.job.raw()
    }

    pub fn assign(&self, process: &Handle) -> WinResult<()> {
        if unsafe { AssignProcessToJobObject(self.job.raw(), process.raw()) } == 0 {
            return Err(WinError::last("AssignProcessToJobObject"));
        }
        *self.shared.zero.lock().unwrap() = false;
        Ok(())
    }

    pub fn contains(&self, process: &Handle) -> WinResult<bool> {
        let mut result = 0;
        if unsafe { IsProcessInJob(process.raw(), self.job.raw(), &mut result) } == 0 {
            return Err(WinError::last("IsProcessInJob"));
        }
        Ok(result != 0)
    }

    pub fn accounting(&self) -> WinResult<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION> {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(
                self.job.raw(),
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(WinError::last("QueryInformationJobObject(BasicAccounting)"));
        }
        Ok(info)
    }

    pub fn active_processes(&self) -> WinResult<u32> {
        Ok(self.accounting()?.ActiveProcesses)
    }

    pub fn process_ids(&self) -> WinResult<Vec<u32>> {
        // Header (two u32) followed by ULONG_PTR ids.
        let capacity = 1024usize;
        let mut buffer = vec![0usize; capacity + 1];
        let ok = unsafe {
            QueryInformationJobObject(
                self.job.raw(),
                JobObjectBasicProcessIdList,
                buffer.as_mut_ptr() as *mut core::ffi::c_void,
                (buffer.len() * std::mem::size_of::<usize>()) as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(WinError::last("QueryInformationJobObject(ProcessIdList)"));
        }
        let header = unsafe { &*(buffer.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST) };
        let listed = (header.NumberOfProcessIdsInList as usize).min(capacity);
        let ids = unsafe { std::slice::from_raw_parts(header.ProcessIdList.as_ptr(), listed) };
        Ok(ids.iter().map(|&pid| pid as u32).collect())
    }

    pub fn terminate(&self, exit_code: u32) -> WinResult<()> {
        if unsafe { TerminateJobObject(self.job.raw(), exit_code) } == 0 {
            return Err(WinError::last("TerminateJobObject"));
        }
        Ok(())
    }

    /// Wait until the job reports zero active processes (completion message or polling).
    pub fn wait_until_empty(&self, timeout: Duration) -> WinResult<bool> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.active_processes()? == 0 {
                return Ok(true);
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(false);
            }
            let guard = self.shared.zero.lock().unwrap();
            let wait = (deadline - now).min(Duration::from_millis(50));
            let _ = self.shared.zero_changed.wait_timeout(guard, wait).unwrap();
        }
    }

    pub fn guard_events(&self) -> Vec<GuardEvent> {
        self.shared.events.lock().unwrap().clone()
    }
}

impl Drop for JobTree {
    fn drop(&mut self) {
        unsafe {
            PostQueuedCompletionStatus(self.port.raw(), 0, STOP_KEY, std::ptr::null());
        }
        if let Some(monitor) = self.monitor.take() {
            let _ = monitor.join();
        }
        // Closing the last job handle kills remaining members (KILL_ON_JOB_CLOSE).
    }
}

fn monitor_loop(port: HANDLE, shared: Arc<Shared>, guard: Option<GuardPolicy>, env: GuardEnv) {
    loop {
        let mut message = 0u32;
        let mut key = 0usize;
        let mut overlapped: *mut OVERLAPPED = std::ptr::null_mut();
        let ok = unsafe { GetQueuedCompletionStatus(port, &mut message, &mut key, &mut overlapped, INFINITE) };
        if key == STOP_KEY {
            return;
        }
        if ok == 0 && overlapped.is_null() {
            return;
        }
        match message {
            JOB_OBJECT_MSG_NEW_PROCESS => {
                if let Some(policy) = &guard {
                    let pid = overlapped as usize as u32;
                    let event = inspect_new_process(pid, policy, &env);
                    shared.events.lock().unwrap().push(event);
                }
            }
            JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO => {
                *shared.zero.lock().unwrap() = true;
                shared.zero_changed.notify_all();
            }
            _ => {}
        }
    }
}

fn inspect_new_process(pid: u32, policy: &GuardPolicy, env: &GuardEnv) -> GuardEvent {
    let process = unsafe { Handle::from_raw(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid)) };
    if !process.is_valid() {
        return GuardEvent {
            pid,
            image: None,
            verdict: None,
            terminated: false,
            micros_since_creation: None,
            error: Some(WinError::last("OpenProcess").to_string()),
        };
    }
    let image = match process_image(&process) {
        Ok(image) => image,
        Err(error) => {
            // Fail closed: a member we cannot identify is terminated.
            let terminated = unsafe { TerminateProcess(process.raw(), GUARD_EXIT_CODE) } != 0;
            return GuardEvent {
                pid,
                image: None,
                verdict: None,
                terminated,
                micros_since_creation: micros_since_creation(process.raw()),
                error: Some(error.to_string()),
            };
        }
    };
    let mut verdict = policy.classify(&image, env);
    if verdict.is_none() && policy.check_version_resource {
        if let Some((original, company)) = version_names(&image) {
            verdict = classify_version_names(&original, &company);
        }
    }
    let mut terminated = false;
    let mut error = None;
    if verdict.is_some() {
        terminated = unsafe { TerminateProcess(process.raw(), GUARD_EXIT_CODE) } != 0;
        if !terminated {
            error = Some(WinError::last("TerminateProcess").to_string());
        }
    }
    GuardEvent {
        pid,
        image: Some(image),
        verdict,
        terminated,
        micros_since_creation: if verdict.is_some() { micros_since_creation(process.raw()) } else { None },
        error,
    }
}

pub fn process_image(process: &Handle) -> WinResult<String> {
    let mut buffer = vec![0u16; 32_768];
    let mut size = buffer.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process.raw(), PROCESS_NAME_WIN32, buffer.as_mut_ptr(), &mut size) } == 0 {
        return Err(WinError::last("QueryFullProcessImageNameW"));
    }
    Ok(String::from_utf16_lossy(&buffer[..size as usize]))
}

fn filetime_u64(value: FILETIME) -> u64 {
    ((value.dwHighDateTime as u64) << 32) | value.dwLowDateTime as u64
}

fn micros_since_creation(process: HANDLE) -> Option<u64> {
    let mut creation: FILETIME = unsafe { std::mem::zeroed() };
    let mut exit: FILETIME = unsafe { std::mem::zeroed() };
    let mut kernel: FILETIME = unsafe { std::mem::zeroed() };
    let mut user: FILETIME = unsafe { std::mem::zeroed() };
    if unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let mut now: FILETIME = unsafe { std::mem::zeroed() };
    unsafe { GetSystemTimePreciseAsFileTime(&mut now) };
    Some(filetime_u64(now).saturating_sub(filetime_u64(creation)) / 10)
}

/// (OriginalFilename, CompanyName) from the first translation of the version resource.
pub fn version_names(path: &str) -> Option<(String, String)> {
    let wide_path = wide(path);
    let mut ignored = 0u32;
    let size = unsafe { GetFileVersionInfoSizeW(wide_path.as_ptr(), &mut ignored) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    if unsafe { GetFileVersionInfoW(wide_path.as_ptr(), 0, size, data.as_mut_ptr() as *mut core::ffi::c_void) } == 0 {
        return None;
    }
    let mut translation: *mut core::ffi::c_void = std::ptr::null_mut();
    let mut translation_len = 0u32;
    let query = wide(r"\VarFileInfo\Translation");
    if unsafe { VerQueryValueW(data.as_ptr() as *const core::ffi::c_void, query.as_ptr(), &mut translation, &mut translation_len) } == 0
        || translation_len < 4
    {
        return None;
    }
    let (language, codepage) = unsafe {
        let words = translation as *const u16;
        (*words, *words.add(1))
    };
    let read = |name: &str| -> String {
        let query = wide(&format!(r"\StringFileInfo\{language:04x}{codepage:04x}\{name}"));
        let mut value: *mut core::ffi::c_void = std::ptr::null_mut();
        let mut len = 0u32;
        if unsafe { VerQueryValueW(data.as_ptr() as *const core::ffi::c_void, query.as_ptr(), &mut value, &mut len) } == 0 || len == 0 {
            return String::new();
        }
        let slice = unsafe { std::slice::from_raw_parts(value as *const u16, len as usize) };
        from_wide(slice)
    };
    Some((read("OriginalFilename"), read("CompanyName")))
}
