//! RPC command-matrix conformance tests (`PROTO-003`, `PROTO-006`).

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Output, Stdio};
use std::sync::{Arc, Mutex};

use codie_testkit::TempHome;
use codie_testkit::spec;
use serde_json::{Value, json};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn sse(frames: &[&str]) -> String {
    let mut body = String::new();
    for frame in frames {
        body.push_str("data: ");
        body.push_str(frame);
        body.push_str("\n\n");
    }
    body.push_str("data: [DONE]\n\n");
    body
}

async fn mount_completion(server: &MockServer, text: &str) {
    let body = sse(&[
        &format!(
            r#"{{"id":"resp","choices":[{{"index":0,"delta":{{"role":"assistant","content":"{text}"}}}}]}}"#
        ),
        r#"{"id":"resp","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}"#,
        r#"{"id":"resp","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}"#,
    ]);
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body),
        )
        .mount(server)
        .await;
}

struct Rpc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl Rpc {
    fn start(server: &MockServer, home: &TempHome, cwd: &Path) -> Self {
        Self::start_with_args(server, home, cwd, &[])
    }

    fn start_with_args(server: &MockServer, home: &TempHome, cwd: &Path, extra: &[&str]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codie"));
        for (key, value) in home.envs() {
            command.env(key, value);
        }
        let mut child = command
            .env("DEEPSEEK_API_KEY", "test-key")
            .env_remove("OPENROUTER_API_KEY")
            .env_remove("GEMINI_API_KEY")
            .arg("--mode")
            .arg("rpc")
            .arg("--provider")
            .arg("deepseek")
            .arg("--base-url")
            .arg(server.uri())
            .arg("--cwd")
            .arg(cwd)
            .args(extra)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn codie rpc");

        let stdin = child.stdin.take().expect("stdin");
        let stdout = BufReader::new(child.stdout.take().expect("stdout"));
        Self {
            child,
            stdin,
            stdout,
        }
    }

    fn send(&mut self, value: Value) {
        self.send_raw(&value.to_string());
    }

    fn send_raw(&mut self, line: &str) {
        writeln!(self.stdin, "{line}").expect("write command");
        self.stdin.flush().expect("flush command");
    }

    fn next(&mut self) -> Value {
        let mut line = String::new();
        let read = self.stdout.read_line(&mut line).expect("read record");
        assert!(read > 0, "rpc server closed stdout unexpectedly");
        serde_json::from_str(&line).unwrap_or_else(|error| panic!("invalid JSON {line:?}: {error}"))
    }

    fn response(&mut self, id: &str) -> Value {
        loop {
            let record = self.next();
            if record["type"] == "response" && record["id"] == id {
                return record;
            }
        }
    }

    fn settle(&mut self) -> (Value, Vec<Value>) {
        let mut records = Vec::new();
        loop {
            let record = self.next();
            let settled = record["type"] == "agent_settled";
            records.push(record.clone());
            if settled {
                return (record, records);
            }
        }
    }

    fn finish(self) -> Output {
        drop(self.stdin);
        self.child.wait_with_output().expect("wait for codie")
    }

    fn wait(self) -> Output {
        self.child.wait_with_output().expect("wait for codie")
    }

    /// Closes stdin, then drains stdout to EOF and reaps the process.
    fn disconnect(self) -> (Vec<Value>, Output) {
        let Self {
            child,
            stdin,
            mut stdout,
        } = self;
        drop(stdin);
        let mut records = Vec::new();
        let mut line = String::new();
        loop {
            line.clear();
            let read = stdout.read_line(&mut line).expect("read record");
            if read == 0 {
                break;
            }
            if line.trim().is_empty() {
                continue;
            }
            records.push(
                serde_json::from_str(&line)
                    .unwrap_or_else(|error| panic!("invalid JSON {line:?}: {error}")),
            );
        }
        let output = child.wait_with_output().expect("wait for codie");
        (records, output)
    }
}

#[tokio::test]
#[spec("PROTO-003")]
#[spec("PROTO-006")]
async fn spec_proto_003_rpc_command_matrix() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());

    let ready = rpc.next();
    assert_eq!(ready["type"], "rpc_ready");
    assert_eq!(ready["version"], 2);
    assert!(
        ready["features"]
            .as_array()
            .expect("features")
            .iter()
            .any(|feature| feature == "permissions")
    );
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "state", "command": "get_state"}));
    let response = rpc.response("state");
    assert_eq!(response["success"], true);
    assert_eq!(response["command"], "get_state");
    assert_eq!(response["version"], 2);
    assert_eq!(response["data"]["model"]["model"], "deepseek-flash");
    assert!(response["data"]["total_tokens"].is_number());
    assert!(response["data"]["cost"].is_number());

    rpc.send(json!({"id": "messages", "command": "get_messages"}));
    assert_eq!(rpc.response("messages")["data"]["messages"], json!([]));

    rpc.send(json!({"id": "thinking", "command": "set_thinking", "level": "high"}));
    assert_eq!(
        rpc.response("thinking")["data"]["thinking"],
        Value::String("high".into())
    );

    rpc.send(json!({"id": "model", "command": "set_model", "model": "deepseek-flash"}));
    assert!(rpc.response("model")["success"].as_bool().unwrap());

    rpc.send(json!({"id": "stats", "command": "get_session_stats"}));
    let stats = rpc.response("stats");
    assert!(stats["data"]["context_window"].as_u64().unwrap() > 0);

    rpc.send(json!({"id": "new", "command": "new_session"}));
    let fresh = rpc.response("new");
    assert!(fresh["success"].as_bool().unwrap());
    assert!(fresh["data"]["session"].as_str().unwrap().len() >= 8);

    rpc.send_raw("this is not json");
    let bad = rpc.next();
    assert_eq!(bad["success"], false);
    assert_eq!(bad["error"]["code"], "bad_request");

    rpc.send(json!({"id": "unknown", "command": "not_a_command"}));
    let unknown = rpc.response("unknown");
    assert_eq!(unknown["success"], false);
    assert_eq!(unknown["error"]["code"], "bad_request");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert_eq!(rpc.response("stop")["success"], true);
    let output = rpc.finish();
    assert!(output.status.success(), "{output:?}");
}

