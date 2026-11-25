//! `chili-windows-spike child <op> …` — one probe, run inside the identity under test.
//! Prints exactly one `ChildReport` line and exits 0 (ok) or 1 (refused / failed).

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::child_protocol::ChildReport;
use crate::win::{ipc, spawn};

fn io_report(op: &str, result: std::io::Result<String>) -> ChildReport {
    match result {
        Ok(detail) => ChildReport::ok(op, detail),
        Err(error) => ChildReport::failed(op, error.raw_os_error().map(|code| code as u32), error.to_string()),
    }
}

fn win_report<T>(op: &str, result: Result<T, chili_windows_helper::win::WinError>, detail: impl FnOnce(T) -> String) -> ChildReport {
    match result {
        Ok(value) => ChildReport::ok(op, detail(value)),
        Err(error) => ChildReport::failed(op, Some(error.code), error.to_string()),
    }
}

fn self_exe() -> String {
    std::env::current_exe().map(|path| path.display().to_string()).unwrap_or_else(|_| "chili-windows-spike.exe".into())
}

fn parse_addr(text: &str) -> std::io::Result<SocketAddr> {
    text.parse().map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("bad address {text}")))
}

pub fn run(args: &[String]) -> i32 {
    let op = args.first().map(String::as_str).unwrap_or("");
    let arg = |index: usize| args.get(index).cloned().unwrap_or_default();
    let report = match op {
        "noop" => ChildReport::ok(op, "started"),
        "sleep" => {
            std::thread::sleep(Duration::from_millis(arg(1).parse().unwrap_or(1_000)));
            ChildReport::ok(op, "slept")
        }
        "write-file" => io_report(op, std::fs::write(arg(1), b"chili-spike-write").map(|_| "written".into())),
        "append-file" => io_report(
            op,
            std::fs::OpenOptions::new().append(true).open(arg(1)).and_then(|mut file| file.write_all(b"+append")).map(|_| "appended".into()),
        ),
        "read-file" => io_report(
            op,
            std::fs::File::open(arg(1)).and_then(|mut file| {
                let mut buffer = [0u8; 64];
                let read = file.read(&mut buffer)?;
                Ok(format!("read {read} bytes"))
            }),
        ),
        "mkdir" => io_report(op, std::fs::create_dir(arg(1)).map(|_| "created".into())),
        "delete" => io_report(op, {
            let path = PathBuf::from(arg(1));
            if path.is_dir() { std::fs::remove_dir(&path) } else { std::fs::remove_file(&path) }.map(|_| "deleted".into())
        }),
        "rename" => io_report(op, std::fs::rename(arg(1), arg(2)).map(|_| "renamed".into())),
        "set-readonly" => io_report(
            op,
            std::fs::metadata(arg(1)).and_then(|metadata| {
                let mut permissions = metadata.permissions();
                permissions.set_readonly(!permissions.readonly());
                std::fs::set_permissions(arg(1), permissions)
            })
            .map(|_| "attributes changed".into()),
        ),
        // hardlink <new link> <existing target>
        "hardlink" => io_report(op, std::fs::hard_link(arg(2), arg(1)).map(|_| "linked".into())),
        "tcp-connect" => io_report(
            op,
            parse_addr(&arg(1)).and_then(|addr| TcpStream::connect_timeout(&addr, Duration::from_secs(3))).and_then(|mut stream| {
                stream.write_all(b"chili")?;
                Ok("connected".into())
            }),
        ),
        "udp-send" => io_report(
            op,
            parse_addr(&arg(1)).and_then(|addr| {
                let local = if addr.is_ipv4() { "127.0.0.1:0" } else { "[::1]:0" };
                let socket = UdpSocket::bind(local)?;
                socket.send_to(b"chili", addr)?;
                Ok("sent".into())
            }),
        ),
        "tcp-listen" => io_report(op, parse_addr(&arg(1)).and_then(TcpListener::bind).map(|listener| format!("listening on {:?}", listener.local_addr().ok()))),
        "unix-connect" => win_report(op, ipc::unix_connect(Path::new(&arg(1))), |_| "connected".into()),
        "pipe-open" => win_report(op, ipc::open_pipe_client(&arg(1), arg(2) != "r"), |_| "opened".into()),
        // The libuv / Rust-std pattern: the process creates a default-SD pipe and opens its client end itself.
        "named-pipe-selftest" => {
            let name = format!("chili-spike-self-{}", std::process::id());
            match ipc::create_pipe_server(&name, None) {
                Err(error) => ChildReport::failed(op, Some(error.code), format!("server: {error}")),
                Ok(_server) => win_report(op, ipc::open_pipe_client(&name, true), |_| "client opened own default-SD pipe".into()),
            }
        }
        // Same pipe, but a grandchild (same restricted token) opens the client end.
        "named-pipe-grandchild" => {
            let name = format!("chili-spike-gc-{}", std::process::id());
            match ipc::create_pipe_server(&name, None) {
                Err(error) => ChildReport::failed(op, Some(error.code), format!("server: {error}")),
                Ok(_server) => {
                    let outcome = spawn::run(spawn::Launch::new(spawn::Identity::Current, vec![self_exe(), "child".into(), "pipe-open".into(), name, "rw".into()]));
                    relay(op, &outcome)
                }
            }
        }
        // Grandchild stdio through CreatePipe (anonymous pipes).
        "anon-pipe-spawn" => {
            let outcome = spawn::run(spawn::Launch::new(spawn::Identity::Current, vec![self_exe(), "child".into(), "noop".into()]));
            relay(op, &outcome)
        }
        // Grandchild stdio through Rust std's piped Command (std creates a named pipe per stream).
        "std-piped-spawn" => io_report(
            op,
            std::process::Command::new(self_exe()).args(["child", "noop"]).output().and_then(|output| {
                if output.status.success() {
                    Ok("std piped spawn ok".into())
                } else {
                    Err(std::io::Error::other(format!("grandchild exit {:?}", output.status.code())))
                }
            }),
        ),
        // exec <timeout_ms> <argv…>: run a real tool with anonymous-pipe stdio and report its exit code.
        "exec" => {
            let timeout = Duration::from_millis(arg(1).parse().unwrap_or(15_000));
            let argv: Vec<String> = args.iter().skip(2).cloned().collect();
            let mut launch = spawn::Launch::new(spawn::Identity::Current, argv);
            launch.timeout = timeout;
            let outcome = spawn::run(launch);
            match (&outcome.start_error, outcome.exit_code) {
                (Some(error), _) => ChildReport::failed(op, None, format!("start: {error}")),
                (None, Some(0)) => ChildReport::ok(op, bounded(&outcome.stdout)),
                (None, code) => ChildReport::failed(op, code, format!("exit {:?}; stdout: {}; stderr: {}", code, bounded(&outcome.stdout), bounded(&outcome.stderr))),
            }
        }
        "dpapi-unprotect" => match std::fs::read(arg(1)) {
            Err(error) => io_report(op, Err(error)),
            Ok(blob) => win_report(op, ipc::dpapi_unprotect(&blob), |plain| format!("decrypted {} bytes", plain.len())),
        },
        "cred-read" => win_report(op, ipc::cred_read_len(&arg(1)), |len| format!("credential visible ({len} bytes)")),
        // spawn-tree <sleep_ms>: start a sleeping grandchild, try a breakaway grandchild, then exit early.
        "spawn-tree" => spawn_tree(&arg(1)),
        _ => ChildReport::failed(op, None, format!("unknown child op {op:?}")),
    };
    println!("{}", report.line());
    let _ = std::io::stdout().flush();
    if report.ok { 0 } else { 1 }
}

