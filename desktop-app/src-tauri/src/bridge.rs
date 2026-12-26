//! Sidecar supervision and RPC framing.
//!
//! The desktop backend owns the `codie --mode rpc` process: it spawns it in the
//! workspace directory, forwards every stdout record to the webview, surfaces
//! stderr for diagnostics, and shuts it down cleanly. Protocol types come from
//! `codie-protocol` so the wire contract cannot drift.

use std::collections::VecDeque;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use codie_protocol::{RpcCommand, RpcFeature, RpcReady, RpcRequest, RpcResponse, RpcSessionHeader};
use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::timeout;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
/// Startup records read before giving up on the handshake. The two records the
/// bridge needs can arrive after unrelated startup output.
const MAX_HANDSHAKE_LINES: usize = 64;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
const STDERR_TAIL: usize = 40;
/// Streaming updates carry the cumulative message, so forwarding them at a
/// fixed cadence loses nothing and keeps the webview inside its frame budget.
const DELTA_COALESCE: Duration = Duration::from_millis(30);
/// Distinct cumulative updates held back at once, so a flood across many tool
/// calls cannot grow the buffer without bound.
const MAX_PENDING_RECORDS: usize = 64;

/// How long one stdin write may block before the sidecar counts as wedged.
///
/// Without a bound, a sidecar that stops reading stdin pins the writer until the
/// process dies, and every later command queues behind it forever.
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// Shutdown must not queue behind an in-flight write, so it gives up on the
/// polite request quickly and kills the child instead.
const SHUTDOWN_WRITE_TIMEOUT: Duration = Duration::from_secs(1);

/// Deadlines the supervisor applies around the sidecar.
#[derive(Debug, Clone, Copy)]
pub struct Timeouts {
    /// Bound on a single stdin write.
    pub write: Duration,
    /// Bound on the polite `shutdown` request during `stop`.
    pub shutdown_write: Duration,
    /// How long a sidecar gets to exit after it acknowledged `shutdown`.
    pub shutdown: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            write: WRITE_TIMEOUT,
            shutdown_write: SHUTDOWN_WRITE_TIMEOUT,
            shutdown: SHUTDOWN_TIMEOUT,
        }
    }
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn next_id(prefix: &str) -> String {
    let value = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{value}")
}

/// Receives bridge events. Implemented for Tauri channels and by tests.
pub trait EventSink: Clone + Send + 'static {
    fn emit(&self, event: BridgeEvent);
}

impl EventSink for Channel<BridgeEvent> {
    fn emit(&self, event: BridgeEvent) {
        let _ = self.send(event);
    }
}

/// Writes one JSONL request, failing instead of blocking when codie stops
/// reading stdin.
async fn write_request(
    stdin: &mut ChildStdin,
    request: &RpcRequest,
    limit: Duration,
) -> Result<(), String> {
    let mut line = serde_json::to_vec(request).map_err(|error| error.to_string())?;
    line.push(b'\n');
    timeout(limit, async {
        stdin
            .write_all(&line)
            .await
            .map_err(|error| format!("failed to write to codie: {error}"))?;
        stdin
            .flush()
            .await
            .map_err(|error| format!("failed to flush codie stdin: {error}"))
    })
    .await
    .map_err(|_| format!("codie did not accept input within {}ms", limit.as_millis()))?
}

/// Events forwarded to the webview. `record` carries the untouched RPC record
/// so new protocol records do not need a bridge release.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BridgeEvent {
    /// One parsed JSON record from codie stdout.
    Record { record: Value },
    /// One line of codie diagnostics.
    Stderr { line: String },
    /// stdout closed; the process is gone or closing.
    Closed,
    /// The bridge itself failed to parse or read.
    Error { message: String },
}

