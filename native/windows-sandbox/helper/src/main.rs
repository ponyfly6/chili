//! `chili-windows-helper probe --json` | `run --launch-file <path>` | `classify <exe>`.

use std::process::ExitCode;

use chili_windows_helper::launch_guard::{GuardEnv, GuardPolicy};
use chili_windows_helper::probe::prototype_report;

/// Same convention as other Chili launchers: a runner-side failure exits 127.
const RUNNER_FAILURE: u8 = 127;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("probe") => {
            let report = prototype_report(os_build());
            match serde_json::to_string(&report) {
                Ok(json) => {
                    println!("{json}");
                    ExitCode::SUCCESS
                }
                Err(error) => {
                    eprintln!("chili-windows-helper: cannot encode probe report: {error}");
                    ExitCode::from(RUNNER_FAILURE)
                }
            }
        }
        Some("run") => {
            eprintln!("chili-windows-helper: run is not implemented in this prototype; restricted Bash must stay disabled");
            ExitCode::from(RUNNER_FAILURE)
        }
        Some("classify") if args.len() == 2 => {
            let verdict = GuardPolicy::standard().classify(&args[1], &GuardEnv::from_process_env());
            println!("{}", serde_json::json!({ "path": args[1], "blocked": verdict }));
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("usage: chili-windows-helper probe --json | run --launch-file <path> | classify <exe>");
            ExitCode::from(2)
        }
    }
}

#[cfg(windows)]
fn os_build() -> String {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
    use chili_windows_helper::win::{from_wide, wide};
    let key = wide(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
    let read_sz = |name: &str| -> Option<String> {
        let mut buffer = vec![0u16; 256];
        let mut size = (buffer.len() * 2) as u32;
        let value = wide(name);
        let status = unsafe {
            RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), value.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buffer.as_mut_ptr() as *mut core::ffi::c_void, &mut size)
        };
        (status == 0).then(|| from_wide(&buffer))
    };
    let mut ubr = 0u32;
    let mut size = 4u32;
    let value = wide("UBR");
    let status = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), value.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut ubr as *mut u32 as *mut core::ffi::c_void, &mut size)
    };
    let build = read_sz("CurrentBuildNumber").unwrap_or_else(|| "unknown".into());
    if status == 0 { format!("10.0.{build}.{ubr}") } else { format!("10.0.{build}") }
}

#[cfg(not(windows))]
fn os_build() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}
