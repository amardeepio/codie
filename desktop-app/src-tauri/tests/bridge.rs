//! Bridge integration tests against a fake sidecar.
//!
//! These exercise the real process supervision, handshake, framing, and
//! shutdown paths without needing a provider, credentials, or a network.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use codie_desktop_lib::bridge::{BridgeEvent, EventSink, StartOptions, Supervisor, Timeouts};
use codie_protocol::{RpcCommand, RpcFeature};
use serde_json::Value;

const FAKE_SIDECAR: &str = r#"#!/usr/bin/env python3
import json
import os
import sys


def send(record):
    sys.stdout.write(json.dumps(record) + "\n")
    sys.stdout.flush()


def message(text, stop_reason="stop"):
    return {
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "api": "fake",
        "provider": "fake",
        "model": "fake-1",
        "usage": {
            "input": 1,
            "output": 1,
            "cache_read": 0,
            "cache_write": 0,
            "total_tokens": 2,
            "cost": {
                "input": 0,
                "output": 0,
                "cache_read": 0,
                "cache_write": 0,
                "total": 0,
                "total_from_provider": False,
            },
        },
        "stop_reason": stop_reason,
        "timestamp": 0,
    }


send({"type": "rpc_ready", "version": 1})
send({"type": "session", "version": 1, "id": "fake-session", "timestamp": "", "cwd": os.getcwd()})

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    request = json.loads(line)
    command = request.get("command")
    request_id = request.get("id")
    if command == "prompt":
        send({"type": "response", "version": 1, "id": request_id, "command": "prompt", "success": True, "data": {"started": True}})
        send({"type": "agent_start"})
        burst = request.get("message") == "burst"
        send({"type": "message_start", "message": message("", "pending")})
        if burst:
            for index in range(1, 151):
                text = "x" * index
                send({"type": "message_update", "message": message(text), "delta": {"type": "text_delta", "index": 0, "delta": "x"}})
            send({"type": "message_end", "message": message("x" * 150)})
        else:
            send({"type": "message_update", "message": message("hello"), "delta": {"type": "text_delta", "index": 0, "delta": "hello"}})
            send({"type": "message_end", "message": message("hello")})
        send({"type": "agent_end", "messages": [], "status": "completed"})
        send({"type": "agent_settled", "aborted": False})
    elif command == "get_state":
        send({"type": "response", "version": 1, "id": request_id, "command": "get_state", "success": True, "data": {"cwd": os.getcwd(), "model": {"api": "fake", "provider": "fake", "model": "fake-1"}, "context_window": 1000, "thinking": "medium", "active": False, "messages": 1, "estimated_tokens": 2, "context_percent": 0}})
    elif command == "shutdown":
        send({"type": "response", "version": 1, "id": request_id, "command": "shutdown", "success": True, "data": {"shutdown": True}})
        break
"#;

#[derive(Clone, Default)]
struct TestSink(Arc<Mutex<Vec<BridgeEvent>>>);

impl TestSink {
    fn records(&self) -> Vec<Value> {
        self.0
            .lock()
            .expect("sink lock")
            .iter()
            .filter_map(|event| match event {
                BridgeEvent::Record { record } => Some(record.clone()),
                _ => None,
            })
            .collect()
    }

    fn stderr(&self) -> Vec<String> {
        self.0
            .lock()
            .expect("sink lock")
            .iter()
            .filter_map(|event| match event {
                BridgeEvent::Stderr { line } => Some(line.clone()),
                _ => None,
            })
            .collect()
    }
}

impl EventSink for TestSink {
    fn emit(&self, event: BridgeEvent) {
        self.0.lock().expect("sink lock").push(event);
    }
}

fn write_fake_sidecar(dir: &std::path::Path) -> PathBuf {
    let path = dir.join("fake-codie.py");
    std::fs::write(&path, FAKE_SIDECAR).expect("write fake sidecar");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&path).expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).expect("chmod");
    }
    path
}