#[tokio::test]
#[spec("PROTO-003")]
#[spec("PROTO-004")]
#[spec("PROTO-006")]
async fn spec_proto_003_prompt_streams_events_and_exports_html() {
    let server = MockServer::start().await;
    mount_completion(&server, "hello from rpc").await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());

    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "run", "command": "prompt", "message": "say hello"}));
    let started = rpc.response("run");
    assert!(started["success"].as_bool().unwrap());
    assert_eq!(started["data"]["started"], true);

    let (settled, records) = rpc.settle();
    assert_eq!(settled["aborted"], false, "{records:?}");
    assert!(
        records
            .iter()
            .any(|record| record["type"] == "message_end"
                && record["message"]["role"] == "assistant"),
        "assistant message missing: {records:?}"
    );
    assert!(
        records.iter().any(|record| record["type"] == "agent_end"),
        "agent_end missing: {records:?}"
    );

    rpc.send(json!({"id": "usage", "command": "get_state"}));
    let usage = rpc.response("usage");
    assert!(
        usage["data"]["total_tokens"].as_u64().unwrap() >= 15,
        "{usage:?}"
    );
    assert!(usage["data"]["cost"].is_number(), "{usage:?}");

    let export = work.path().join("transcript.html");
    rpc.send(json!({
        "id": "html",
        "command": "export_html",
        "path": export.display().to_string(),
    }));
    let exported = rpc.response("html");
    assert!(exported["success"].as_bool().unwrap(), "{exported:?}");

    let html = std::fs::read_to_string(&export).expect("html export");
    assert!(html.starts_with("<!doctype html>"));
    assert!(html.contains("hello from rpc"));
    assert!(html.contains("say hello"));
    assert!(!html.contains("<script"));

    rpc.send(json!({"id": "entries", "command": "get_entries"}));
    let entries = rpc.response("entries");
    assert!(
        entries["data"]["entries"].as_array().unwrap().len() >= 3,
        "{entries:?}"
    );

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-006")]
async fn spec_proto_006_stdin_eof_exits_zero() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let rpc = Rpc::start(&server, &home, work.path());

    let output = rpc.finish();
    assert!(output.status.success(), "{output:?}");
    assert!(output.stdout.is_empty() || output.status.success());
}

#[tokio::test]
#[spec("PROTO-006")]
async fn spec_proto_006_sigterm_uses_the_signal_exit_code() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    eprintln!("checkpoint: read startup");
    let pid = rpc.child.id();
    let status = Command::new("kill")
        .arg("-TERM")
        .arg(pid.to_string())
        .status()
        .expect("send SIGTERM");
    assert!(status.success());
    eprintln!("checkpoint: sent signal to {pid}");

    let output = rpc.wait();
    eprintln!("checkpoint: waited");
    assert_eq!(output.status.code(), Some(143), "{output:?}");
}

// ---------------------------------------------------------------------------
// Protocol v2: permissions, credentials, catalog/config, and attachments.
// ---------------------------------------------------------------------------

fn tool_call_frame(id: &str, name: &str, arguments: &str) -> String {
    format!(
        r#"{{"id":"resp","choices":[{{"index":0,"delta":{{"tool_calls":[{{"index":0,"id":"{id}","type":"function","function":{{"name":"{name}","arguments":{arguments}}}}}]}}}}]}}"#,
        arguments = serde_json::to_string(arguments).expect("arguments encode")
    )
}

fn finish_frame(reason: &str) -> String {
    format!(r#"{{"id":"resp","choices":[{{"index":0,"delta":{{}},"finish_reason":"{reason}"}}]}}"#)
}

fn usage_frame() -> &'static str {
    r#"{"id":"resp","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}"#
}

fn text_frame(text: &str) -> String {
    format!(
        r#"{{"id":"resp","choices":[{{"index":0,"delta":{{"role":"assistant","content":{}}}}}]}}"#,
        serde_json::to_string(text).expect("text encodes")
    )
}

async fn mount_sequence(server: &MockServer, bodies: Vec<String>, expected: Option<u64>) {
    let queue = Arc::new(Mutex::new(VecDeque::from(bodies)));
    let responder_queue = Arc::clone(&queue);
    let mut mock = Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(move |_request: &wiremock::Request| {
            let mut queue = responder_queue.lock().expect("script queue");
            let body = queue.pop_front().expect("a scripted response per request");
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body)
        });
    if let Some(expected) = expected {
        mock = mock.expect(expected);
    }
    mock.mount(server).await;
}

/// Mounts a scripted sequence and records every request body for assertions
/// about what the model was actually offered.
async fn mount_capture(
    server: &MockServer,
    bodies: Vec<String>,
    expected: Option<u64>,
) -> Arc<Mutex<Vec<Value>>> {
    let queue = Arc::new(Mutex::new(VecDeque::from(bodies)));
    let captured = Arc::new(Mutex::new(Vec::new()));
    let responder_queue = Arc::clone(&queue);
    let responder_captured = Arc::clone(&captured);
    let mut mock = Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(move |request: &wiremock::Request| {
            if let Ok(body) = serde_json::from_slice::<Value>(&request.body) {
                responder_captured.lock().expect("capture").push(body);
            }
            let mut queue = responder_queue.lock().expect("script queue");
            let body = queue.pop_front().expect("a scripted response per request");
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body)
        });
    if let Some(expected) = expected {
        mock = mock.expect(expected);
    }
    mock.mount(server).await;
    captured
}

