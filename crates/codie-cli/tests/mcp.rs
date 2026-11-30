//! End-to-end tests for MCP tools through the CLI and permission policy.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use assert_cmd::Command;
use codie_testkit::TempHome;
use codie_testkit::spec;
use codie_tools::Policy;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("codie-mcp")
        .join("tests")
        .join("fixtures")
        .join("echo_mcp.py")
}

fn python_available() -> bool {
    std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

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

fn tool_call(id: &str, name: &str, arguments: &str) -> String {
    format!(
        r#"{{"id":"resp","choices":[{{"index":0,"delta":{{"tool_calls":[{{"index":0,"id":"{id}","type":"function","function":{{"name":"{name}","arguments":{arguments}}}}}]}}}}]}}"#,
        arguments = serde_json::to_string(arguments).expect("arguments encode")
    )
}

fn finish(reason: &str) -> String {
    format!(r#"{{"id":"resp","choices":[{{"index":0,"delta":{{}},"finish_reason":"{reason}"}}]}}"#)
}

fn final_text(text: &str) -> String {
    format!(
        r#"{{"id":"resp","choices":[{{"index":0,"delta":{{"role":"assistant","content":{}}}}}]}}"#,
        serde_json::to_string(text).expect("text encodes")
    )
}

async fn mount(scripts: Vec<String>) -> MockServer {
    let server = MockServer::start().await;
    let queue = Arc::new(Mutex::new(VecDeque::from(scripts)));
    let responder = Arc::clone(&queue);
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(move |_request: &wiremock::Request| {
            let mut queue = responder.lock().expect("script queue");
            let body = queue.pop_front().expect("a scripted response per request");
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body)
        })
        .mount(&server)
        .await;
    server
}

fn write_mcp_config(home: &TempHome, extra: &str) {
    let fixture = fixture().display().to_string();
    home.write_config(
        "config.toml",
        format!(
            r#"
[mcp.servers.echo]
command = "python3"
args = ["{fixture}"]
protocol = "legacy"
{extra}
"#
        ),
    )
    .expect("write MCP config");
}

fn run(
    home: &TempHome,
    server: &MockServer,
    work: &Path,
    extra: &[&str],
    prompt: &str,
) -> std::process::Output {
    let mut command = Command::cargo_bin("codie").expect("codie binary");
    for (key, value) in home.envs() {
        command.env(key, value);
    }
    command
        .env("DEEPSEEK_API_KEY", "test-key")
        .env_remove("OPENROUTER_API_KEY")
        .arg("-p")
        .arg("--mode")
        .arg("json")
        .arg("--provider")
        .arg("deepseek")
        .arg("--base-url")
        .arg(server.uri())
        .arg("--cwd")
        .arg(work)
        .arg("--max-turns")
        .arg("5");
    for argument in extra {
        command.arg(argument);
    }
    command.arg(prompt).output().expect("run codie")
}

fn stdout(output: &std::process::Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[test]
#[spec("MCP-007")]
fn spec_mcp_007_mcp_tools_require_an_allowlist() {
    let denied = Policy::headless(Vec::<String>::new());
    assert!(denied.denial("mcp__echo__echo").is_some());
    let allowed = Policy::headless(["mcp__echo__echo"]);
    assert!(allowed.denial("mcp__echo__echo").is_none());
}

#[tokio::test]
#[spec("MCP-007")]
async fn spec_mcp_007_headless_denies_unless_allowed() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("work");
    write_mcp_config(&home, "");

    let scripts = || {
        vec![
            sse(&[
                &tool_call("call_echo", "mcp__echo__echo", r#"{"text":"hello"}"#),
                &finish("tool_calls"),
            ]),
            sse(&[&final_text("done"), &finish("stop")]),
        ]
    };

    let denied_server = mount(scripts()).await;
    let denied = run(
        &home,
        &denied_server,
        work.path(),
        &[],
        "Use the echo tool.",
    );
    assert!(
        denied.status.success(),
        "codie failed: {}\n{}",
        denied.status,
        String::from_utf8_lossy(&denied.stderr)
    );
    assert!(
        stdout(&denied).contains("not allowed by policy"),
        "the headless run must deny the MCP tool: {}",
        stdout(&denied)
    );

    let allowed_server = mount(scripts()).await;
    let allowed = run(
        &home,
        &allowed_server,
        work.path(),
        &["--allow", "mcp__echo__echo"],
        "Use the echo tool.",
    );
    assert!(
        allowed.status.success(),
        "codie failed: {}\n{}",
        allowed.status,
        String::from_utf8_lossy(&allowed.stderr)
    );
    assert!(
        stdout(&allowed).contains("hello"),
        "the allowed MCP tool must run: {}",
        stdout(&allowed)
    );
}

#[tokio::test]
#[spec("MCP-010")]
async fn spec_mcp_010_no_mcp_starts_no_children() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let home = TempHome::new().expect("temp home");
    let work = tempfile::tempdir().expect("work");
    let pid_file = work.path().join("mcp.pid");
    write_mcp_config(
        &home,
        &format!(
            "env = {{ CODIE_MCP_FIXTURE_PID_FILE = \"{}\" }}",
            pid_file.display()
        ),
    );

    let server = mount(vec![sse(&[&final_text("done"), &finish("stop")])]).await;
    let output = run(&home, &server, work.path(), &["--no-mcp"], "Say done.");
    assert!(
        output.status.success(),
        "codie failed: {}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        !pid_file.exists(),
        "--no-mcp must not start the configured MCP server"
    );
}