async fn wait_for(sink: &TestSink, predicate: impl Fn(&Value) -> bool) {
    for _ in 0..120 {
        if sink.records().iter().any(&predicate) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for a record; saw {:?}", sink.records());
}

#[tokio::test]
async fn starts_prompts_and_stops_the_sidecar() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_fake_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let sink = TestSink::default();

    let info = supervisor
        .start_with_binary(
            binary.clone(),
            dir.path().to_path_buf(),
            StartOptions::default(),
            sink.clone(),
        )
        .await
        .expect("sidecar starts");

    assert_eq!(info.session_id, "fake-session");
    assert_eq!(info.protocol, 1);
    assert!(!info.resumed);
    assert_eq!(
        std::fs::canonicalize(&info.cwd).expect("canonical cwd"),
        std::fs::canonicalize(dir.path()).expect("canonical temp dir")
    );

    supervisor
        .send(RpcCommand::Prompt {
            message: "hello".to_owned(),
            attachments: Vec::new(),
        })
        .await
        .expect("prompt is written");

    wait_for(&sink, |record| record["type"] == "agent_settled").await;

    let records = sink.records();
    assert!(records.iter().any(|record| record["type"] == "response"
        && record["command"] == "prompt"
        && record["success"] == true));
    assert!(records
        .iter()
        .any(|record| record["type"] == "message_update"));
    assert!(records.iter().any(|record| record["type"] == "agent_end"));

    supervisor.stop().await;

    // A second start proves `stop` released the previous session and the
    // supervisor can be reused.
    let info = supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions {
                resume: Some("previous".to_owned()),
                ..Default::default()
            },
            sink.clone(),
        )
        .await
        .expect("sidecar restarts");
    assert!(info.resumed);
    supervisor.stop().await;
}

/// Writes a sidecar that records its argv, then completes the handshake.
fn write_argv_sidecar(dir: &std::path::Path) -> PathBuf {
    let binary = dir.join("argv-codie.py");
    std::fs::write(
        &binary,
        r#"#!/usr/bin/env python3
import json
import os
import sys

with open(os.path.join(os.getcwd(), "argv.json"), "w") as handle:
    json.dump(sys.argv[1:], handle)

print(json.dumps({"type": "rpc_ready", "version": 2, "features": ["permissions", "plan_mode"]}), flush=True)
print(json.dumps({
    "type": "session",
    "version": 1,
    "id": "argv-session",
    "timestamp": "",
    "cwd": os.getcwd(),
}), flush=True)

for line in sys.stdin:
    if json.loads(line).get("command") == "shutdown":
        break
"#,
    )
    .expect("write argv sidecar");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&binary).expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&binary, permissions).expect("chmod");
    }
    binary
}

/// Asserts that `--flag value` appears in the recorded argv.
fn assert_flag_pair(argv: &[String], flag: &str, value: &str) {
    let index = argv
        .iter()
        .position(|entry| entry == flag)
        .unwrap_or_else(|| panic!("missing {flag} in {argv:?}"));
    assert_eq!(
        argv.get(index + 1).map(String::as_str),
        Some(value),
        "{argv:?}"
    );
}

#[tokio::test]
async fn reports_sidecar_capabilities() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_argv_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let info = supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions::default(),
            TestSink::default(),
        )
        .await
        .expect("sidecar starts");

    assert!(info.features.contains(&RpcFeature::Permissions));
    assert!(info.features.contains(&RpcFeature::PlanMode));
    supervisor.stop().await;
}

#[tokio::test]
async fn passes_subagent_flags_to_the_sidecar() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_argv_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions {
                subagents: Some("auto".to_owned()),
                subagent_parallel: Some(2),
                ..Default::default()
            },
            sink,
        )
        .await
        .expect("sidecar starts");

    let argv: Vec<String> = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("argv.json")).expect("read argv"),
    )
    .expect("parse argv");
    let expected = [
        "--mode",
        "rpc",
        "--subagents",
        "auto",
        "--subagents-parallel",
        "2",
    ];
    for pair in expected.chunks(2) {
        assert_flag_pair(&argv, pair[0], pair[1]);
    }

    supervisor.stop().await;
}

#[tokio::test]
async fn passes_provider_and_model_overrides_to_the_sidecar() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_argv_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions {
                resume: Some("previous".to_owned()),
                provider: Some("openrouter".to_owned()),
                model: Some("some/model".to_owned()),
                ..Default::default()
            },
            sink,
        )
        .await
        .expect("sidecar starts");

    let argv: Vec<String> = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("argv.json")).expect("read argv"),
    )
    .expect("parse argv");
    assert_flag_pair(&argv, "--resume", "previous");
    assert_flag_pair(&argv, "--provider", "openrouter");
    assert_flag_pair(&argv, "--model", "some/model");

    supervisor.stop().await;
}

#[tokio::test]
async fn omits_blank_provider_and_model_overrides() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_argv_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions {
                provider: Some("   ".to_owned()),
                model: Some(String::new()),
                ..Default::default()
            },
            sink,
        )
        .await
        .expect("sidecar starts");

    let argv: Vec<String> = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("argv.json")).expect("read argv"),
    )
    .expect("parse argv");
    assert!(
        !argv
            .iter()
            .any(|entry| entry == "--provider" || entry == "--model"),
        "blank overrides must not become flags: {argv:?}"
    );

    supervisor.stop().await;
}