fn request_tool_names(body: &Value) -> Vec<String> {
    body.get("tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .filter_map(|tool| {
                    tool.pointer("/function/name")
                        .or_else(|| tool.get("name"))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn write_script(path: &str, content: &str) -> Vec<String> {
    let arguments = json!({"path": path, "content": content}).to_string();
    vec![
        sse(&[
            &tool_call_frame("call_write", "write", &arguments),
            &finish_frame("tool_calls"),
            usage_frame(),
        ]),
        sse(&[&text_frame("done"), &finish_frame("stop"), usage_frame()]),
    ]
}

fn tool_results(records: &[Value]) -> Vec<&Value> {
    records
        .iter()
        .filter(|record| record["type"] == "tool_execution_end")
        .collect()
}

#[tokio::test]
#[spec("PROTO-011")]
async fn spec_proto_011_handshake_advertises_v2_features() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());

    let ready = rpc.next();
    assert_eq!(ready["type"], "rpc_ready");
    assert_eq!(ready["version"], 2);
    let features = ready["features"].as_array().expect("features");
    for expected in [
        "permissions",
        "auth",
        "catalog",
        "config",
        "attachments",
        "subagents",
        "sessions",
        "plan_mode",
    ] {
        assert!(
            features.iter().any(|feature| feature == expected),
            "missing feature {expected}: {ready:?}"
        );
    }
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[spec("PROTO-016")]
#[tokio::test]
async fn plan_mode_toggles_and_is_reported_in_state() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "plan-on", "command": "set_plan_mode", "enabled": true}));
    let on = rpc.response("plan-on");
    assert!(on["success"].as_bool().unwrap(), "{on}");
    assert_eq!(on["data"]["enabled"], true);

    rpc.send(json!({"id": "state", "command": "get_state"}));
    let state = rpc.response("state");
    assert_eq!(state["data"]["plan_mode"], true, "{state}");

    rpc.send(json!({"id": "plan-off", "command": "set_plan_mode", "enabled": false}));
    let off = rpc.response("plan-off");
    assert!(off["success"].as_bool().unwrap(), "{off}");
    assert_eq!(off["data"]["enabled"], false);

    rpc.send(json!({"id": "state-2", "command": "get_state"}));
    let state = rpc.response("state-2");
    assert_eq!(state["data"]["plan_mode"], false, "{state}");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-007")]
async fn spec_proto_007_permission_request_allows_a_write() {
    let server = MockServer::start().await;
    mount_sequence(
        &server,
        write_script("created.txt", "hello from rpc\n"),
        Some(2),
    )
    .await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "mode", "command": "set_permission_mode", "mode": "ask"}));
    let mode = rpc.response("mode");
    assert!(mode["success"].as_bool().unwrap());
    assert_eq!(mode["data"]["mode"], "ask");

    rpc.send(json!({"id": "run", "command": "prompt", "message": "create created.txt"}));
    assert!(rpc.response("run")["success"].as_bool().unwrap());

    let permission = loop {
        let record = rpc.next();
        if record["type"] == "permission_request" {
            break record;
        }
    };
    assert_eq!(permission["version"], 2);
    assert_eq!(permission["tool"], "write");
    assert_eq!(permission["tool_call_id"], "call_write");
    assert_eq!(permission["arguments"]["path"], "created.txt");
    let request_id = permission["id"].as_str().expect("permission id").to_owned();

    rpc.send(json!({
        "id": "answer",
        "command": "permission_response",
        "request_id": request_id,
        "decision": "allow_once",
    }));
    let (settled, records) = rpc.settle();
    assert_eq!(settled["aborted"], false, "{records:?}");
    let results = tool_results(&records);
    assert_eq!(results.len(), 1, "{records:?}");
    assert_eq!(results[0]["is_error"], false, "{records:?}");
    assert_eq!(
        std::fs::read_to_string(work.path().join("created.txt")).expect("written file"),
        "hello from rpc\n"
    );

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-007")]
async fn spec_proto_007_headless_mode_denies_without_a_prompt() {
    let server = MockServer::start().await;
    mount_sequence(
        &server,
        write_script("blocked.txt", "should not exist\n"),
        Some(2),
    )
    .await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "run", "command": "prompt", "message": "create blocked.txt"}));
    assert!(rpc.response("run")["success"].as_bool().unwrap());
    let (settled, records) = rpc.settle();
    assert_eq!(settled["aborted"], false, "{records:?}");
    let results = tool_results(&records);
    assert_eq!(results.len(), 1, "{records:?}");
    assert_eq!(results[0]["is_error"], true, "{records:?}");
    assert!(!work.path().join("blocked.txt").exists());

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-007")]
async fn spec_proto_007_unknown_permission_is_rejected() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({
        "id": "answer",
        "command": "permission_response",
        "request_id": "perm-missing",
        "decision": "allow_once",
    }));
    let response = rpc.response("answer");
    assert_eq!(response["success"], false);
    assert_eq!(response["error"]["code"], "unknown_permission");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-008")]
async fn spec_proto_008_auth_commands_store_and_remove_keys() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "status", "command": "auth_status"}));
    let status = rpc.response("status");
    assert!(status["success"].as_bool().unwrap());
    let providers = status["data"]["providers"].as_array().expect("providers");
    let deepseek = providers
        .iter()
        .find(|provider| provider["provider"] == "deepseek")
        .expect("deepseek status");
    assert_eq!(deepseek["configured"], true);
    assert_eq!(deepseek["source"], "environment");

    let secret = "sk-test-secret-value";
    rpc.send(json!({
        "id": "set",
        "command": "auth_set_key",
        "provider": "gemini",
        "key": secret,
    }));
    let stored = rpc.response("set");
    assert!(stored["success"].as_bool().unwrap(), "{stored:?}");
    assert_eq!(stored["data"]["configured"], true);
    assert!(
        !stored.to_string().contains(secret),
        "the response must not echo the key"
    );

    rpc.send(json!({"id": "status2", "command": "auth_status"}));
    let status = rpc.response("status2");
    let gemini = status["data"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|provider| provider["provider"] == "gemini")
        .expect("gemini status");
    assert_eq!(gemini["configured"], true);
    assert_eq!(gemini["source"], "stored");

    rpc.send(json!({"id": "logout", "command": "auth_logout", "provider": "gemini"}));
    let logout = rpc.response("logout");
    assert_eq!(logout["data"]["removed"], true);

    rpc.send(json!({"id": "logout2", "command": "auth_logout", "provider": "gemini"}));
    assert_eq!(rpc.response("logout2")["data"]["removed"], false);

    rpc.send(json!({
        "id": "bad",
        "command": "auth_set_key",
        "provider": "not-a-provider",
        "key": "x",
    }));
    assert_eq!(rpc.response("bad")["error"]["code"], "unknown_provider");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-009")]
