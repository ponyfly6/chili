//! Launch policy for WSL entry points (design §8.4 前置工作, §11 W1).
//!
//! WSL processes run inside a utility VM: neither the Windows token nor WFP
//! constrains what they do, and `/mnt/c` is served on behalf of the user's
//! unrestricted identity. A sandboxed process tree must therefore never start
//! `wsl.exe`, the System32 `bash.exe` shim, `wslhost.exe`, or a distro launcher.
//!
//! This module is the pure classification half. It is shared by the
//! pre-launch argv check and by the Job Object monitor (`job_guard`), and is
//! kept in sync with `packages/tools/src/windows-shell.ts#classifyWslLauncher`.

use serde::Serialize;

/// Why an executable is treated as a WSL entry point.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockedLauncher {
    /// `wsl.exe`, `wslg.exe`, `wslconfig.exe` by file name, anywhere.
    WslFrontend,
    /// `wslhost.exe`, `wslservice.exe`, `wslrelay.exe` by file name, anywhere.
    WslInfrastructure,
    /// `bash.exe` in `System32`, `SysWOW64` or `Sysnative`: the WSL shim.
    System32Bash,
    /// Anything under `%LOCALAPPDATA%\Microsoft\WindowsApps` (app execution aliases such as `wsl.exe`, `ubuntu.exe`).
    AppExecutionAlias,
    /// Anything under `%ProgramFiles%\WindowsApps` (Store packages, including WSL and distro launchers).
    StorePackage,
    /// Anything under `%ProgramFiles%\WSL` (the MSI/Store WSL install directory).
    WslInstallDir,
    /// The PE version resource names a WSL binary although the file was renamed or copied.
    OriginalFilename,
}

const FRONTEND_NAMES: &[&str] = &["wsl.exe", "wslg.exe", "wslconfig.exe"];
const INFRASTRUCTURE_NAMES: &[&str] = &["wslhost.exe", "wslservice.exe", "wslrelay.exe"];

/// Directories the classifier needs; built from the process environment on Windows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuardEnv {
    pub system_root: String,
    pub program_files: Vec<String>,
    pub local_app_data: Option<String>,
}

impl GuardEnv {
    pub fn from_process_env() -> Self {
        let get = |key: &str| std::env::var(key).ok().filter(|value| !value.trim().is_empty());
        let system_root = get("SystemRoot")
            .or_else(|| get("windir"))
            .unwrap_or_else(|| r"C:\Windows".to_string());
        let mut program_files = Vec::new();
        for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Some(value) = get(key) {
                if !program_files.iter().any(|known: &String| normalize(known) == normalize(&value)) {
                    program_files.push(value);
                }
            }
        }
        if program_files.is_empty() {
            program_files.push(r"C:\Program Files".to_string());
        }
        Self {
            system_root,
            program_files,
            local_app_data: get("LOCALAPPDATA"),
        }
    }
}

/// Lower-case, backslash-separated, without `\\?\` / `\??\` prefixes or a trailing separator.
pub fn normalize(path: &str) -> String {
    let mut value = path.trim().replace('/', "\\");
    for prefix in [r"\\?\UNC\", r"\??\UNC\"] {
        if value.len() >= prefix.len() && value[..prefix.len()].eq_ignore_ascii_case(prefix) {
            value = format!(r"\\{}", &value[prefix.len()..]);
        }
    }
    for prefix in [r"\\?\", r"\??\"] {
        if value.starts_with(prefix) {
            value = value[prefix.len()..].to_string();
        }
    }
    let unc = value.starts_with(r"\\");
    let mut collapsed = String::with_capacity(value.len());
    let mut previous_separator = false;
    for ch in value.chars() {
        if ch == '\\' {
            if previous_separator {
                continue;
            }
            previous_separator = true;
        } else {
            previous_separator = false;
        }
        collapsed.push(ch);
    }
    if unc {
        collapsed.insert(0, '\\');
    }
    while collapsed.len() > 3 && collapsed.ends_with('\\') {
        collapsed.pop();
    }
    collapsed.to_lowercase()
}