#[tokio::test]
async fn coalesces_streaming_message_updates() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_fake_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions::default(),
            sink.clone(),
        )
        .await
        .expect("sidecar starts");

    supervisor
        .send(RpcCommand::Prompt {
            message: "burst".to_owned(),
            attachments: Vec::new(),
        })
        .await
        .expect("prompt is written");

    wait_for(&sink, |record| record["type"] == "agent_settled").await;

    let updates = sink
        .records()
        .into_iter()
        .filter(|record| record["type"] == "message_update")
        .collect::<Vec<_>>();

    assert!(!updates.is_empty(), "no update survived coalescing");
    assert!(
        updates.len() < 50,
        "coalescing forwarded {} of 150 updates",
        updates.len()
    );
    let last = updates.last().expect("last update");
    assert_eq!(
        last["message"]["content"][0]["text"]
            .as_str()
            .expect("text content")
            .len(),
        150,
        "the newest cumulative message must win"
    );

    supervisor.stop().await;
}

#[tokio::test]
async fn surfaces_a_failing_sidecar_with_its_stderr() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = dir.path().join("failing-codie.py");
    std::fs::write(
        &binary,
        "#!/usr/bin/env python3\nimport sys\nsys.stderr.write('no provider configured\\n')\nsys.exit(2)\n",
    )
    .expect("write script");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&binary).expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&binary, permissions).expect("chmod");
    }

    let supervisor = Supervisor::default();
    let sink = TestSink::default();
    let error = supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions::default(),
            sink.clone(),
        )
        .await
        .expect_err("startup fails");

    assert!(error.contains("exited before the handshake"), "{error}");
    for _ in 0..40 {
        if sink
            .stderr()
            .iter()
            .any(|line| line.contains("no provider"))
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("stderr was not forwarded; saw {:?}", sink.stderr());
}

/// A sidecar that completes the handshake and then never reads stdin, which is
/// what a wedged agent process looks like to the bridge.
const WEDGED_SIDECAR: &str = r#"#!/usr/bin/env python3
import json
import os
import sys
import time

print(json.dumps({"type": "rpc_ready", "version": 2}), flush=True)
print(json.dumps({
    "type": "session",
    "version": 1,
    "id": "wedged-session",
    "timestamp": "",
    "cwd": os.getcwd(),
}), flush=True)

# Never read stdin: the pipe fills up and every write blocks.
time.sleep(600)
"#;

fn write_wedged_sidecar(dir: &std::path::Path) -> PathBuf {
    let path = dir.join("wedged-codie.py");
    std::fs::write(&path, WEDGED_SIDECAR).expect("write wedged sidecar");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&path).expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).expect("chmod");
    }
    path
}

fn fast_timeouts() -> Timeouts {
    Timeouts {
        write: Duration::from_millis(400),
        shutdown_write: Duration::from_millis(100),
        shutdown: Duration::from_millis(300),
    }
}

/// Big enough to fill the OS pipe buffer so the write genuinely blocks.
fn huge_prompt() -> RpcCommand {
    RpcCommand::Prompt {
        message: "x".repeat(8 * 1024 * 1024),
        attachments: Vec::new(),
    }
}

#[tokio::test]
async fn a_wedged_sidecar_fails_the_write_instead_of_blocking_forever() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_wedged_sidecar(dir.path());

    let supervisor = Supervisor::with_timeouts(fast_timeouts());
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions::default(),
            sink.clone(),
        )
        .await
        .expect("sidecar starts");
    assert!(supervisor.pid().await.is_some());

    let error = supervisor
        .send(huge_prompt())
        .await
        .expect_err("a wedged sidecar must not block the write forever");
    assert!(error.contains("did not accept input"), "{error}");

    // The half-written line left the framing untrustworthy, so the sidecar is
    // killed rather than reused.
    assert!(
        supervisor.pid().await.is_none(),
        "the wedged sidecar should have been killed"
    );

    // Later commands fail immediately instead of queueing behind the dead one.
    assert!(supervisor
        .send(RpcCommand::GetState)
        .await
        .expect_err("no session is left")
        .contains("no codie session"));
}

#[tokio::test]
async fn stop_does_not_wait_behind_a_wedged_write() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_wedged_sidecar(dir.path());

    let supervisor = Arc::new(Supervisor::with_timeouts(Timeouts {
        // Long enough that a shutdown waiting on this write would be obvious.
        write: Duration::from_secs(30),
        shutdown_write: Duration::from_millis(100),
        shutdown: Duration::from_millis(300),
    }));
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions::default(),
            sink.clone(),
        )
        .await
        .expect("sidecar starts");

    // Park a write that will never drain.
    let writer = Arc::clone(&supervisor);
    let pending = tokio::spawn(async move { writer.send(huge_prompt()).await });
    tokio::time::sleep(Duration::from_millis(200)).await;

    let started = std::time::Instant::now();
    supervisor.stop().await;
    let elapsed = started.elapsed();

    assert!(
        elapsed < Duration::from_secs(5),
        "stop waited {elapsed:?} behind a wedged write"
    );
    assert!(
        supervisor.pid().await.is_none(),
        "stop must have killed the sidecar"
    );

    // Killing the child breaks the pipe, so the parked write resolves too.
    let result = tokio::time::timeout(Duration::from_secs(5), pending)
        .await
        .expect("the parked write resolves once the child dies")
        .expect("writer task joined");
    assert!(result.is_err(), "the wedged write should fail");
}

