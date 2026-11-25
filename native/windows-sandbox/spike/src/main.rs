//! Chili Windows backend selection spike (design §8.4).
//!
//! `chili-windows-spike run [--only A1,A2] [--out report.json] [--allow-profile-fixtures] [--keep-fixtures]`
//! `chili-windows-spike list`
//! `chili-windows-spike child <op> …` (internal: one probe inside the identity under test)
//!
//! Exit code of `run`: 0 when the report was written, whatever the verdicts are;
//! 2 on usage errors. Verdicts live in the JSON, never in the exit code, so CI
//! always uploads the evidence.

// The probe plumbing is Windows-only; on other hosts the binary only lists and reports `unknown`.
#![cfg_attr(not(windows), allow(dead_code))]

mod checks;
mod child_protocol;
mod report;

#[cfg(windows)]
mod child;
#[cfg(windows)]
mod win;

use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use report::{summarize, SpikeReport, REPORT_SCHEMA};

#[derive(Clone, Debug, Default)]
pub struct Options {
    pub only: Option<Vec<String>>,
    pub out: Option<PathBuf>,
    /// Allow fixtures under the real profile (a fake key in `%USERPROFILE%\.ssh`). CI passes this.
    pub allow_profile_fixtures: bool,
    pub keep_fixtures: bool,
}

fn parse_options(args: &[String]) -> Result<Options, String> {
    let mut options = Options::default();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--only" => {
                index += 1;
                let list = args.get(index).ok_or("--only needs a value")?;
                options.only = Some(list.split(',').map(|id| id.trim().to_uppercase()).filter(|id| !id.is_empty()).collect());
            }
            "--out" => {
                index += 1;
                options.out = Some(PathBuf::from(args.get(index).ok_or("--out needs a value")?));
            }
            "--allow-profile-fixtures" => options.allow_profile_fixtures = true,
            "--keep-fixtures" => options.keep_fixtures = true,
            other => return Err(format!("unknown option {other}")),
        }
        index += 1;
    }
    Ok(options)
}

fn usage() -> i32 {
    eprintln!("usage: chili-windows-spike run [--only A1,A2,…] [--out report.json] [--allow-profile-fixtures] [--keep-fixtures] | list");
    2
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("child") => child_main(&args[1..]),
        Some("list") => {
            for spec in checks::all() {
                println!("{}\t{}{}", spec.id, spec.title, if spec.requires_admin { "\t(requires elevation)" } else { "" });
            }
            0
        }
        Some("run") => match parse_options(&args[1..]) {
            Ok(options) => run(options),
            Err(message) => {
                eprintln!("{message}");
                usage()
            }
        },
        _ => usage(),
    };
    std::process::exit(code);
}

#[cfg(windows)]
fn child_main(args: &[String]) -> i32 {
    child::run(args)
}

#[cfg(not(windows))]
fn child_main(_args: &[String]) -> i32 {
    eprintln!("child probes only run on Windows");
    2
}

fn run(options: Options) -> i32 {
    let started_at_unix_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let environment = checks::environment();
    let mut results = Vec::new();
    for spec in checks::all() {
        if let Some(only) = &options.only {
            if !only.iter().any(|id| id == spec.id) {
                continue;
            }
        }
        eprintln!("[spike] {} {} …", spec.id, spec.title);
        let started = Instant::now();
        let mut result = checks::run(spec.id, &options);
        result.duration_ms = started.elapsed().as_millis();
        eprintln!("[spike] {} → {:?}: {}", spec.id, result.status, result.summary);
        results.push(result);
    }
    let report = SpikeReport {
        schema: REPORT_SCHEMA,
        spike_version: env!("CARGO_PKG_VERSION"),
        started_at_unix_ms,
        environment,
        summary: summarize(&results),
        checks: results,
        enables_backend: false,
    };
    let json = match serde_json::to_string_pretty(&report) {
        Ok(json) => json,
        Err(error) => {
            eprintln!("cannot encode report: {error}");
            return 1;
        }
    };
    match &options.out {
        Some(path) => {
            if let Err(error) = std::fs::write(path, &json) {
                eprintln!("cannot write {}: {error}", path.display());
                println!("{json}");
                return 1;
            }
            eprintln!("[spike] report written to {}", path.display());
        }
        None => println!("{json}"),
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_options() {
        let args: Vec<String> = ["--only", "a1, w1", "--out", "r.json", "--allow-profile-fixtures"].iter().map(|s| s.to_string()).collect();
        let options = parse_options(&args).unwrap();
        assert_eq!(options.only, Some(vec!["A1".to_string(), "W1".to_string()]));
        assert_eq!(options.out, Some(PathBuf::from("r.json")));
        assert!(options.allow_profile_fixtures);
        assert!(parse_options(&["--bogus".to_string()]).is_err());
    }

    #[test]
    fn every_check_reports_unknown_off_windows() {
        if cfg!(windows) {
            return;
        }
        for spec in checks::all() {
            let result = checks::run(spec.id, &Options::default());
            assert_eq!(result.status, report::Status::Unknown, "{}", spec.id);
        }
    }

    #[test]
    fn check_ids_are_unique() {
        let mut ids: Vec<&str> = checks::all().iter().map(|spec| spec.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), checks::all().len());
    }
}
