//! Explicit diagnostic events only. Arbitrary IPC arguments and transport payloads are excluded.
use fs2::FileExt;
use serde_json::{Map, Value};
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};
use tracing::{
    Event, Metadata, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::{Layer, layer::Context, prelude::*};

const MAX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LINE: usize = 16 * 1024;
const BACKUPS: usize = 3;
static LOGGER: OnceLock<Arc<LogSink>> = OnceLock::new();
static INIT_ERROR: OnceLock<String> = OnceLock::new();

struct RollingFile {
    dir: PathBuf,
    file: Option<File>,
    bytes: u64,
    max_bytes: u64,
    _lock: File,
}

impl RollingFile {
    fn open(dir: &Path, max_bytes: u64) -> io::Result<Self> {
        std::fs::create_dir_all(dir)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("teammanager-log.lock"))?;
        lock.try_lock_exclusive()?;
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("teammanager.log"))?;
        let bytes = file.metadata()?.len();
        Ok(Self {
            dir: dir.into(),
            file: Some(file),
            bytes,
            max_bytes,
            _lock: lock,
        })
    }
    fn path(&self, index: usize) -> PathBuf {
        self.dir.join(if index == 0 {
            "teammanager.log".into()
        } else {
            format!("teammanager.log.{index}")
        })
    }
    fn rotate(&mut self) -> io::Result<()> {
        // Close before renaming on Windows. Only the four fixed files in this log directory move.
        if let Some(mut file) = self.file.take() {
            file.flush()?;
        }
        for index in (0..BACKUPS).rev() {
            let source = self.path(index);
            let target = self.path(index + 1);
            if target.exists() {
                std::fs::remove_file(&target)?;
            }
            if source.exists() {
                std::fs::rename(&source, &target)?;
            }
        }
        self.bytes = 0;
        Ok(())
    }
    fn append(&mut self, bytes: &[u8]) -> io::Result<()> {
        if bytes.len() > MAX_LINE || bytes.len() as u64 > self.max_bytes {
            return Err(io::Error::other("诊断记录过长"));
        }
        if self.bytes.saturating_add(bytes.len() as u64) > self.max_bytes {
            self.rotate()?;
        }
        if self.file.is_none() {
            self.file = Some(
                OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(self.path(0))?,
            );
            self.bytes = self
                .file
                .as_ref()
                .ok_or_else(|| io::Error::other("日志文件不可用"))?
                .metadata()?
                .len();
        }
        let file = self
            .file
            .as_mut()
            .ok_or_else(|| io::Error::other("日志文件不可用"))?;
        file.write_all(bytes)?;
        file.flush()?;
        self.bytes += bytes.len() as u64;
        Ok(())
    }
}

struct LogSink {
    file: Mutex<RollingFile>,
    error: Mutex<Option<String>>,
}
impl LogSink {
    fn write(&self, value: Value) {
        // After a partial write/rotation failure, leave the file alone until next launch.
        // Network operations remain usable and the UI exposes the diagnostic failure.
        let result = (|| -> io::Result<()> {
            let mut file = self
                .file
                .lock()
                .map_err(|_| io::Error::other("日志锁不可用"))?;
            let mut status = self
                .error
                .lock()
                .map_err(|_| io::Error::other("日志状态锁不可用"))?;
            if status.is_some() {
                return Ok(());
            }
            let mut bytes = serde_json::to_vec(&value)?;
            bytes.push(b'\n');
            if let Err(error) = file.append(&bytes) {
                *status = Some(format!("日志写入失败（{:?}）", error.kind()));
            }
            Ok(())
        })();
        if let Err(error) = result
            && let Ok(mut status) = self.error.lock()
        {
            *status = Some(format!("日志写入失败（{:?}）", error.kind()));
        }
    }
}

#[derive(Clone)]
struct LogLayer(Arc<LogSink>);
fn enabled_target(target: &str) -> bool {
    matches!(
        target,
        "tm_desktop::diagnostics" | "tm_workgroup::diagnostics"
    )
}
impl<S: Subscriber> Layer<S> for LogLayer {
    fn enabled(&self, metadata: &Metadata<'_>, _ctx: Context<'_, S>) -> bool {
        enabled_target(metadata.target()) && *metadata.level() <= tracing::Level::INFO
    }
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        if !enabled_target(event.metadata().target()) {
            return;
        }
        let mut fields = Fields(Map::new());
        event.record(&mut fields);
        fields.0.insert(
            "timestamp_utc".into(),
            Value::String(
                time::OffsetDateTime::now_utc()
                    .format(&time::format_description::well_known::Rfc3339)
                    .unwrap_or_default(),
            ),
        );
        fields.0.insert("pid".into(), std::process::id().into());
        fields
            .0
            .insert("level".into(), event.metadata().level().to_string().into());
        fields
            .0
            .insert("target".into(), event.metadata().target().into());
        self.0.write(Value::Object(fields.0));
    }
}