/// Records every request line and answers `set_model` like the real sidecar.
const MODEL_SIDECAR: &str = r#"#!/usr/bin/env python3
import json
import os
import sys


def send(record):
    sys.stdout.write(json.dumps(record) + "\n")
    sys.stdout.flush()


send({"type": "rpc_ready", "version": 2})
send({"type": "session", "version": 1, "id": "model-session", "timestamp": "", "cwd": os.getcwd()})

with open(os.path.join(os.getcwd(), "requests.jsonl"), "a") as handle:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        handle.write(line + "\n")
        handle.flush()
        request = json.loads(line)
        command = request.get("command")
        request_id = request.get("id")
        if command == "set_model":
            model = request.get("model")
            if model == "unsupported-model":
                send({"type": "response", "version": 1, "id": request_id, "command": command, "success": False, "error": {"code": "unsupported", "message": "changing provider over RPC is not supported; restart codie instead"}})
            else:
                send({"type": "response", "version": 1, "id": request_id, "command": command, "success": True, "data": {"model": {"api": "fake", "provider": request.get("provider", "fake"), "model": model}, "context_window": 4242}})
        elif command == "shutdown":
            send({"type": "response", "version": 1, "id": request_id, "command": command, "success": True, "data": {"shutdown": True}})
            break
"#;

fn write_model_sidecar(dir: &std::path::Path) -> PathBuf {
    let path = dir.join("model-codie.py");
    std::fs::write(&path, MODEL_SIDECAR).expect("write model sidecar");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&path).expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).expect("chmod");
    }
    path
}

fn recorded_requests(dir: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("requests.jsonl"))
        .expect("read requests")
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("parse request"))
        .collect()
}

#[tokio::test]
async fn set_model_reaches_the_sidecar_without_a_restart() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_model_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions::default(),
            sink.clone(),
        )
        .await
        .expect("sidecar starts");

    supervisor
        .send(RpcCommand::SetModel {
            model: "fake-2".to_owned(),
            provider: Some("fake".to_owned()),
        })
        .await
        .expect("set_model is written");

    wait_for(&sink, |record| {
        record["type"] == "response" && record["command"] == "set_model"
    })
    .await;

    // The command carries the model and provider verbatim.
    let requests = recorded_requests(dir.path());
    let sent = requests
        .iter()
        .find(|request| request["command"] == "set_model")
        .expect("a set_model request was written");
    assert_eq!(sent["model"], "fake-2");
    assert_eq!(sent["provider"], "fake");
    assert!(sent["id"].is_string(), "the request carries an id");

    // The success response is forwarded, so the webview can refresh from it.
    let response = sink
        .records()
        .into_iter()
        .find(|record| record["type"] == "response" && record["command"] == "set_model")
        .expect("a set_model response arrived");
    assert_eq!(response["success"], true);
    assert_eq!(response["data"]["model"]["model"], "fake-2");
    assert_eq!(response["data"]["context_window"], 4242);

    // The sidecar is still the same process: nothing restarted it.
    assert!(supervisor.pid().await.is_some());

    supervisor.stop().await;
}

#[tokio::test]
async fn a_rejected_set_model_is_forwarded_verbatim() {
    let dir = tempfile::tempdir().expect("temp dir");
    let binary = write_model_sidecar(dir.path());

    let supervisor = Supervisor::default();
    let sink = TestSink::default();
    supervisor
        .start_with_binary(
            binary,
            dir.path().to_path_buf(),
            StartOptions::default(),
            sink.clone(),
        )
        .await
        .expect("sidecar starts");

    supervisor
        .send(RpcCommand::SetModel {
            model: "unsupported-model".to_owned(),
            provider: Some("other".to_owned()),
        })
        .await
        .expect("set_model is written");

    wait_for(&sink, |record| {
        record["type"] == "response" && record["command"] == "set_model"
    })
    .await;

    let response = sink
        .records()
        .into_iter()
        .find(|record| record["type"] == "response" && record["command"] == "set_model")
        .expect("a set_model response arrived");
    assert_eq!(response["success"], false);
    assert_eq!(response["error"]["code"], "unsupported");

    supervisor.stop().await;
}
