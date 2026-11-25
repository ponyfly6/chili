//! chili-linux-sandbox: Chili's Linux sandbox helper.
//!
//! ```text
//! chili-linux-sandbox run (--policy-file FILE | --policy-json JSON) --cwd DIR
//!     [--env-file FILE] [--bwrap PATH] [--no-proc] [--tree-exit main|all]
//!     [--kill-grace-ms N] [--no-hardlink-prescan] -- COMMAND [ARGS...]
//! chili-linux-sandbox info          # JSON: version, kernel, features
//! chili-linux-sandbox probe-client  # used by the capability probe
//! ```
//!
//! The command's environment comes only from `--env-file` (a JSON object) and
//! is applied inside the sandbox right before exec; the helper's own
//! environment never reaches the command, and dynamic-loader variables in it
//! are refused. Release builds target `*-unknown-linux-musl` (static), so no
//! shared library is loaded into the helper at all.
//!
//! Parts of this helper are adapted from Codex's `codex-rs/linux-sandbox`
//! (Copyright OpenAI, Apache-2.0); see the per-module notes.

mod bridge;
mod cgroup;
mod error;
mod inner;
mod mounts;
mod notify;
mod outer;
mod placeholders;
mod policy;
mod prescan;
mod probe_client;
mod seccomp;
mod sys;
mod write_targets;

use std::ffi::OsString;
use std::path::PathBuf;

use error::{report_and_exit, Error};
use inner::TreeExit;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn usage() -> ! {
    eprintln!("usage: chili-linux-sandbox run (--policy-file FILE | --policy-json JSON) --cwd DIR [--env-file FILE] [--bwrap PATH] [--no-proc] [--tree-exit main|all] [--kill-grace-ms N] [--no-hardlink-prescan] -- COMMAND [ARGS...]");
    std::process::exit(2);
}

fn find_bwrap() -> Option<PathBuf> {
    // Only trust root-owned system locations; a PATH lookup could pick up a
    // bwrap planted inside a writable workspace.
    for candidate in ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"] {
        let path = PathBuf::from(candidate);
        if let Ok(meta) = std::fs::metadata(&path) {
            use std::os::unix::fs::MetadataExt;
            if meta.is_file() && meta.uid() == 0 && meta.mode() & 0o022 == 0 {
                return Some(path);
            }
        }
    }
    None
}

/// Variables glibc treats as unsafe for privileged programs (`unsecvars.h`):
/// they make the dynamic loader or libc load code or data from caller paths.
const LOADER_ENV: [&str; 11] = [
    "GCONV_PATH", "GETCONF_DIR", "HOSTALIASES", "LOCALDOMAIN", "LOCPATH", "MALLOC_TRACE", "NIS_PATH", "NLSPATH", "RESOLV_HOST_CONF", "RES_OPTIONS", "TZDIR",
];

fn refuse_loader_environment() {
    for (key, _) in std::env::vars_os() {
        let key = key.to_string_lossy();
        if key.starts_with("LD_") || LOADER_ENV.contains(&key.as_ref()) {
            report_and_exit(&Error::setup(format!(
                "refusing to run with {key} in the helper's environment; pass the command's environment with --env-file"
            )));
        }
    }
}

fn read_env_file(path: &str) -> Result<Vec<(String, String)>, Error> {
    let text = std::fs::read_to_string(path).map_err(|err| Error::io(format!("read env file {path}"), err))?;
    let map: std::collections::BTreeMap<String, String> = serde_json::from_str(&text).map_err(|err| Error::policy(format!("invalid env file: {err}")))?;
    for (key, value) in &map {
        if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0') {
            return Err(Error::policy(format!("invalid environment variable name or value: {key:?}")));
        }
    }
    Ok(map.into_iter().collect())
}

fn kernel_release() -> String {
    std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default().trim().to_string()
}

fn info() -> ! {
    let (wsl, wsl1) = outer::is_wsl();
    let bwrap = find_bwrap();
    let bwrap_version = bwrap.as_ref().and_then(|path| {
        std::process::Command::new(path).arg("--version").output().ok().map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
    });
    let read = |path: &str| std::fs::read_to_string(path).ok().map(|value| value.trim().to_string());
    let value = serde_json::json!({
        "helperVersion": VERSION,
        "staticallyLinked": cfg!(target_feature = "crt-static"),
        "kernel": kernel_release(),
        "arch": std::env::consts::ARCH,
        "bwrap": bwrap,
        "bwrapVersion": bwrap_version,
        "disableUserns": bwrap.as_ref().map(|path| outer::bwrap_supports(path, "--disable-userns")),
        "wsl": wsl,
        "wsl1": wsl1,
        "apparmorRestrictUnprivilegedUserns": read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"),
        "unprivilegedUsernsClone": read("/proc/sys/kernel/unprivileged_userns_clone"),
        "maxUserNamespaces": read("/proc/sys/user/max_user_namespaces"),
        "cgroupDelegated": cgroup::available(),
    });
    println!("{value}");
    std::process::exit(0);
}

