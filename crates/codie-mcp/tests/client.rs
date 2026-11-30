//! Conformance tests for stdio MCP connections and tool execution.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use codie_core::{Tool, ToolCall, ToolContext, ToolDecl, Toolbox};
use codie_mcp::{McpConfig, McpSet, McpState, StartOptions};
use codie_testkit::spec;
use serde_json::json;

struct EmptyToolbox;

impl Toolbox for EmptyToolbox {
    fn get(&self, _name: &str) -> Option<std::sync::Arc<dyn Tool>> {
        None
    }

    fn declarations(&self) -> Vec<ToolDecl> {
        Vec::new()
    }
}

fn python_available() -> bool {
    std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("echo_mcp.py")
}

fn config(servers: &str) -> McpConfig {
    let python = "python3";
    let fixture = fixture().display().to_string();
    McpConfig::parse_toml(&format!(
        r#"
        [mcp]
        connect_timeout_secs = 5
        catalog_timeout_secs = 5
        tool_timeout_secs = 5

        [mcp.servers.echo]
        command = "{python}"
        args = ["{fixture}"]
        protocol = "legacy"
        {servers}
        "#
    ))
    .expect("fixture config parses")
}

fn context(cancel: tokio_util::sync::CancellationToken) -> ToolContext {
    ToolContext {
        cwd: std::env::current_dir().expect("cwd"),
        cancel,
        session_id: None,
        delegation_depth: 0,
        agent: None,
    }
}

async fn start(config: &McpConfig) -> McpSet {
    let cwd = std::env::current_dir().expect("cwd");
    let reserved = BTreeSet::new();
    McpSet::start(
        config,
        StartOptions {
            cwd: &cwd,
            reserved: &reserved,
            auth: None,
        },
    )
    .await
}