fn basename(normalized: &str) -> &str {
    normalized.rsplit('\\').next().unwrap_or(normalized)
}

fn is_inside(normalized: &str, root: &str) -> bool {
    let root = normalize(root);
    if root.is_empty() {
        return false;
    }
    normalized.len() > root.len()
        && normalized.starts_with(&root)
        && normalized.as_bytes()[root.len()] == b'\\'
}

/// Classify an executable path (Win32 form, as returned by `QueryFullProcessImageNameW`).
pub fn classify_path(path: &str, env: &GuardEnv) -> Option<BlockedLauncher> {
    let normalized = normalize(path);
    let name = basename(&normalized);
    if FRONTEND_NAMES.contains(&name) {
        return Some(BlockedLauncher::WslFrontend);
    }
    if INFRASTRUCTURE_NAMES.contains(&name) {
        return Some(BlockedLauncher::WslInfrastructure);
    }
    if name == "bash.exe" {
        for dir in ["System32", "SysWOW64", "Sysnative"] {
            let parent = format!(r"{}\{}", env.system_root, dir);
            if is_inside(&normalized, &parent) && !normalized[normalize(&parent).len() + 1..].contains('\\') {
                return Some(BlockedLauncher::System32Bash);
            }
        }
    }
    if let Some(local) = &env.local_app_data {
        if is_inside(&normalized, &format!(r"{local}\Microsoft\WindowsApps")) {
            return Some(BlockedLauncher::AppExecutionAlias);
        }
    }
    for program_files in &env.program_files {
        if is_inside(&normalized, &format!(r"{program_files}\WindowsApps")) {
            return Some(BlockedLauncher::StorePackage);
        }
        if is_inside(&normalized, &format!(r"{program_files}\WSL")) {
            return Some(BlockedLauncher::WslInstallDir);
        }
    }
    None
}

/// Classify the `OriginalFilename` / `InternalName` from a PE version resource.
/// Catches renamed or copied WSL binaries; Microsoft ships `bash.exe` with `OriginalFilename=bash.exe`
/// only for the WSL shim, but Git for Windows' bash has no Microsoft version resource, so the
/// caller must also check `company` before treating `bash.exe` as WSL.
pub fn classify_version_names(original_filename: &str, company: &str) -> Option<BlockedLauncher> {
    let name = original_filename.trim().to_lowercase();
    let name = name.strip_suffix(".mui").unwrap_or(&name).to_string();
    if FRONTEND_NAMES.contains(&name.as_str()) || INFRASTRUCTURE_NAMES.contains(&name.as_str()) {
        return Some(BlockedLauncher::OriginalFilename);
    }
    if name == "bash.exe" && company.to_lowercase().contains("microsoft") {
        return Some(BlockedLauncher::OriginalFilename);
    }
    None
}

/// Extra names a caller may block, used by the spike to exercise the monitor with a stand-in binary.
#[derive(Clone, Debug, Default)]
pub struct GuardPolicy {
    pub extra_blocked_basenames: Vec<String>,
    pub check_version_resource: bool,
}

impl GuardPolicy {
    pub fn standard() -> Self {
        Self {
            extra_blocked_basenames: Vec::new(),
            check_version_resource: true,
        }
    }