struct Fields(Map<String, Value>);
fn scalar_field(name: &str) -> bool {
    matches!(
        name,
        "attempt"
            | "elapsed_ms"
            | "connected_count"
            | "generation"
            | "port"
            | "endpoint_started"
            | "address_ready"
            | "accepted"
            | "interface_index"
            | "ipv6_default_route"
            | "revision"
            | "clock_ms"
    )
}
impl Fields {
    fn text(&mut self, field: &Field, value: &str) {
        let valid = match field.name() {
            "event" | "stage" | "reason" | "error_code" | "result" | "mode" => {
                value.len() <= 80
                    && value.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-'
                    })
            }
            "bind_addr" | "address" => {
                value.parse::<std::net::SocketAddr>().is_ok()
                    || value.parse::<std::net::IpAddr>().is_ok()
            }
            "peer" => tm_core::device::DeviceId::parse(value).is_ok(),
            "version" => {
                value.len() <= 24 && value.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            }
            _ => return,
        };
        self.0.insert(
            field.name().into(),
            if valid {
                Value::String(value.into())
            } else {
                Value::String("redacted".into())
            },
        );
    }
}
impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        // No Debug dump of an arbitrary struct, map, message, key or payload.
        if matches!(field.name(), "bind_addr" | "address" | "peer") {
            self.text(field, &format!("{value:?}"));
        }
    }
    fn record_str(&mut self, field: &Field, value: &str) {
        self.text(field, value);
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        if scalar_field(field.name()) {
            self.0.insert(field.name().into(), value.into());
        }
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        if scalar_field(field.name()) {
            self.0.insert(field.name().into(), value.into());
        }
    }
    fn record_bool(&mut self, field: &Field, value: bool) {
        if scalar_field(field.name()) {
            self.0.insert(field.name().into(), value.into());
        }
    }
}

pub fn init(dir: &Path, mode: &'static str) {
    let initialized = (|| -> io::Result<Arc<LogSink>> {
        let sink = Arc::new(LogSink {
            file: Mutex::new(RollingFile::open(dir, MAX_BYTES)?),
            error: Mutex::new(None),
        });
        tracing::subscriber::set_global_default(
            tracing_subscriber::registry().with(LogLayer(sink.clone())),
        )
        .map_err(|_| io::Error::other("日志订阅器已初始化"))?;
        Ok(sink)
    })();
    match initialized {
        Ok(sink) => {
            let _ = LOGGER.set(sink);
            tracing::info!(target: "tm_desktop::diagnostics", event = "app_start", mode, version = env!("CARGO_PKG_VERSION"));
        }
        Err(error) => {
            let _ = INIT_ERROR.set(format!("日志初始化失败（{:?}）", error.kind()));
            eprintln!("日志初始化失败：{error}");
        }
    }
}
pub fn logging_error() -> Option<String> {
    INIT_ERROR.get().cloned().or_else(|| {
        LOGGER
            .get()
            .and_then(|sink| sink.error.lock().ok()?.clone())
    })
}
pub fn directory(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("logs")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn events_are_json_and_exclude_secrets_payloads_and_untrusted_text() {
        let dir = tempfile::tempdir().unwrap();
        let sink = Arc::new(LogSink {
            file: Mutex::new(RollingFile::open(dir.path(), MAX_BYTES).unwrap()),
            error: Mutex::new(None),
        });
        let subscriber = tracing_subscriber::registry().with(LogLayer(sink));
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(target: "tm_desktop::diagnostics", event = "test_event", port = 47840u64, address = "fd62::1", reason = "unique_local", key = "TMG1.secret", payload = ?vec![42; 32], message = "private text");
            tracing::warn!(target: "tm_desktop::diagnostics", event = "bad\nTMG1.secret", reason = "TMG1.secret", address = "not_an_ip_TMG1.secret");
            tracing::info!(target: "external", event = "not_saved");
        });
        let text = std::fs::read_to_string(dir.path().join("teammanager.log")).unwrap();
        assert!(
            !text.contains("TMG1")
                && !text.contains("private text")
                && !text.contains("payload")
                && !text.contains("not_saved")
        );
        let lines: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["port"], 47840);
        assert_eq!(lines[1]["reason"], "redacted");
    }
    #[test]
    fn rotation_is_bounded_and_second_writer_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let mut file = RollingFile::open(dir.path(), 80).unwrap();
        assert!(RollingFile::open(dir.path(), 80).is_err());
        for index in 0..20 {
            file.append(
                format!("{{\"index\":{index},\"text\":\"some bounded test text\"}}\n").as_bytes(),
            )
            .unwrap();
        }
        for index in 0..=BACKUPS {
            let path = file.path(index);
            assert!(path.metadata().unwrap().len() <= 80);
            assert!(
                std::fs::read_to_string(path)
                    .unwrap()
                    .lines()
                    .all(|line| serde_json::from_str::<Value>(line).is_ok())
            );
        }
        assert!(file.append(&[b'x'; 81]).is_err());
        drop(file);
        assert!(RollingFile::open(dir.path(), 80).is_ok());
    }
}