#[tokio::test]
#[spec("MCP-002")]
async fn spec_mcp_002_stdio_server_lists_and_calls_tools() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let set = start(&config("")).await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    assert_eq!(set.statuses()[0].state, McpState::Connected);
    assert!(set.has_instructions());

    let tools = set.tools();
    let echo = tools
        .iter()
        .find(|tool| tool.name() == "mcp__echo__echo")
        .expect("echo tool");
    let result = echo
        .execute(
            &ToolCall {
                id: "call_1".to_owned(),
                name: "mcp__echo__echo".to_owned(),
                arguments: json!({"text": "hello"}),
            },
            &context(tokio_util::sync::CancellationToken::new()),
            None,
        )
        .await;
    assert!(!result.is_error, "{result:?}");
    assert_eq!(result.content[0].as_text(), Some("hello"));
    assert_eq!(result.details.expect("details")["mcp"]["tool"], "echo");
    assert!(result.duration_ms.is_some());
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-003")]
async fn spec_mcp_003_broken_server_is_isolated() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let config = config(
        r#"
        [mcp.servers.broken]
        command = "definitely-not-a-real-mcp-binary"
        protocol = "legacy"
        "#,
    );
    let set = start(&config).await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    assert!(
        set.warnings()
            .iter()
            .any(|warning| warning.contains("broken"))
    );
    let statuses = set.statuses();
    let broken = statuses
        .iter()
        .find(|status| status.name == "broken")
        .expect("broken status");
    assert_eq!(broken.state, McpState::Failed);
    assert!(
        set.tools()
            .iter()
            .any(|tool| tool.name() == "mcp__echo__echo")
    );
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-005")]
async fn spec_mcp_005_timeout_and_cancellation_stop_calls() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let config = config(
        r#"
        timeout_secs = 1
        "#,
    );
    let set = start(&config).await;
    let slow = set
        .tools()
        .into_iter()
        .find(|tool| tool.name() == "mcp__echo__slow")
        .expect("slow tool");

    let started = std::time::Instant::now();
    let timed_out = slow
        .execute(
            &ToolCall {
                id: "call_timeout".to_owned(),
                name: slow.name().to_owned(),
                arguments: json!({}),
            },
            &context(tokio_util::sync::CancellationToken::new()),
            None,
        )
        .await;
    assert!(timed_out.is_error);
    assert!(
        timed_out.content[0]
            .as_text()
            .is_some_and(|text| text.contains("timed out"))
    );
    assert!(started.elapsed() < Duration::from_secs(5));

    let cancel = tokio_util::sync::CancellationToken::new();
    let cancel_task = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel_task.cancel();
    });
    let cancelled = slow
        .execute(
            &ToolCall {
                id: "call_cancel".to_owned(),
                name: slow.name().to_owned(),
                arguments: json!({}),
            },
            &context(cancel),
            None,
        )
        .await;
    assert!(cancelled.is_error);
    assert_eq!(cancelled.content[0].as_text(), Some("Tool call aborted"));
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-011")]
async fn spec_mcp_011_shutdown_leaves_no_orphan_child() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let directory = tempfile::tempdir().expect("tempdir");
    let pid_file = directory.path().join("pid");
    let pid_path = pid_file.display().to_string();
    let config = config(&format!(
        "env = {{ CODIE_MCP_FIXTURE_PID_FILE = \"{pid_path}\" }}"
    ));
    let set = start(&config).await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    let pid = std::fs::read_to_string(&pid_file).expect("fixture wrote its pid");
    let pid = pid.trim().parse::<u32>().expect("numeric pid");
    set.shutdown().await;

    let mut gone = false;
    for _ in 0..50 {
        let status = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status();
        if status.is_err() || !status.expect("kill status").success() {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(gone, "child process {pid} survived shutdown");
}

#[tokio::test]
#[spec("MCP-020")]
async fn spec_mcp_020_filters_apply_at_registration() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let included = config(r#"include_tools = ["echo", "image"]"#);
    let set = start(&included).await;
    let names = set
        .tools()
        .iter()
        .map(|tool| tool.name().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(names, ["mcp__echo__echo", "mcp__echo__image"]);
    set.shutdown().await;

    let excluded = config(
        r#"include_tools = ["echo", "image"]
        exclude_tools = ["echo"]"#,
    );
    let set = start(&excluded).await;
    let names = set
        .tools()
        .iter()
        .map(|tool| tool.name().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(names, ["mcp__echo__image"]);
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-025")]
async fn spec_mcp_025_runtime_enable_disable_reloads_tools() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let set = start(&config("")).await;
    assert!(set.tool("mcp__echo__echo").is_some());
    set.set_enabled("echo", false).await.expect("disable");
    assert_eq!(set.len(), 0);
    assert!(set.tool("mcp__echo__echo").is_none());
    let statuses = set.statuses();
    assert_eq!(
        statuses
            .iter()
            .find(|status| status.name == "echo")
            .expect("status")
            .state,
        McpState::Disabled
    );
    set.set_enabled("echo", true).await.expect("enable");
    assert_eq!(set.len(), 1);
    assert!(set.tool("mcp__echo__echo").is_some());
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-026")]
async fn spec_mcp_026_stdio_restarts_on_the_next_call() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let config = config(r#"env = { CODIE_MCP_EXIT_AFTER_CALL = "1" }"#);
    let set = start(&config).await;
    let echo = set
        .tools()
        .into_iter()
        .find(|tool| tool.name() == "mcp__echo__echo")
        .expect("echo tool");
    let context = context(tokio_util::sync::CancellationToken::new());
    for attempt in 0..2 {
        let result = echo
            .execute(
                &ToolCall {
                    id: format!("call_{attempt}"),
                    name: "mcp__echo__echo".to_owned(),
                    arguments: json!({"text": "hello"}),
                },
                &context,
                None,
            )
            .await;
        assert!(!result.is_error, "attempt {attempt}: {result:?}");
        assert_eq!(result.content[0].as_text(), Some("hello"));
    }
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-025")]
async fn spec_mcp_025_list_changed_refreshes_tools_without_restart() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let set = std::sync::Arc::new(start(&config("")).await);
    set.start_watcher();
    assert!(set.tool("mcp__echo__extra").is_none());
    let unlock = set.tool("mcp__echo__unlock").expect("unlock tool");
    let result = unlock
        .execute(
            &ToolCall {
                id: "call_unlock".to_owned(),
                name: "mcp__echo__unlock".to_owned(),
                arguments: json!({}),
            },
            &context(tokio_util::sync::CancellationToken::new()),
            None,
        )
        .await;
    assert!(!result.is_error, "{result:?}");
    let mut appeared = false;
    for _ in 0..40 {
        if set.tool("mcp__echo__extra").is_some() {
            appeared = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(appeared, "tools/list_changed did not refresh the catalog");
    let overlay = codie_mcp::McpToolbox::new(
        std::sync::Arc::new(EmptyToolbox),
        std::sync::Arc::clone(&set),
        None,
    );
    assert!(overlay.get("mcp__echo__extra").is_some());
    assert!(
        overlay
            .declarations()
            .iter()
            .any(|declaration| declaration.name == "mcp__echo__extra")
    );
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-023")]
async fn spec_mcp_023_read_only_hint_is_opt_in() {
    if !python_available() {
        eprintln!("skipping: python3 is not available");
        return;
    }
    let mut trusted = config("");
    trusted.trust_read_only = true;
    let set = start(&trusted).await;
    assert!(
        set.read_only_tools()
            .contains(&"mcp__echo__echo".to_owned())
    );
    set.shutdown().await;

    let default = config("");
    assert!(!default.trust_read_only);
    let set = start(&default).await;
    assert!(set.read_only_tools().is_empty());
    set.shutdown().await;
}

#[test]
#[spec("MCP-009")]
fn spec_mcp_009_untrusted_project_mcp_config_is_ignored() {
    let home = tempfile::tempdir().expect("home");
    let project = tempfile::tempdir().expect("project");
    std::fs::create_dir_all(project.path().join(".codie")).expect("project dir");
    std::fs::write(
        project.path().join(".codie").join("config.toml"),
        r#"
        [mcp.servers.project-only]
        command = "npx"
        "#,
    )
    .expect("project config");

    let untrusted = McpConfig::load(home.path(), None);
    assert!(untrusted.servers.is_empty());

    let trusted = McpConfig::load(home.path(), Some(project.path()));
    assert!(trusted.servers.contains_key("project-only"));
}