/// What the webview needs to render a connected session.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub cwd: String,
    pub protocol: u32,
    /// Capabilities the sidecar advertised in `rpc_ready`. Sidecars older than
    /// the feature list send none, so the webview can disable newer controls
    /// instead of failing when the user clicks them.
    pub features: Vec<RpcFeature>,
    pub resumed: bool,
    /// True when the sidecar's session already exists on disk.
    pub persisted: bool,
}

/// How one sidecar is started.
///
/// `provider` and `model` carry a per-workspace override. They become
/// `--provider` / `--model`, so the choice applies to this sidecar only and
/// never touches the global `config.toml`.
#[derive(Debug, Clone, Default)]
pub struct StartOptions {
    /// Session to resume, when one is known.
    pub resume: Option<String>,
    /// Provider override for this session.
    pub provider: Option<String>,
    /// Model override for this session.
    pub model: Option<String>,
    /// Delegation mode: `off`, `auto`, or `force`.
    pub subagents: Option<String>,
    /// Maximum concurrent subagents, 1-8.
    pub subagent_parallel: Option<usize>,
}

/// Supervises at most one sidecar. `Default`-constructed and shared as managed
/// state by the Tauri app.
#[derive(Default)]
pub struct Supervisor {
    /// Serializes writes so concurrent commands cannot interleave JSONL lines.
    stdin: AsyncMutex<Option<ChildStdin>>,
    /// Held apart from stdin so a wedged write can never block shutdown.
    child: AsyncMutex<Option<Child>>,
    timeouts: Timeouts,
}

impl Supervisor {
    /// Builds a supervisor with shorter deadlines. Tests use this to exercise
    /// the wedged-sidecar paths without waiting on production timeouts.
    pub fn with_timeouts(timeouts: Timeouts) -> Self {
        Self {
            stdin: AsyncMutex::new(None),
            child: AsyncMutex::new(None),
            timeouts,
        }
    }

    /// Starts a sidecar for `workspace`, stopping any previous one.
    pub async fn start<S: EventSink>(
        &self,
        workspace: PathBuf,
        options: StartOptions,
        events: S,
    ) -> Result<SessionInfo, String> {
        let binary = resolve_binary()?;
        self.start_with_binary(binary, workspace, options, events)
            .await
    }