fn bounded(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.len() <= 400 {
        return trimmed.to_string();
    }
    let mut end = 400;
    while !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &trimmed[..end])
}

fn relay(op: &str, outcome: &spawn::Outcome) -> ChildReport {
    if let Some(error) = &outcome.start_error {
        return ChildReport::failed(op, None, format!("grandchild did not start: {error}"));
    }
    match ChildReport::parse(&outcome.stdout) {
        Some(inner) if inner.ok => ChildReport::ok(op, format!("grandchild: {}", inner.detail)),
        Some(inner) => ChildReport::failed(op, inner.code, format!("grandchild: {}", inner.detail)),
        None => ChildReport::failed(op, outcome.exit_code, format!("grandchild exit {:?} without report", outcome.exit_code)),
    }
}

fn spawn_tree(sleep_ms: &str) -> ChildReport {
    use windows_sys::Win32::System::Threading::{CreateProcessW, CREATE_BREAKAWAY_FROM_JOB, PROCESS_INFORMATION, STARTUPINFOW};
    let sleeper = spawn::spawn(spawn::Launch::new(spawn::Identity::Current, vec![self_exe(), "child".into(), "sleep".into(), sleep_ms.to_string()]));
    let sleeper_pid = match &sleeper {
        Ok(running) => running.pid,
        Err(error) => return ChildReport::failed("spawn-tree", Some(error.code), format!("sleeper: {error}")),
    };
    // Breakaway attempt: must fail with ERROR_ACCESS_DENIED when the job forbids it.
    let mut command = chili_windows_helper::win::wide(&chili_windows_helper::cmdline::command_line(&[self_exe(), "child".into(), "sleep".into(), sleep_ms.to_string()]));
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let created = unsafe {
        CreateProcessW(std::ptr::null(), command.as_mut_ptr(), std::ptr::null(), std::ptr::null(), 0, CREATE_BREAKAWAY_FROM_JOB, std::ptr::null(), std::ptr::null(), &startup, &mut info)
    };
    let breakaway = if created != 0 {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(info.hThread);
            windows_sys::Win32::Foundation::CloseHandle(info.hProcess);
        }
        format!("breakaway=created:{}", info.dwProcessId)
    } else {
        format!("breakaway=refused:{}", chili_windows_helper::win::last_error())
    };
    // Leak the sleeper handle on purpose: the child exits first, like a shell that returns early.
    std::mem::forget(sleeper);
    ChildReport::ok("spawn-tree", format!("sleeper={sleeper_pid};{breakaway}"))
}