fn parse_run(args: &[OsString]) -> Result<outer::RunOptions, Error> {
    let mut policy_json: Option<String> = None;
    let mut cwd: Option<PathBuf> = None;
    let mut bwrap: Option<PathBuf> = None;
    let mut mount_proc = true;
    let mut tree_exit = TreeExit::Main;
    let mut kill_grace_ms = 1000;
    let mut hardlink_prescan = true;
    let mut command_env: Vec<(String, String)> = Vec::new();
    let mut i = 0;
    let text = |value: Option<&OsString>| -> Result<String, Error> {
        value.and_then(|v| v.to_str()).map(str::to_string).ok_or_else(|| Error::setup("missing or non-UTF-8 option value"))
    };
    while i < args.len() {
        let arg = args[i].to_str().unwrap_or("");
        match arg {
            "--policy-file" => {
                let path = text(args.get(i + 1))?;
                policy_json = Some(std::fs::read_to_string(&path).map_err(|err| Error::io(format!("read policy {path}"), err))?);
                i += 2;
            }
            "--policy-json" => {
                policy_json = Some(text(args.get(i + 1))?);
                i += 2;
            }
            "--env-file" => {
                command_env = read_env_file(&text(args.get(i + 1))?)?;
                i += 2;
            }
            "--cwd" => {
                cwd = Some(PathBuf::from(text(args.get(i + 1))?));
                i += 2;
            }
            "--bwrap" => {
                bwrap = Some(PathBuf::from(text(args.get(i + 1))?));
                i += 2;
            }
            "--no-proc" => {
                mount_proc = false;
                i += 1;
            }
            "--no-hardlink-prescan" => {
                hardlink_prescan = false;
                i += 1;
            }
            "--tree-exit" => {
                tree_exit = match text(args.get(i + 1))?.as_str() {
                    "main" => TreeExit::Main,
                    "all" => TreeExit::All,
                    other => return Err(Error::setup(format!("unknown --tree-exit {other}"))),
                };
                i += 2;
            }
            "--kill-grace-ms" => {
                kill_grace_ms = text(args.get(i + 1))?.parse().map_err(|_| Error::setup("bad --kill-grace-ms"))?;
                i += 2;
            }
            "--" => {
                i += 1;
                break;
            }
            other => return Err(Error::setup(format!("unknown option {other}"))),
        }
    }
    let argv: Vec<OsString> = args[i..].to_vec();
    if argv.is_empty() {
        return Err(Error::setup("missing command after --"));
    }
    let policy = policy::parse(&policy_json.ok_or_else(|| Error::setup("missing --policy-file or --policy-json"))?)?;
    let cwd = cwd.ok_or_else(|| Error::setup("missing --cwd"))?;
    let bwrap = match bwrap {
        Some(path) => path,
        None => find_bwrap().ok_or_else(|| Error::setup("bubblewrap (bwrap) is not installed in a root-owned system location"))?,
    };
    Ok(outer::RunOptions { policy, command_env, cwd, argv, bwrap, mount_proc, tree_exit, kill_grace_ms, hardlink_prescan })
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().collect();
    let command = args.get(1).and_then(|arg| arg.to_str()).unwrap_or("");
    if matches!(command, "run" | "inner" | "info") {
        refuse_loader_environment();
    }
    match command {
        "run" => match parse_run(&args[2..]) {
            Ok(options) => outer::run(options),
            Err(err) => report_and_exit(&err),
        },
        "inner" => {
            // inner --spec JSON -- COMMAND...
            if args.len() < 6 || args[2] != "--spec" || args[4] != "--" {
                usage();
            }
            let spec: inner::InnerSpec = match args[3].to_str().map(serde_json::from_str) {
                Some(Ok(spec)) => spec,
                _ => report_and_exit(&Error::setup("invalid inner spec")),
            };
            inner::run(spec, args[5..].to_vec())
        }
        "info" => info(),
        "probe-client" => {
            let rest: Vec<String> = args[2..].iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
            probe_client::run(&rest)
        }
        "--version" | "version" => {
            println!("chili-linux-sandbox {VERSION}");
        }
        _ => usage(),
    }
}