    /// Starts a specific binary. Tests use this with a fake sidecar.
    pub async fn start_with_binary<S: EventSink>(
        &self,
        binary: PathBuf,
        workspace: PathBuf,
        options: StartOptions,
        events: S,
    ) -> Result<SessionInfo, String> {
        self.stop().await;

        let workspace = workspace.canonicalize().map_err(|error| {
            format!(
                "workspace {} is not accessible: {error}",
                workspace.display()
            )
        })?;
        if !workspace.is_dir() {
            return Err(format!(
                "workspace {} is not a directory",
                workspace.display()
            ));
        }

        let StartOptions {
            resume,
            provider,
            model,
            subagents,
            subagent_parallel,
        } = options;

        let mut command = Command::new(&binary);
        command.arg("--mode").arg("rpc");
        if let Some(session_id) = resume.as_deref() {
            if !session_id.trim().is_empty() {
                command.arg("--resume").arg(session_id);
            }
        }
        // A per-workspace override keeps one tab's provider and model out of the
        // global `config.toml`, so other tabs and the CLI keep their own.
        if let Some(provider) = provider.as_deref() {
            if !provider.trim().is_empty() {
                command.arg("--provider").arg(provider);
            }
        }
        if let Some(model) = model.as_deref() {
            if !model.trim().is_empty() {
                command.arg("--model").arg(model);
            }
        }
        if let Some(mode) = subagents.as_deref() {
            if !matches!(mode, "off" | "auto" | "force") {
                return Err(format!(
                    "unknown subagent mode `{mode}`; expected off, auto, or force"
                ));
            }
            command.arg("--subagents").arg(mode);
        }
        if let Some(limit) = subagent_parallel {
            if limit == 0 || limit > 8 {
                return Err("subagent parallelism must be between 1 and 8".to_owned());
            }
            command.arg("--subagents-parallel").arg(limit.to_string());
        }
        command
            .current_dir(&workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = command
            .spawn()
            .map_err(|error| format!("failed to start {}: {error}", binary.display()))?;
        let stdin = child.stdin.take().ok_or("codie stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("codie stdout unavailable")?;
        let stderr = child.stderr.take().ok_or("codie stderr unavailable")?;

        let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        spawn_stderr_task(stderr, events.clone(), Arc::clone(&tail));

        let mut reader = BufReader::new(stdout);
        let (protocol, features, header) = handshake(&mut reader, &mut child, &tail).await?;

        let info = SessionInfo {
            session_id: header.id,
            cwd: header.cwd,
            protocol,
            features,
            resumed: resume.is_some(),
            persisted: header.persisted,
        };

        spawn_stdout_task(reader, events);
        *self.stdin.lock().await = Some(stdin);
        *self.child.lock().await = Some(child);
        Ok(info)
    }

    /// Returns the sidecar process id, if a session is running.
    pub async fn pid(&self) -> Option<u32> {
        self.child
            .lock()
            .await
            .as_ref()
            .and_then(|child| child.id())
    }

    /// Sends one command and returns the request id used for correlation.
    pub async fn send(&self, command: RpcCommand) -> Result<String, String> {
        let id = next_id(command.name());
        let request = RpcRequest {
            id: Some(id.clone()),
            command,
        };
        let written = {
            let mut guard = self.stdin.lock().await;
            let Some(stdin) = guard.as_mut() else {
                return Err("no codie session is running".to_owned());
            };
            write_request(stdin, &request, self.timeouts.write).await
        };
        if let Err(error) = written {
            // A failed or timed-out write can leave half a line in the pipe, so
            // the JSONL framing is no longer trustworthy. Kill the sidecar
            // rather than reuse it; the webview reconnects when stdout closes.
            self.kill().await;
            return Err(error);
        }
        Ok(id)
    }

    /// Stops the sidecar, first politely, then by force.
    ///
    /// This never waits behind an in-flight write: a sidecar that stopped
    /// reading stdin must still be killable, or closing a window or quitting
    /// the app would hang.
    pub async fn stop(&self) {
        let polite = matches!(
            timeout(self.timeouts.shutdown_write, self.send_shutdown()).await,
            Ok(Ok(()))
        );

        // Dropping stdin closes the pipe, which also ends a sidecar that ignored
        // the shutdown request. `try_lock` keeps a wedged write from blocking.
        if let Ok(mut guard) = self.stdin.try_lock() {
            guard.take();
        }

        let Some(mut child) = self.child.lock().await.take() else {
            return;
        };
        if polite && timeout(self.timeouts.shutdown, child.wait()).await.is_ok() {
            return;
        }
        let _ = child.kill().await;
        let _ = child.wait().await;
    }

    /// Sends the polite `shutdown` request.
    async fn send_shutdown(&self) -> Result<(), String> {
        let request = RpcRequest {
            id: Some(next_id("shutdown")),
            command: RpcCommand::Shutdown,
        };
        let mut guard = self.stdin.lock().await;
        let Some(stdin) = guard.as_mut() else {
            return Err("no codie session is running".to_owned());
        };
        write_request(stdin, &request, self.timeouts.write).await
    }

    /// Kills the sidecar and releases both slots.
    async fn kill(&self) {
        if let Ok(mut guard) = self.stdin.try_lock() {
            guard.take();
        }
        let child = self.child.lock().await.take();
        if let Some(mut child) = child {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }
}

fn spawn_stderr_task<S: EventSink>(
    stderr: tokio::process::ChildStderr,
    events: S,
    tail: Arc<Mutex<VecDeque<String>>>,
) {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(mut tail) = tail.lock() {
                if tail.len() == STDERR_TAIL {
                    tail.pop_front();
                }
                tail.push_back(line.clone());
            }
            events.emit(BridgeEvent::Stderr { line });
        }
    });
}

