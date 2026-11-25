use std::fmt;
use std::io;

/// Helper failures carry a stable category; the TypeScript adapter parses the
/// `chili-linux-sandbox: error[<category>]:` prefix from stderr.
#[derive(Debug)]
pub enum Error {
    Policy(String),
    UnsupportedTarget(String),
    Setup(String),
    Io(String, io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn policy(message: String) -> Self {
        Self::Policy(message)
    }

    pub fn unsupported(message: String) -> Self {
        Self::UnsupportedTarget(message)
    }

    pub fn setup(message: impl Into<String>) -> Self {
        Self::Setup(message.into())
    }

    pub fn io(context: impl Into<String>, err: io::Error) -> Self {
        Self::Io(context.into(), err)
    }

    pub fn last_os(context: impl Into<String>) -> Self {
        Self::Io(context.into(), io::Error::last_os_error())
    }

    pub fn category(&self) -> &'static str {
        match self {
            Self::Policy(_) => "policy",
            Self::UnsupportedTarget(_) => "unsupported_target",
            Self::Setup(_) | Self::Io(..) => "setup",
        }
    }

    /// Exit status used when the helper itself fails before the command runs.
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Policy(_) | Self::UnsupportedTarget(_) => 126,
            Self::Setup(_) | Self::Io(..) => 125,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Policy(message) | Self::UnsupportedTarget(message) | Self::Setup(message) => f.write_str(message),
            Self::Io(context, err) => write!(f, "{context}: {err}"),
        }
    }
}

pub fn report_and_exit(err: &Error) -> ! {
    eprintln!("chili-linux-sandbox: error[{}]: {}", err.category(), err);
    std::process::exit(err.exit_code());
}
