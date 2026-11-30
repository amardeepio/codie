//! Conformance tests for Streamable HTTP MCP connections.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use codie_core::{ToolCall, ToolContext};
use codie_mcp::{McpConfig, McpSet, McpState, StartOptions};
use codie_testkit::spec;
use serde_json::{Value, json};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

fn mcp_response(request: &Request) -> ResponseTemplate {
    let Ok(body) = serde_json::from_slice::<Value>(&request.body) else {
        return ResponseTemplate::new(400);
    };
    let method = body["method"].as_str().unwrap_or_default();
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    match method {
        "initialize" => {
            let version = body["params"]["protocolVersion"]
                .as_str()
                .unwrap_or("2025-11-25");
            ResponseTemplate::new(200).set_body_json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "http-fixture", "version": "1.0.0"}
                }
            }))
        }
        "notifications/initialized" => ResponseTemplate::new(202),
        "tools/list" => ResponseTemplate::new(200).set_body_json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": [{
                    "name": "echo",
                    "description": "Echo text over HTTP.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {"text": {"type": "string"}},
                        "required": ["text"]
                    }
                }]
            }
        })),
        "tools/call" => {
            let text = body["params"]["arguments"]["text"]
                .as_str()
                .unwrap_or_default();
            ResponseTemplate::new(200).set_body_json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{"type": "text", "text": format!("http:{text}")}],
                    "isError": false
                }
            }))
        }
        "ping" => ResponseTemplate::new(200).set_body_json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        })),
        other => ResponseTemplate::new(200).set_body_json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": -32601, "message": format!("method not found: {other}")}
        })),
    }
}

async fn mount_http(server: &MockServer) {
    Mock::given(method("POST"))
        .and(path("/mcp"))
        .respond_with(mcp_response)
        .mount(server)
        .await;
}

fn config(url: &str, headers: &str) -> McpConfig {
    McpConfig::parse_toml(&format!(
        r#"
        [mcp]
        connect_timeout_secs = 5
        catalog_timeout_secs = 5

        [mcp.servers.remote]
        url = "{url}/mcp"
        protocol = "legacy"
        {headers}
        "#
    ))
    .expect("http config parses")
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
#[spec("MCP-012")]
async fn spec_mcp_012_http_server_lists_and_calls_tools() {
    let server = MockServer::start().await;
    mount_http(&server).await;
    let set = start(&config(&server.uri(), "")).await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    assert_eq!(set.statuses()[0].state, McpState::Connected);

    let echo = set
        .tools()
        .into_iter()
        .find(|tool| tool.name() == "mcp__remote__echo")
        .expect("echo tool");
    let result = echo
        .execute(
            &ToolCall {
                id: "call_http".to_owned(),
                name: "mcp__remote__echo".to_owned(),
                arguments: json!({"text": "hello"}),
            },
            &ToolContext {
                cwd: std::env::current_dir().expect("cwd"),
                cancel: tokio_util::sync::CancellationToken::new(),
                session_id: None,
                delegation_depth: 0,
                agent: None,
            },
            None,
        )
        .await;
    assert!(!result.is_error, "{result:?}");
    assert_eq!(result.content[0].as_text(), Some("http:hello"));
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-013")]
async fn spec_mcp_013_headers_expand_and_stay_secret() {
    let server = MockServer::start().await;
    let home = std::env::var("HOME").expect("HOME is set");
    let observed = Arc::new(AtomicBool::new(false));
    let seen = Arc::clone(&observed);
    Mock::given(method("POST"))
        .and(path("/mcp"))
        .and(wiremock::matchers::header("x-codie-test", home.as_str()))
        .respond_with(move |request: &Request| {
            seen.store(true, Ordering::SeqCst);
            mcp_response(request)
        })
        .mount(&server)
        .await;

    let expanded = config(
        &server.uri(),
        r#"headers = { "x-codie-test" = "${HOME}", "x-secret" = "super-secret-token" }"#,
    );
    let set = start(&expanded).await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    assert!(
        observed.load(Ordering::SeqCst),
        "the expanded header was sent"
    );
    let status = format!("{:?}", set.statuses());
    let warnings = format!("{:?}", set.warnings());
    assert!(!status.contains("super-secret-token"));
    assert!(!warnings.contains("super-secret-token"));
    set.shutdown().await;

    let missing = config(
        &server.uri(),
        r#"headers = { "x-codie-test" = "${CODIE_MCP_HTTP_TEST_MISSING}" }"#,
    );
    let set = start(&missing).await;
    assert!(set.is_empty());
    assert!(
        set.warnings()
            .iter()
            .any(|warning| warning.contains("CODIE_MCP_HTTP_TEST_MISSING"))
    );
    assert!(set.statuses().iter().all(|status| {
        status
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("CODIE_MCP_HTTP_TEST_MISSING")
    }));
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-026")]
async fn spec_mcp_026_remote_connect_retries_with_backoff() {
    let server = MockServer::start().await;
    let attempts = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&attempts);
    Mock::given(method("POST"))
        .and(path("/mcp"))
        .respond_with(move |request: &Request| {
            let attempt = counter.fetch_add(1, Ordering::SeqCst);
            if attempt < 2 {
                ResponseTemplate::new(500).set_body_string("temporarily unavailable")
            } else {
                mcp_response(request)
            }
        })
        .mount(&server)
        .await;

    let set = start(&config(&server.uri(), "")).await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    assert!(attempts.load(Ordering::SeqCst) >= 3);
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-014")]
async fn spec_mcp_014_unauthorized_server_reports_actionable_status() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/mcp"))
        .respond_with(
            ResponseTemplate::new(401)
                .insert_header("www-authenticate", "Bearer realm=\"mcp\"")
                .set_body_string("unauthorized"),
        )
        .mount(&server)
        .await;

    let set = start(&config(&server.uri(), "")).await;
    assert!(set.is_empty());
    let statuses = set.statuses();
    let status = statuses.first().expect("status");
    assert_eq!(status.state, McpState::NeedsAuthentication);
    assert_eq!(
        status.error.as_deref(),
        Some("needs authentication; run `codie mcp auth remote`")
    );
    assert!(
        set.warnings()
            .iter()
            .any(|warning| warning.contains("needs authentication"))
    );
    set.shutdown().await;
}