fn spawn_stdout_task<S: EventSink>(reader: BufReader<ChildStdout>, events: S) {
    tokio::spawn(async move {
        let mut lines = reader.lines();
        // Cumulative updates are held back and replaced in place. Every other
        // record flushes them first so ordering is preserved.
        let mut pending: Vec<(Option<String>, Value)> = Vec::new();
        let mut deadline: Option<Instant> = None;

        loop {
            let tick = async {
                match deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending::<()>().await,
                }
            };

            tokio::select! {
                line = lines.next_line() => match line {
                    Ok(Some(line)) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        match serde_json::from_str::<Value>(trimmed) {
                            Ok(record) => {
                                match coalesce_key(&record) {
                                    Some(key) => {
                                        deadline.get_or_insert_with(|| Instant::now() + DELTA_COALESCE);
                                        match pending.iter_mut().find(|(held, _)| *held == key) {
                                            Some(slot) => slot.1 = record,
                                            None => {
                                                if pending.len() >= MAX_PENDING_RECORDS {
                                                    flush_pending(&events, &mut pending);
                                                }
                                                pending.push((key, record));
                                            }
                                        }
                                    }
                                    None => {
                                        flush_pending(&events, &mut pending);
                                        deadline = None;
                                        events.emit(BridgeEvent::Record { record });
                                    }
                                }
                            }
                            Err(error) => {
                                flush_pending(&events, &mut pending);
                                deadline = None;
                                events.emit(BridgeEvent::Error {
                                    message: format!("invalid record from codie: {error}"),
                                });
                            }
                        }
                    }
                    Ok(None) => {
                        flush_pending(&events, &mut pending);
                        events.emit(BridgeEvent::Closed);
                        break;
                    }
                    Err(error) => {
                        flush_pending(&events, &mut pending);
                        events.emit(BridgeEvent::Error {
                            message: format!("failed reading codie output: {error}"),
                        });
                        events.emit(BridgeEvent::Closed);
                        break;
                    }
                },
                _ = tick, if !pending.is_empty() => {
                    flush_pending(&events, &mut pending);
                    deadline = None;
                }
            }
        }
    });
}

/// Returns the key an update can be coalesced under, or `None` when the record
/// must be forwarded as it arrives.
///
/// Streaming message and tool-progress updates are snapshots of the current
/// state rather than deltas, so only the newest one per key matters. A tool that
/// floods progress would otherwise push every intermediate snapshot to the
/// webview.
fn coalesce_key(record: &Value) -> Option<Option<String>> {
    match record.get("type").and_then(Value::as_str) {
        Some("message_update") => Some(None),
        Some("tool_execution_update") => Some(
            record
                .get("tool_call_id")
                .and_then(Value::as_str)
                .map(str::to_owned),
        ),
        _ => None,
    }
}

fn flush_pending<S: EventSink>(events: &S, pending: &mut Vec<(Option<String>, Value)>) {
    for (_, record) in pending.drain(..) {
        events.emit(BridgeEvent::Record { record });
    }
}