    pub fn classify(&self, path: &str, env: &GuardEnv) -> Option<BlockedLauncher> {
        if let Some(found) = classify_path(path, env) {
            return Some(found);
        }
        let normalized = normalize(path);
        let name = basename(&normalized);
        if self
            .extra_blocked_basenames
            .iter()
            .any(|extra| extra.eq_ignore_ascii_case(name))
        {
            return Some(BlockedLauncher::WslFrontend);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env() -> GuardEnv {
        GuardEnv {
            system_root: r"C:\Windows".into(),
            program_files: vec![r"C:\Program Files".into(), r"C:\Program Files (x86)".into()],
            local_app_data: Some(r"C:\Users\dev\AppData\Local".into()),
        }
    }

    #[test]
    fn blocks_wsl_entry_points_by_name_anywhere() {
        for path in [
            r"C:\Windows\System32\wsl.exe",
            r"C:\work\repo\wsl.exe",
            r"\\?\C:\Windows\System32\WSLHOST.EXE",
            r"D:/tools/wslg.exe",
            r"C:\Program Files\WSL\wslservice.exe",
        ] {
            assert!(classify_path(path, &env()).is_some(), "{path}");
        }
    }

    #[test]
    fn blocks_system32_bash_but_not_git_bash() {
        assert_eq!(classify_path(r"C:\Windows\System32\bash.exe", &env()), Some(BlockedLauncher::System32Bash));
        assert_eq!(classify_path(r"c:\windows\sysnative\BASH.exe", &env()), Some(BlockedLauncher::System32Bash));
        assert_eq!(classify_path(r"C:\Windows\SysWOW64\bash.exe", &env()), Some(BlockedLauncher::System32Bash));
        assert_eq!(classify_path(r"C:\Program Files\Git\bin\bash.exe", &env()), None);
        assert_eq!(classify_path(r"C:\Program Files\Git\usr\bin\bash.exe", &env()), None);
        // A nested System32 subdirectory is not the shim location.
        assert_eq!(classify_path(r"C:\Windows\System32\OpenSSH\bash.exe", &env()), None);
    }

    #[test]
    fn blocks_aliases_and_store_packages() {
        assert_eq!(
            classify_path(r"C:\Users\dev\AppData\Local\Microsoft\WindowsApps\ubuntu.exe", &env()),
            Some(BlockedLauncher::AppExecutionAlias)
        );
        assert_eq!(
            classify_path(
                r"C:\Program Files\WindowsApps\CanonicalGroupLimited.Ubuntu_2404.1.0.0_x64__79rhkp1fndgsc\ubuntu.exe",
                &env()
            ),
            Some(BlockedLauncher::StorePackage)
        );
        assert_eq!(classify_path(r"C:\Program Files\WindowsAppsX\tool.exe", &env()), None);
    }

    #[test]
    fn version_resource_catches_renamed_copies() {
        assert_eq!(classify_version_names("wsl.exe", "Microsoft Corporation"), Some(BlockedLauncher::OriginalFilename));
        assert_eq!(classify_version_names("WslHost.exe.mui", "Microsoft Corporation"), Some(BlockedLauncher::OriginalFilename));
        assert_eq!(classify_version_names("bash.exe", "Microsoft Corporation"), Some(BlockedLauncher::OriginalFilename));
        assert_eq!(classify_version_names("bash.exe", ""), None);
        assert_eq!(classify_version_names("cmd.exe", "Microsoft Corporation"), None);
    }

    #[test]
    fn normalization_handles_prefixes_and_separators() {
        assert_eq!(normalize(r"\\?\C:\Windows\\System32\"), r"c:\windows\system32");
        assert_eq!(normalize(r"\??\C:\x"), r"c:\x");
        assert_eq!(normalize(r"\\?\UNC\server\share\x.exe"), r"\\server\share\x.exe");
        assert_eq!(normalize("C:/a//b/"), r"c:\a\b");
        assert_eq!(normalize(r"C:\"), r"c:\");
    }

    #[test]
    fn extra_names_are_policy_scoped() {
        let mut policy = GuardPolicy::standard();
        assert_eq!(policy.classify(r"C:\x\standin.exe", &env()), None);
        policy.extra_blocked_basenames.push("STANDIN.exe".into());
        assert!(policy.classify(r"C:\x\standin.exe", &env()).is_some());
    }
}
