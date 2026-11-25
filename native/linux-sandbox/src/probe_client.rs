//! `probe-client`: runs as the sandboxed command during capability probing and
//! reports what it can actually observe and do, as one JSON object.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::os::unix::net::UnixStream;
use std::time::Duration;

use serde_json::{json, Map, Value};

fn status_field(status: &str, key: &str) -> Value {
    status
        .lines()
        .find_map(|line| line.strip_prefix(key).map(|value| Value::String(value.trim().to_string())))
        .unwrap_or(Value::Null)
}

fn outcome<T>(result: std::io::Result<T>, describe: impl FnOnce(T) -> Value) -> Value {
    match result {
        Ok(value) => json!({ "ok": true, "value": describe(value) }),
        Err(err) => json!({ "ok": false, "errno": err.raw_os_error(), "error": err.to_string() }),
    }
}

fn read_greeting(mut stream: impl Read) -> std::io::Result<String> {
    let mut buf = [0u8; 128];
    let n = stream.read(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf[..n]).trim().to_string())
}

pub fn run(args: &[String]) -> ! {
    let mut report = Map::new();
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    report.insert("uid".into(), json!(unsafe { libc::getuid() }));
    report.insert("pid".into(), json!(std::process::id()));
    report.insert("procMounted".into(), json!(!status.is_empty()));
    report.insert(
        "pid1".into(),
        json!(std::fs::read("/proc/1/cmdline").ok().map(|raw| String::from_utf8_lossy(&raw).replace('\0', " ").trim().to_string())),
    );
    report.insert("seccomp".into(), status_field(&status, "Seccomp:"));
    report.insert("noNewPrivs".into(), status_field(&status, "NoNewPrivs:"));
    report.insert("capEff".into(), status_field(&status, "CapEff:"));
    let net_devices: Vec<String> = std::fs::read_to_string("/proc/net/dev")
        .unwrap_or_default()
        .lines()
        .skip(2)
        .filter_map(|line| line.split(':').next().map(|name| name.trim().to_string()))
        .collect();
    report.insert("netDevices".into(), json!(net_devices));
    let inet = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
    report.insert(
        "inetSocket".into(),
        if inet >= 0 {
            unsafe { libc::close(inet) };
            json!({ "ok": true })
        } else {
            json!({ "ok": false, "errno": std::io::Error::last_os_error().raw_os_error() })
        },
    );

    let mut i = 0;
    while i + 1 < args.len() {
        let (flag, value) = (args[i].as_str(), args[i + 1].as_str());
        i += 2;
        let key = flag.trim_start_matches("--").to_string();
        let result = match flag {
            "--tcp" => {
                let port: u16 = value.parse().unwrap_or(0);
                let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
                outcome(TcpStream::connect_timeout(&addr, Duration::from_secs(3)).and_then(read_greeting), Value::String)
            }
            "--unix" => outcome(UnixStream::connect(value).and_then(read_greeting), Value::String),
            "--write" => outcome(
                std::fs::OpenOptions::new().create(true).write(true).truncate(true).open(value).and_then(|mut file| file.write_all(b"probe")),
                |_| Value::Null,
            ),
            "--read" => outcome(std::fs::read_to_string(value), |text| Value::String(text.trim().to_string())),
            "--rename" => {
                let target = format!("{value}.chili-probe-moved");
                let result = std::fs::rename(value, &target);
                if result.is_ok() {
                    let _ = std::fs::rename(&target, value);
                }
                outcome(result, |_| Value::Null)
            }
            "--link" => {
                let (from, to) = value.split_once('=').unwrap_or((value, value));
                outcome(std::fs::hard_link(from, to), |_| Value::Null)
            }
            "--serve" => {
                // Reverse ingress: accept one host connection within 5 seconds.
                let port: u16 = value.parse().unwrap_or(0);
                let served = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).and_then(|listener| {
                    listener.set_nonblocking(true)?;
                    let deadline = std::time::Instant::now() + Duration::from_secs(5);
                    loop {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                stream.set_nonblocking(false)?;
                                stream.write_all(b"chili-probe-served\n")?;
                                return Ok(());
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock && std::time::Instant::now() < deadline => {
                                std::thread::sleep(Duration::from_millis(10));
                            }
                            Err(err) => return Err(err),
                        }
                    }
                });
                outcome(served, |_| Value::Null)
            }
            _ => continue,
        };
        let entry = report.entry(key).or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(items) = entry {
            items.push(json!({ "target": value, "result": result }));
        }
    }
    println!("{}", Value::Object(report));
    std::process::exit(0);
}