async fn spec_proto_009_catalog_and_config_round_trip() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "catalog", "command": "get_catalog"}));
    let catalog = rpc.response("catalog");
    assert!(catalog["success"].as_bool().unwrap());
    assert!(!catalog["data"]["models"].as_array().unwrap().is_empty());
    assert!(
        catalog["data"]["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|provider| provider["id"] == "deepseek")
    );

    rpc.send(json!({"id": "config", "command": "get_config"}));
    let config = rpc.response("config");
    assert!(config["success"].as_bool().unwrap());
    assert!(
        config["data"]["config_path"]
            .as_str()
            .unwrap()
            .ends_with("config.toml")
    );
    assert!(config["data"].get("allow").is_some());
    assert!(config["data"].get("api_key").is_none());

    rpc.send(
        json!({"id": "thinking", "command": "set_config", "key": "thinking", "value": "high"}),
    );
    let applied = rpc.response("thinking");
    assert!(applied["success"].as_bool().unwrap(), "{applied:?}");
    assert_eq!(applied["data"]["restart_required"], false);

    rpc.send(json!({"id": "state", "command": "get_state"}));
    assert_eq!(rpc.response("state")["data"]["thinking"], "high");

    rpc.send(json!({"id": "turn", "command": "set_config", "key": "max-turns", "value": "7"}));
    assert_eq!(rpc.response("turn")["data"]["restart_required"], false);

    rpc.send(json!({"id": "provider", "command": "set_config", "key": "provider", "value": "openrouter"}));
    assert_eq!(rpc.response("provider")["data"]["restart_required"], true);

    rpc.send(json!({"id": "bad", "command": "set_config", "key": "thinking", "value": "extreme"}));
    assert_eq!(rpc.response("bad")["error"]["code"], "invalid_argument");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-010")]
async fn spec_proto_010_prompt_attachments_are_inlined() {
    let server = MockServer::start().await;
    mount_completion(&server, "read the notes").await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    std::fs::write(work.path().join("notes.txt"), "attached content").expect("write notes");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({
        "id": "run",
        "command": "prompt",
        "message": "summarize the notes",
        "attachments": [{"type": "path", "path": "notes.txt"}],
    }));
    let started = rpc.response("run");
    assert!(started["success"].as_bool().unwrap(), "{started:?}");
    assert_eq!(started["data"]["started"], true);

    let (settled, records) = rpc.settle();
    assert_eq!(settled["aborted"], false, "{records:?}");

    rpc.send(json!({"id": "messages", "command": "get_messages"}));
    let messages = rpc.response("messages");
    let user = messages["data"]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "user")
        .expect("user message");
    let content = user["content"].as_array().unwrap();
    let text = content
        .iter()
        .filter(|block| block["type"] == "text")
        .map(|block| block["text"].as_str().unwrap_or_default())
        .collect::<String>();
    assert!(text.contains("attached content"), "{user:?}");
    assert!(text.contains("<file"), "{user:?}");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-010")]
async fn spec_proto_010_invalid_inline_image_is_reported() {
    let server = MockServer::start().await;
    mount_completion(&server, "ok").await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({
        "id": "run",
        "command": "prompt",
        "message": "see this",
        "attachments": [{"type": "image", "data": "not-base64", "mime_type": "image/png"}],
    }));
    let started = rpc.response("run");
    assert!(started["success"].as_bool().unwrap(), "{started:?}");
    let warnings = started["data"]["warnings"].as_array().expect("warnings");
    assert!(!warnings.is_empty(), "{started:?}");

    let _ = rpc.settle();
    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-014")]
async fn spec_proto_014_steer_and_follow_up_accept_attachments() {
    let server = MockServer::start().await;
    mount_sequence(
        &server,
        write_script("attached.txt", "never written\n"),
        None,
    )
    .await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    std::fs::write(work.path().join("note.txt"), "attached content\n").expect("write note");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "mode", "command": "set_permission_mode", "mode": "ask"}));
    assert!(rpc.response("mode")["success"].as_bool().unwrap());
    rpc.send(json!({"id": "run", "command": "prompt", "message": "write a file"}));
    assert!(rpc.response("run")["success"].as_bool().unwrap());

    loop {
        if rpc.next()["type"] == "permission_request" {
            break;
        }
    }

    rpc.send(json!({
        "id": "steer",
        "command": "steer",
        "message": "also read this",
        "attachments": [
            {"type": "path", "path": "note.txt"},
            {"type": "image", "data": "not-base64", "mime_type": "image/png"}
        ],
    }));
    let steer = rpc.response("steer");
    assert!(steer["success"].as_bool().unwrap(), "{steer:?}");
    assert_eq!(steer["data"]["queued"], true, "{steer:?}");
    assert!(
        !steer["data"]["warnings"].as_array().unwrap().is_empty(),
        "{steer:?}"
    );

    rpc.send(json!({
        "id": "follow",
        "command": "follow_up",
        "message": "and this",
        "attachments": [{"type": "path", "path": "note.txt"}],
    }));
    let follow = rpc.response("follow");
    assert!(follow["success"].as_bool().unwrap(), "{follow:?}");
    assert_eq!(follow["data"]["queued"], true, "{follow:?}");

    rpc.send(json!({"id": "stop", "command": "abort"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    let _ = rpc.settle();
    rpc.send(json!({"id": "shutdown", "command": "shutdown"}));
    assert!(rpc.response("shutdown")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

#[tokio::test]
#[spec("PROTO-007")]
async fn spec_proto_007_disconnect_denies_a_pending_request() {
    let server = MockServer::start().await;
    mount_sequence(
        &server,
        write_script("disconnected.txt", "never written\n"),
        None,
    )
    .await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "mode", "command": "set_permission_mode", "mode": "ask"}));
    assert!(rpc.response("mode")["success"].as_bool().unwrap());
    rpc.send(json!({"id": "run", "command": "prompt", "message": "write a file"}));
    assert!(rpc.response("run")["success"].as_bool().unwrap());

    let permission = loop {
        let record = rpc.next();
        if record["type"] == "permission_request" {
            break record;
        }
    };
    assert_eq!(permission["tool"], "write");

    let (records, output) = rpc.disconnect();
    assert!(output.status.success(), "{output:?}");

    let denied = records
        .iter()
        .find(|record| record["type"] == "tool_execution_end")
        .unwrap_or_else(|| panic!("missing tool result: {records:?}"));
    assert_eq!(denied["is_error"], true, "{records:?}");
    assert!(
        denied["result"]["content"]
            .as_array()
            .unwrap()
            .iter()
            .any(|block| block["text"]
                .as_str()
                .is_some_and(|text| text.contains("Permission denied"))),
        "{denied:?}"
    );
    assert!(
        records
            .iter()
            .any(|record| record["type"] == "agent_settled" && record["aborted"] == true)
    );
    assert!(!work.path().join("disconnected.txt").exists());
}

#[tokio::test]
#[spec("PROTO-012")]
async fn spec_proto_012_themes_are_semantic_hex_palettes() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "themes", "command": "get_themes"}));
    let response = rpc.response("themes");
    assert!(response["success"].as_bool().unwrap(), "{response:?}");
    let themes = response["data"]["themes"].as_array().expect("themes");
    assert_eq!(themes.len(), 9, "{themes:?}");
    assert!(
        themes.iter().all(|theme| theme["name"] != "system"),
        "system is resolved by the client"
    );

    let dark = themes
        .iter()
        .find(|theme| theme["name"] == "dark")
        .expect("dark theme");
    assert_eq!(dark["colors"]["background"], "#0a0a0a");
    assert_eq!(dark["colors"]["foreground"], "#eeeeee");
    assert_eq!(dark["colors"]["diff_add"], "#4fd6be");
    for theme in themes {
        let colors = theme["colors"].as_object().expect("colors object");
        assert_eq!(colors.len(), 29, "{} semantic colors", theme["name"]);
        assert!(
            colors.values().all(|value| value
                .as_str()
                .is_some_and(|hex| hex.len() == 7 && hex.starts_with('#'))),
            "{} contains a non-hex color",
            theme["name"]
        );
    }

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

