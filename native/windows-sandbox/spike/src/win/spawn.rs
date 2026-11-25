//! Launch a child (the spike itself in `child` mode, or a real tool) under a
//! chosen identity, optionally inside a Job, and collect its exit code and
//! output. A launch with a Job is created suspended, assigned to the Job, and
//! only then resumed (design §8.4 启动流程).

use std::fs::File;
use std::io::Read;
use std::os::windows::io::FromRawHandle;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

use chili_windows_helper::cmdline::command_line;
use chili_windows_helper::job_guard::JobTree;
use chili_windows_helper::win::{wide, Handle, WinError, WinResult};
use windows_sys::Win32::Foundation::{SetHandleInformation, GENERIC_READ, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, CreateProcessW, CreateProcessWithLogonW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
};

pub enum Identity<'a> {
    /// The spike's own token (CreateProcessW).
    Current,
    /// A primary token derived from the spike's token (CreateProcessAsUserW).
    Token(&'a Handle),
    /// Another local account (CreateProcessWithLogonW, option B).
    Logon { user: &'a str, password: &'a str },
}

pub struct Launch<'a> {
    pub identity: Identity<'a>,
    pub argv: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    pub desktop: Option<&'a str>,
    pub job: Option<&'a JobTree>,
    pub timeout: Duration,
}

impl<'a> Launch<'a> {
    pub fn new(identity: Identity<'a>, argv: Vec<String>) -> Self {
        Self { identity, argv, cwd: None, env: Vec::new(), desktop: None, job: None, timeout: Duration::from_secs(20) }
    }
}

#[derive(Debug, Default, Clone)]
pub struct Outcome {
    pub start_error: Option<String>,
    pub pid: u32,
    pub exit_code: Option<u32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

impl Outcome {
    /// 0xC0000142 (STATUS_DLL_INIT_FAILED) means the token could not initialize, not that a boundary held.
    pub fn dll_init_failed(&self) -> bool {
        self.exit_code == Some(0xC000_0142)
    }
}

/// A started child whose output is still being collected.
pub struct Running {
    pub process: Handle,
    pub pid: u32,
    stdout: mpsc::Receiver<String>,
    stderr: mpsc::Receiver<String>,
}

impl Running {
    pub fn wait(self, timeout: Duration, job: Option<&JobTree>) -> Outcome {
        let mut outcome = Outcome { pid: self.pid, ..Outcome::default() };
        let millis = timeout.as_millis().min(u32::MAX as u128 - 1) as u32;
        let status = unsafe { WaitForSingleObject(self.process.raw(), millis) };
        if status == WAIT_TIMEOUT {
            outcome.timed_out = true;
            match job {
                Some(job) => {
                    let _ = job.terminate(1);
                }
                None => unsafe {
                    TerminateProcess(self.process.raw(), 1);
                },
            }
            unsafe { WaitForSingleObject(self.process.raw(), 5_000) };
        } else if status != WAIT_OBJECT_0 {
            outcome.start_error = Some(WinError::last("WaitForSingleObject").to_string());
        }
        let mut code = 0u32;
        if unsafe { GetExitCodeProcess(self.process.raw(), &mut code) } != 0 {
            outcome.exit_code = Some(code);
        }
        outcome.stdout = self.stdout.recv_timeout(Duration::from_secs(3)).unwrap_or_else(|_| "<stdout reader timed out>".into());
        outcome.stderr = self.stderr.recv_timeout(Duration::from_secs(3)).unwrap_or_else(|_| "<stderr reader timed out>".into());
        outcome
    }