async fn handshake(
    reader: &mut BufReader<ChildStdout>,
    child: &mut Child,
    tail: &Arc<Mutex<VecDeque<String>>>,
) -> Result<(u32, Vec<RpcFeature>, RpcSessionHeader), String> {
    let mut protocol = None;
    let mut features = Vec::new();
    let mut header = None;
    let mut line = String::new();
    // Startup may emit other records before `rpc_ready` and `session` (an
    // extension banner, a warning response). Skipping them is fine; a hard cap
    // of four lines turned one extra record into a misleading startup failure.
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;

    for _ in 0..MAX_HANDSHAKE_LINES {
        line.clear();
        let read = timeout(
            deadline.saturating_duration_since(Instant::now()),
            reader.read_line(&mut line),
        )
        .await
        .map_err(|_| {
            format!(
                "codie did not respond within {}s",
                HANDSHAKE_TIMEOUT.as_secs()
            )
        })?
        .map_err(|error| format!("failed to read codie handshake: {error}"))?;

        if read == 0 {
            let status = match child.try_wait() {
                Ok(Some(status)) => format!(" (exit status {status})"),
                _ => String::new(),
            };
            return Err(format!(
                "codie exited before the handshake completed{status}{}",
                stderr_tail(tail)
            ));
        }

        let value: Value = serde_json::from_str(line.trim())
            .map_err(|error| format!("invalid handshake record from codie: {error}"))?;

        match value.get("type").and_then(Value::as_str) {
            Some("rpc_ready") => {
                let ready: RpcReady = serde_json::from_value(value)
                    .map_err(|error| format!("invalid rpc_ready record: {error}"))?;
                protocol = Some(ready.version);
                features = ready.features;
            }
            Some("session") => {
                let parsed: RpcSessionHeader = serde_json::from_value(value)
                    .map_err(|error| format!("invalid session record: {error}"))?;
                header = Some(parsed);
            }
            Some("response") => {
                let response: RpcResponse = serde_json::from_value(value)
                    .map_err(|error| format!("invalid response record: {error}"))?;
                if !response.success {
                    return Err(format!(
                        "codie rejected startup: {}",
                        response
                            .error
                            .map(|error| error.message)
                            .unwrap_or_else(|| "unknown error".to_owned())
                    ));
                }
            }
            _ => {}
        }

        if protocol.is_some() && header.is_some() {
            break;
        }
    }

    match (protocol, header) {
        (Some(protocol), Some(header)) => Ok((protocol, features, header)),
        (None, _) => Err(format!(
            "codie did not send an rpc_ready record{}",
            stderr_tail(tail)
        )),
        (_, None) => Err(format!(
            "codie did not send a session record{}",
            stderr_tail(tail)
        )),
    }
}

fn stderr_tail(tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    let Ok(tail) = tail.lock() else {
        return String::new();
    };
    if tail.is_empty() {
        return String::new();
    }
    let lines = tail.iter().cloned().collect::<Vec<_>>().join("\n");
    format!("\n{lines}")
}

/// Resolves the codie binary: explicit override, local build in development,
/// then `PATH`. Bundled sidecar resolution arrives with packaging (M7).
pub(crate) fn resolve_binary() -> Result<PathBuf, String> {
    resolve_binary_source().map(|(path, _)| path)
}

/// Resolves the binary and reports which lookup produced it.
pub(crate) fn resolve_binary_source() -> Result<(PathBuf, &'static str), String> {
    if let Some(value) = env::var_os("CODIE_DESKTOP_BIN") {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Ok((path, "environment"));
        }
        return Err(format!(
            "CODIE_DESKTOP_BIN points at {}, which is not a file",
            path.display()
        ));
    }

    if cfg!(debug_assertions) {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        for candidate in [
            manifest.join("../../target/debug/codie"),
            manifest.join("../../target/release/codie"),
        ] {
            if candidate.is_file() {
                return Ok((candidate, "development"));
            }
        }
    }

    let name = if cfg!(windows) { "codie.exe" } else { "codie" };

    // A packaged app ships the CLI next to the main executable so it works
    // without a shell PATH or a `target/` checkout.
    if let Ok(executable) = env::current_exe() {
        if let Some(directory) = executable.parent() {
            let candidate = directory.join(name);
            if candidate.is_file() {
                return Ok((candidate, "bundle"));
            }
        }
    }

    if let Some(paths) = env::var_os("PATH") {
        for directory in env::split_paths(&paths) {
            let candidate = directory.join(name);
            if candidate.is_file() {
                return Ok((candidate, "path"));
            }
        }
    }

    Err("could not find the codie binary; set CODIE_DESKTOP_BIN or install codie".to_owned())
}