/// Returns the tool names declared by the first persisted system message.
fn persisted_system_tools(path: &Path) -> Option<Vec<String>> {
    let contents = std::fs::read_to_string(path).ok()?;
    for line in contents.lines() {
        let entry: Value = serde_json::from_str(line).ok()?;
        if entry["type"] == "message" && entry["message"]["role"] == "system" {
            let tools = entry["message"]["tools"].as_array()?;
            return Some(
                tools
                    .iter()
                    .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
                    .collect(),
            );
        }
    }
    None
}

/// Returns every session JSONL file under `directory`, recursively.
fn session_files(directory: &Path) -> Vec<std::path::PathBuf> {
    let mut files = Vec::new();
    let Ok(entries) = std::fs::read_dir(directory) else {
        return files;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            files.extend(session_files(&path));
        } else if path
            .extension()
            .is_some_and(|extension| extension == "jsonl")
        {
            files.push(path);
        }
    }
    files
}

/// The desktop connects before any key exists and stores one over RPC, so the
/// server must start without a provider key and must not create an empty
/// session file just by running.
#[test]
fn rpc_starts_without_a_provider_key() {
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");

    let mut command = Command::new(env!("CARGO_BIN_EXE_codie"));
    home.apply(&mut command);
    for name in [
        "DEEPSEEK_API_KEY",
        "OPENROUTER_API_KEY",
        "GEMINI_API_KEY",
        "NEBIUS_API_KEY",
    ] {
        command.env_remove(name);
    }
    let mut child = command
        .arg("--mode")
        .arg("rpc")
        .arg("--provider")
        .arg("nebius")
        .arg("--cwd")
        .arg(work.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn codie rpc");

    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let mut line = String::new();
    stdout.read_line(&mut line).expect("read rpc_ready");
    assert!(line.contains(r#""type":"rpc_ready""#), "{line}");

    line.clear();
    stdout.read_line(&mut line).expect("read session");
    let session: Value = serde_json::from_str(line.trim()).expect("session record");
    assert_eq!(session["type"], "session");
    assert_eq!(session["persisted"], false, "{session}");

    let mut stdin = child.stdin.take().expect("stdin");
    writeln!(stdin, r#"{{"id":"state","command":"get_state"}}"#).expect("write state");
    writeln!(stdin, r#"{{"id":"stop","command":"shutdown"}}"#).expect("write shutdown");
    stdin.flush().expect("flush shutdown");

    line.clear();
    stdout.read_line(&mut line).expect("read state response");
    let state: Value = serde_json::from_str(line.trim()).expect("state response");
    assert_eq!(state["data"]["persisted"], false, "{state}");
    assert!(child.wait().expect("wait").success());

    let session_files = session_files(&home.session_dir());
    assert!(session_files.is_empty(), "{session_files:?}");
}

/// A model saved in config.toml is used verbatim even when it is not in the
/// provider's bundled list; silently falling back hides the user's choice.
#[test]
fn rpc_honors_configured_model_outside_the_bundled_catalog() {
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    home.write_config(
        "config.toml",
        "default_provider = \"openai\"\ndefault_model = \"gpt-5\"\n",
    )
    .expect("write config");

    let mut command = Command::new(env!("CARGO_BIN_EXE_codie"));
    home.apply(&mut command);
    for name in [
        "DEEPSEEK_API_KEY",
        "OPENROUTER_API_KEY",
        "GEMINI_API_KEY",
        "NEBIUS_API_KEY",
        "OPENAI_API_KEY",
    ] {
        command.env_remove(name);
    }
    let mut child = command
        .arg("--mode")
        .arg("rpc")
        .arg("--no-session")
        .arg("--cwd")
        .arg(work.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn codie rpc");

    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let mut line = String::new();
    stdout.read_line(&mut line).expect("read rpc_ready");
    line.clear();
    stdout.read_line(&mut line).expect("read session");

    let mut stdin = child.stdin.take().expect("stdin");
    writeln!(stdin, r#"{{"id":"state","command":"get_state"}}"#).expect("write state");
    writeln!(stdin, r#"{{"id":"stop","command":"shutdown"}}"#).expect("write shutdown");
    stdin.flush().expect("flush shutdown");

    line.clear();
    stdout.read_line(&mut line).expect("read state response");
    let state: Value = serde_json::from_str(line.trim()).expect("state response");
    assert_eq!(state["data"]["model"]["provider"], "openai");
    assert_eq!(state["data"]["model"]["model"], "gpt-5");
    assert!(child.wait().expect("wait").success());
}

fn task_script() -> Vec<String> {
    let arguments = json!({
        "description": "Audit provider retries",
        "prompt": "Read the retry paths and summarize them.",
        "agent": "explore",
    })
    .to_string();
    vec![
        sse(&[
            &tool_call_frame("call_task", "task", &arguments),
            &finish_frame("tool_calls"),
            usage_frame(),
        ]),
        sse(&[
            &text_frame("child summary"),
            &finish_frame("stop"),
            usage_frame(),
        ]),
        sse(&[
            &text_frame("parent done"),
            &finish_frame("stop"),
            usage_frame(),
        ]),
    ]
}

/// An explicit `--subagents off` wins over `[subagents] enabled = true`, so the
/// desktop's Settings toggle can disable delegation on the next start.
#[tokio::test]
#[spec("PROTO-013")]
async fn spec_proto_013_off_flag_disables_configured_delegation() {
    let server = MockServer::start().await;
    let home = TempHome::new().expect("temp home");
    std::fs::write(
        home.config_dir().join("config.toml"),
        "[subagents]\nenabled = true\n",
    )
    .expect("write config");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start_with_args(&server, &home, work.path(), &["--subagents", "off"]);
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "status", "command": "get_subagents"}));
    let status = rpc.response("status");
    assert_eq!(status["success"], true, "{status:?}");
    assert_eq!(status["data"]["active"], false);
    assert_eq!(status["data"]["enabled"], false);
    assert_eq!(status["data"]["mode"], "off");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

fn text_completion(text: &str) -> String {
    sse(&[&text_frame(text), &finish_frame("stop"), usage_frame()])
}

/// The model request, not just the runtime toolbox, must declare `task`.
#[tokio::test]
#[spec("PROTO-013")]
async fn spec_proto_013_rpc_declares_task_in_the_model_request() {
    let server = MockServer::start().await;
    let requests = mount_capture(&server, vec![text_completion("hello")], Some(1)).await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start_with_args(&server, &home, work.path(), &["--subagents", "auto"]);
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "run", "command": "prompt", "message": "hello"}));
    assert!(rpc.response("run")["success"].as_bool().unwrap());
    let (settled, records) = rpc.settle();
    assert_eq!(settled["aborted"], false, "{records:?}");

    let body = requests
        .lock()
        .expect("requests")
        .first()
        .cloned()
        .expect("request");
    let names = request_tool_names(&body);
    assert!(names.iter().any(|name| name == "task"), "{names:?}");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());

    let files = session_files(&home.session_dir());
    let persisted = files
        .iter()
        .find_map(|path| persisted_system_tools(path).map(|tools| (path.clone(), tools)))
        .expect("persisted system message");
    assert!(
        persisted.1.iter().any(|name| name == "task"),
        "{:?}",
        persisted.0
    );
}

/// A resumed session may have been written before delegation was enabled. The
/// live request must repair the stale system prompt even though the session file
/// is append-only.
#[tokio::test]
#[spec("PROTO-013")]
async fn spec_proto_013_resume_repairs_a_stale_system_prompt() {
    let server = MockServer::start().await;
    let requests = mount_capture(
        &server,
        vec![text_completion("seed"), text_completion("hello")],
        Some(2),
    )
    .await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");

    let mut rpc = Rpc::start_with_args(&server, &home, work.path(), &["--subagents", "off"]);
    assert_eq!(rpc.next()["type"], "rpc_ready");
    let session = rpc.next();
    let id = session["id"].as_str().expect("session id").to_owned();
    rpc.send(json!({"id": "seed", "command": "prompt", "message": "seed"}));
    assert!(rpc.response("seed")["success"].as_bool().unwrap());
    assert_eq!(rpc.settle().0["aborted"], false);
    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());

    let first = requests
        .lock()
        .expect("requests")
        .first()
        .cloned()
        .expect("first request");
    let first_names = request_tool_names(&first);
    assert!(
        !first_names.iter().any(|name| name == "task"),
        "{first_names:?}"
    );

    let mut rpc = Rpc::start_with_args(
        &server,
        &home,
        work.path(),
        &["--subagents", "auto", "--resume", id.as_str()],
    );
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");
    rpc.send(json!({"id": "run", "command": "prompt", "message": "hello"}));
    assert!(rpc.response("run")["success"].as_bool().unwrap());
    assert_eq!(rpc.settle().0["aborted"], false);

    let second = requests
        .lock()
        .expect("requests")
        .get(1)
        .cloned()
        .expect("second request");
    let second_names = request_tool_names(&second);
    assert!(
        second_names.iter().any(|name| name == "task"),
        "{second_names:?}"
    );

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

/// The desktop needs delegation to work over RPC: the `task` tool must be
/// declared, live progress forwarded, the child session linked, and the run
/// list and controls available.
#[tokio::test]
#[spec("AGENT-024")]
#[spec("AGENT-021")]
#[spec("PROTO-013")]
async fn spec_proto_013_subagents_run_over_rpc() {
    let server = MockServer::start().await;
    mount_sequence(&server, task_script(), Some(3)).await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start_with_args(&server, &home, work.path(), &["--subagents", "auto"]);

    let ready = rpc.next();
    assert_eq!(ready["type"], "rpc_ready");
    assert!(
        ready["features"]
            .as_array()
            .expect("features")
            .iter()
            .any(|feature| feature == "subagents"),
        "{ready:?}"
    );
    let session = rpc.next();
    let parent_id = session["id"]
        .as_str()
        .expect("parent session id")
        .to_owned();

    rpc.send(json!({"id": "mode", "command": "set_permission_mode", "mode": "ask"}));
    assert!(rpc.response("mode")["success"].as_bool().unwrap());

    rpc.send(json!({"id": "run", "command": "prompt", "message": "audit the retries"}));
    let started = rpc.response("run");
    assert!(started["success"].as_bool().unwrap(), "{started:?}");
    assert_eq!(started["data"]["subagents"], "auto");

    // `task` is a mutating capability, so the root run asks before delegating.
    let permission = loop {
        let record = rpc.next();
        if record["type"] == "permission_request" {
            break record;
        }
    };
    assert_eq!(permission["tool"], "task");
    assert_eq!(permission["depth"], 0);
    assert!(permission.get("agent").is_none() || permission["agent"].is_null());
    rpc.send(json!({
        "id": "answer",
        "command": "permission_response",
        "request_id": permission["id"],
        "decision": "allow_once",
    }));
    assert!(rpc.response("answer")["success"].as_bool().unwrap());

    let (settled, records) = rpc.settle();
    assert_eq!(settled["aborted"], false, "{records:?}");

    let progress = records
        .iter()
        .find(|record| record["type"] == "tool_execution_update" && record["tool_name"] == "task")
        .expect("live subagent progress");
    assert_eq!(
        progress["partial"]["details"]["subagent"]["agent"],
        "explore"
    );
    assert!(
        progress["partial"]["details"]["subagent"]["turns"]
            .as_u64()
            .is_some()
    );

    let result = records
        .iter()
        .find(|record| record["type"] == "tool_execution_end" && record["tool_name"] == "task")
        .expect("task result");
    let details = &result["result"]["details"];
    assert_eq!(details["agent"], "explore");
    assert_eq!(details["status"], "completed");
    assert_eq!(details["persisted"], true);
    let child_id = details["session_id"]
        .as_str()
        .expect("child session id")
        .to_owned();
    assert!(records.iter().any(|record| {
        record["type"] == "message_end"
            && record["message"]["role"] == "tool_result"
            && record["message"]["tool_name"] == "task"
    }));

    rpc.send(json!({"id": "status", "command": "get_subagents"}));
    let status = rpc.response("status");
    assert_eq!(status["success"], true, "{status:?}");
    assert_eq!(status["data"]["active"], true);
    assert_eq!(status["data"]["mode"], "auto");
    assert_eq!(status["data"]["max_parallel"], 4);
    assert!(
        status["data"]["types"]
            .as_array()
            .expect("types")
            .iter()
            .any(|entry| entry["name"] == "explore"),
        "{status:?}"
    );
    let run = status["data"]["runs"]
        .as_array()
        .expect("runs")
        .first()
        .expect("one run")
        .clone();
    assert_eq!(run["agent"], "explore");
    assert_eq!(run["state"], "completed");
    assert_eq!(run["session_id"], child_id);

    rpc.send(json!({"id": "mode", "command": "set_subagents", "mode": "force"}));
    let mode = rpc.response("mode");
    assert_eq!(mode["success"], true, "{mode:?}");
    assert_eq!(mode["data"]["mode"], "force");

    rpc.send(json!({
        "id": "cancel",
        "command": "cancel_subagent",
        "call_id": "call_task",
    }));
    let cancel = rpc.response("cancel");
    assert_eq!(cancel["success"], false);
    assert_eq!(cancel["error"]["code"], "unknown_subagent");

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());

    // The child session header links back to the parent that delegated it.
    let mut linked = None;
    for path in session_files(&home.session_dir()) {
        let contents = std::fs::read_to_string(&path).expect("read session");
        let header: Value = serde_json::from_str(contents.lines().next().expect("session header"))
            .expect("parse header");
        if header["id"] == child_id.as_str() {
            linked = Some(header);
        }
    }
    let header = linked.expect("child session file");
    assert_eq!(header["parent_session"], parent_id);
}

fn child_permission_script() -> Vec<String> {
    let task = json!({
        "description": "Write the child file",
        "prompt": "Write child.txt.",
        "agent": "general",
    })
    .to_string();
    let child_write = json!({"path": "child.txt", "content": "child"}).to_string();
    let root_write = json!({"path": "root.txt", "content": "root"}).to_string();
    vec![
        sse(&[
            &tool_call_frame("call_task", "task", &task),
            &finish_frame("tool_calls"),
            usage_frame(),
        ]),
        sse(&[
            &tool_call_frame("call_child_write", "write", &child_write),
            &finish_frame("tool_calls"),
            usage_frame(),
        ]),
        sse(&[
            &text_frame("child done"),
            &finish_frame("stop"),
            usage_frame(),
        ]),
        sse(&[
            &tool_call_frame("call_root_write", "write", &root_write),
            &finish_frame("tool_calls"),
            usage_frame(),
        ]),
        sse(&[
            &text_frame("parent done"),
            &finish_frame("stop"),
            usage_frame(),
        ]),
    ]
}

/// A child permission request names the asking agent and depth, and
/// `allow_always` applies only to that agent type (`AGENT-034`).
#[tokio::test]
#[spec("AGENT-034")]
#[spec("PROTO-007")]
async fn spec_proto_013_child_permissions_are_attributed_and_scoped() {
    let server = MockServer::start().await;
    mount_sequence(&server, child_permission_script(), Some(5)).await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start_with_args(&server, &home, work.path(), &["--subagents", "auto"]);
    assert_eq!(rpc.next()["type"], "rpc_ready");
    assert_eq!(rpc.next()["type"], "session");

    rpc.send(json!({"id": "mode", "command": "set_permission_mode", "mode": "ask"}));
    assert!(rpc.response("mode")["success"].as_bool().unwrap());
    rpc.send(json!({"id": "run", "command": "prompt", "message": "write both files"}));
    assert!(rpc.response("run")["success"].as_bool().unwrap());

    let mut records = Vec::new();
    let mut permission = next_permission(&mut rpc, &mut records);
    assert_eq!(permission["tool"], "task");
    assert_eq!(permission["depth"], 0);
    assert!(permission.get("agent").is_none() || permission["agent"].is_null());
    answer(&mut rpc, &permission, "allow_once", &mut records);

    permission = next_permission(&mut rpc, &mut records);
    assert_eq!(permission["tool"], "write");
    assert_eq!(permission["arguments"]["path"], "child.txt");
    assert_eq!(permission["agent"], "general");
    assert_eq!(permission["depth"], 1);
    answer(&mut rpc, &permission, "allow_always", &mut records);

    // The child's "always" grant must not cover the root run.
    permission = next_permission(&mut rpc, &mut records);
    assert_eq!(permission["tool"], "write");
    assert_eq!(permission["arguments"]["path"], "root.txt");
    assert!(permission.get("agent").is_none() || permission["agent"].is_null());
    answer(&mut rpc, &permission, "deny", &mut records);

    let (settled, tail) = rpc.settle();
    records.extend(tail);
    assert_eq!(settled["aborted"], false, "{records:?}");
    assert_eq!(
        std::fs::read_to_string(work.path().join("child.txt")).expect("child file"),
        "child"
    );
    assert!(!work.path().join("root.txt").exists());

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

/// Branch, fork, and clone keep the desktop on one sidecar while letting the
/// user move between session branches. Usage follows the selected branch.
#[tokio::test]
#[spec("PROTO-015")]
async fn spec_proto_015_branch_fork_and_clone_over_rpc() {
    let server = MockServer::start().await;
    mount_completion(&server, "ok").await;
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("temp repo");
    let mut rpc = Rpc::start(&server, &home, work.path());

    assert_eq!(rpc.next()["type"], "rpc_ready");
    let session = rpc.next();
    let source_id = session["id"].as_str().expect("session id").to_owned();

    for (id, message) in [("one", "first"), ("two", "second")] {
        rpc.send(json!({"id": id, "command": "prompt", "message": message}));
        assert!(rpc.response(id)["success"].as_bool().unwrap());
        assert_eq!(rpc.settle().0["aborted"], false);
    }

    rpc.send(json!({"id": "entries", "command": "get_entries"}));
    let entries = rpc.response("entries");
    assert_eq!(entries["data"]["session"], source_id.as_str());
    let first_user = entries["data"]["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .find(|entry| entry["message"]["role"] == "user")
        .and_then(|entry| entry["id"].as_str())
        .expect("first user entry")
        .to_owned();
    assert!(!entries["data"]["tree"].as_array().expect("tree").is_empty());
    assert!(entries["data"]["leaf"].is_string());

    rpc.send(json!({"id": "stats", "command": "get_session_stats"}));
    let stats = rpc.response("stats");
    assert_eq!(stats["data"]["totals"]["total_tokens"], 30);
    assert_eq!(stats["data"]["totals"]["input"], 20);
    assert_eq!(stats["data"]["totals"]["output"], 10);

    // Switch to the first user message and continue there.
    rpc.send(json!({"id": "leaf", "command": "set_leaf", "entry_id": first_user.clone()}));
    let leaf = rpc.response("leaf");
    assert!(leaf["success"].as_bool().unwrap(), "{leaf:?}");
    assert_eq!(leaf["data"]["messages"], 2);
    rpc.send(json!({"id": "messages", "command": "get_messages"}));
    let messages = rpc.response("messages");
    let visible = messages["data"]["messages"].as_array().expect("messages");
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0]["role"], "user");

    rpc.send(json!({"id": "three", "command": "prompt", "message": "third"}));
    assert!(rpc.response("three")["success"].as_bool().unwrap());
    assert_eq!(rpc.settle().0["aborted"], false);

    // Branching at the first user message drops both original assistant turns,
    // so only the third turn is left on the selected branch.
    rpc.send(json!({"id": "branch-stats", "command": "get_session_stats"}));
    let branch_stats = rpc.response("branch-stats");
    assert_eq!(branch_stats["data"]["totals"]["total_tokens"], 15);
    assert_eq!(branch_stats["data"]["by_kind"]["chat"]["total_tokens"], 15);

    rpc.send(json!({"id": "branch-entries", "command": "get_entries"}));
    let branch_entries = rpc.response("branch-entries");
    assert!(
        branch_entries["data"]["tree"]
            .as_array()
            .expect("tree")
            .iter()
            .any(|row| row["on_branch"] == false)
    );

    let source_path = session_files(&home.session_dir())
        .into_iter()
        .find(|path| path.file_stem().and_then(|stem| stem.to_str()) == Some(source_id.as_str()))
        .expect("source session file");
    let source_lines = std::fs::read_to_string(&source_path)
        .expect("source session")
        .lines()
        .count();

    // Forking creates a new file containing only the selected branch.
    rpc.send(json!({"id": "fork", "command": "fork_session", "entry_id": first_user}));
    let fork = rpc.response("fork");
    assert!(fork["success"].as_bool().unwrap(), "{fork:?}");
    let forked_id = fork["data"]["session"]
        .as_str()
        .expect("forked id")
        .to_owned();
    assert_ne!(forked_id, source_id);
    assert_eq!(
        std::fs::read_to_string(&source_path)
            .expect("source session")
            .lines()
            .count(),
        source_lines
    );
    rpc.send(json!({"id": "fork-entries", "command": "get_entries"}));
    let forked_entries = rpc.response("fork-entries");
    assert_eq!(forked_entries["data"]["parent_session"], source_id.as_str());
    assert_eq!(forked_entries["data"]["session"], forked_id.as_str());

    // Cloning copies the current tree into another new file.
    rpc.send(json!({"id": "clone", "command": "clone_session"}));
    let clone = rpc.response("clone");
    assert!(clone["success"].as_bool().unwrap(), "{clone:?}");
    let cloned_id = clone["data"]["session"]
        .as_str()
        .expect("cloned id")
        .to_owned();
    assert_ne!(cloned_id, forked_id);
    rpc.send(json!({"id": "clone-entries", "command": "get_entries"}));
    let cloned_entries = rpc.response("clone-entries");
    assert_eq!(cloned_entries["data"]["parent_session"], forked_id.as_str());
    assert_eq!(
        cloned_entries["data"]["entries"]
            .as_array()
            .expect("entries")
            .len(),
        forked_entries["data"]["entries"]
            .as_array()
            .expect("entries")
            .len()
    );

    rpc.send(json!({"id": "stop", "command": "shutdown"}));
    assert!(rpc.response("stop")["success"].as_bool().unwrap());
    assert!(rpc.finish().status.success());
}

fn next_permission(rpc: &mut Rpc, records: &mut Vec<Value>) -> Value {
    loop {
        let record = rpc.next();
        let permission = record["type"] == "permission_request";
        records.push(record.clone());
        if permission {
            return record;
        }
    }
}

fn answer(rpc: &mut Rpc, permission: &Value, decision: &str, records: &mut Vec<Value>) {
    let request_id = permission["id"].as_str().expect("permission id").to_owned();
    let response_id = format!("answer-{request_id}");
    rpc.send(json!({
        "id": response_id,
        "command": "permission_response",
        "request_id": request_id,
        "decision": decision,
    }));
    loop {
        let record = rpc.next();
        let done = record["type"] == "response" && record["id"] == response_id.as_str();
        records.push(record.clone());
        if done {
            assert_eq!(record["success"], true, "{record:?}");
            return;
        }
    }
}