    pub fn kill(&self) {
        unsafe {
            TerminateProcess(self.process.raw(), 1);
        }
    }
}

pub fn run(launch: Launch<'_>) -> Outcome {
    let timeout = launch.timeout;
    let job = launch.job;
    match spawn(launch) {
        Ok(running) => running.wait(timeout, job),
        Err(error) => Outcome { start_error: Some(error.to_string()), ..Outcome::default() },
    }
}

fn inheritable_pipe() -> WinResult<(Handle, Handle)> {
    let attributes = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: std::ptr::null_mut(), bInheritHandle: 1 };
    let mut read: HANDLE = std::ptr::null_mut();
    let mut write: HANDLE = std::ptr::null_mut();
    if unsafe { CreatePipe(&mut read, &mut write, &attributes, 0) } == 0 {
        return Err(WinError::last("CreatePipe"));
    }
    let (read, write) = unsafe { (Handle::from_raw(read), Handle::from_raw(write)) };
    if unsafe { SetHandleInformation(read.raw(), HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err(WinError::last("SetHandleInformation"));
    }
    Ok((read, write))
}

fn null_input() -> WinResult<Handle> {
    let attributes = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: std::ptr::null_mut(), bInheritHandle: 1 };
    let name = wide("NUL");
    let handle = unsafe { CreateFileW(name.as_ptr(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &attributes, OPEN_EXISTING, 0, std::ptr::null_mut()) };
    let handle = unsafe { Handle::from_raw(handle) };
    if !handle.is_valid() {
        return Err(WinError::last("CreateFileW(NUL)"));
    }
    Ok(handle)
}

fn environment_block(overrides: &[(String, String)]) -> Vec<u16> {
    let mut entries: Vec<(String, String)> = std::env::vars().collect();
    for (key, value) in overrides {
        entries.retain(|(existing, _)| !existing.eq_ignore_ascii_case(key));
        entries.push((key.clone(), value.clone()));
    }
    entries.sort_by_key(|entry| entry.0.to_uppercase());
    let mut block = Vec::new();
    for (key, value) in entries {
        block.extend(format!("{key}={value}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    block
}

fn reader(handle: Handle) -> mpsc::Receiver<String> {
    let (sender, receiver) = mpsc::channel();
    let raw = handle.into_raw() as usize;
    std::thread::spawn(move || {
        let mut file = unsafe { File::from_raw_handle(raw as *mut core::ffi::c_void) };
        let mut bytes = Vec::new();
        let _ = file.read_to_end(&mut bytes);
        let _ = sender.send(String::from_utf8_lossy(&bytes).into_owned());
    });
    receiver
}

pub fn spawn(launch: Launch<'_>) -> WinResult<Running> {
    let (stdout_read, stdout_write) = inheritable_pipe()?;
    let (stderr_read, stderr_write) = inheritable_pipe()?;
    let stdin = null_input()?;
    let mut command = wide(&command_line(&launch.argv));
    let environment = environment_block(&launch.env);
    let cwd = launch.cwd.as_ref().map(|cwd| wide(&cwd.display().to_string()));
    let cwd_ptr = cwd.as_ref().map_or(std::ptr::null(), |cwd| cwd.as_ptr());
    let desktop = launch.desktop.map(wide);
    let mut info = PROCESS_INFORMATION { hProcess: std::ptr::null_mut(), hThread: std::ptr::null_mut(), dwProcessId: 0, dwThreadId: 0 };
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = stdin.raw();
    startup.hStdOutput = stdout_write.raw();
    startup.hStdError = stderr_write.raw();
    if let Some(desktop) = &desktop {
        startup.lpDesktop = desktop.as_ptr() as *mut u16;
    }
    // Suspend only when a Job must be attached before the first instruction runs; plain launches
    // (e.g. a sandboxed shell starting a tool) are created running, like real shells do.
    let flags = CREATE_UNICODE_ENVIRONMENT | if launch.job.is_some() { CREATE_SUSPENDED } else { 0 };
    let created = match launch.identity {
        Identity::Logon { user, password } => {
            let user = wide(user);
            let domain = wide(".");
            let password = wide(password);
            unsafe {
                CreateProcessWithLogonW(
                    user.as_ptr(),
                    domain.as_ptr(),
                    password.as_ptr(),
                    // No profile: option B measurements must not depend on (or create) the account's profile.
                    0,
                    std::ptr::null(),
                    command.as_mut_ptr(),
                    flags,
                    environment.as_ptr() as *const core::ffi::c_void,
                    cwd_ptr,
                    &startup,
                    &mut info,
                )
            }
        }
        identity => {
            // Inherit exactly the three stdio handles.
            let handles = [stdin.raw(), stdout_write.raw(), stderr_write.raw()];
            let mut size = 0usize;
            unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size) };
            let mut attribute_storage = vec![0usize; size.div_ceil(std::mem::size_of::<usize>())];
            let list = attribute_storage.as_mut_ptr() as *mut core::ffi::c_void;
            if unsafe { InitializeProcThreadAttributeList(list, 1, 0, &mut size) } == 0 {
                return Err(WinError::last("InitializeProcThreadAttributeList"));
            }
            let updated = unsafe {
                UpdateProcThreadAttribute(
                    list,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    handles.as_ptr() as *const core::ffi::c_void,
                    std::mem::size_of_val(&handles),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                )
            };
            if updated == 0 {
                let error = WinError::last("UpdateProcThreadAttribute(HANDLE_LIST)");
                unsafe { DeleteProcThreadAttributeList(list) };
                return Err(error);
            }
            let extended = STARTUPINFOEXW { StartupInfo: STARTUPINFOW { cb: std::mem::size_of::<STARTUPINFOEXW>() as u32, ..startup }, lpAttributeList: list };
            let flags = flags | EXTENDED_STARTUPINFO_PRESENT;
            let result = unsafe {
                match identity {
                    Identity::Token(token) => CreateProcessAsUserW(
                        token.raw(),
                        std::ptr::null(),
                        command.as_mut_ptr(),
                        std::ptr::null(),
                        std::ptr::null(),
                        1,
                        flags,
                        environment.as_ptr() as *const core::ffi::c_void,
                        cwd_ptr,
                        &extended.StartupInfo,
                        &mut info,
                    ),
                    _ => CreateProcessW(
                        std::ptr::null(),
                        command.as_mut_ptr(),
                        std::ptr::null(),
                        std::ptr::null(),
                        1,
                        flags,
                        environment.as_ptr() as *const core::ffi::c_void,
                        cwd_ptr,
                        &extended.StartupInfo,
                        &mut info,
                    ),
                }
            };
            unsafe { DeleteProcThreadAttributeList(list) };
            result
        }
    };
    if created == 0 {
        return Err(WinError::last("CreateProcess").with(launch.argv.join(" ")));
    }
    let process = unsafe { Handle::from_raw(info.hProcess) };
    let thread = unsafe { Handle::from_raw(info.hThread) };
    drop(stdout_write);
    drop(stderr_write);
    drop(stdin);
    if let Some(job) = launch.job {
        if let Err(error) = job.assign(&process) {
            unsafe { TerminateProcess(process.raw(), 1) };
            return Err(error);
        }
    }
    if launch.job.is_some() && unsafe { ResumeThread(thread.raw()) } == u32::MAX {
        let error = WinError::last("ResumeThread");
        unsafe { TerminateProcess(process.raw(), 1) };
        return Err(error);
    }
    Ok(Running { process, pid: info.dwProcessId, stdout: reader(stdout_read), stderr: reader(stderr_read) })
}
