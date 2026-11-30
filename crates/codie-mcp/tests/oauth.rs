//! Conformance tests for the MCP OAuth flow and token refresh.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use codie_mcp::auth::{AuthMode, AuthStore, StoredToken, authorize, origin_of, prepare_bearer};
use codie_mcp::{McpConfig, McpSet, StartOptions};
use codie_testkit::spec;
use serde_json::{Value, json};
use url::Url;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

fn server_config(server: &MockServer) -> codie_mcp::ServerConfig {
    let config = McpConfig::parse_toml(&format!(
        r#"
        [mcp.servers.remote]
        url = "{}/mcp"
        protocol = "legacy"
        oauth = true
        "#,
        server.uri()
    ))
    .expect("config parses");
    config.servers["remote"].clone()
}

async fn mount_oauth(server: &MockServer, required: &'static str) {
    Mock::given(method("GET"))
        .and(path("/.well-known/oauth-protected-resource"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "resource": format!("{}/mcp", server.uri()),
            "authorization_servers": [server.uri()],
            "scopes_supported": []
        })))
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path("/.well-known/oauth-authorization-server"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "issuer": server.uri(),
            "authorization_endpoint": format!("{}/authorize", server.uri()),
            "token_endpoint": format!("{}/token", server.uri()),
            "registration_endpoint": format!("{}/register", server.uri()),
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "client_id_metadata_document_supported": false
        })))
        .mount(server)
        .await;
    Mock::given(method("POST"))
        .and(path("/register"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({
            "client_id": "codie-test-client",
            "client_secret": "codie-test-secret"
        })))
        .mount(server)
        .await;

    let seen_refresh = Arc::new(Mutex::new(false));
    let refresh_flag = Arc::clone(&seen_refresh);
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(move |request: &Request| {
            let body = String::from_utf8_lossy(&request.body);
            let refresh = body.contains("grant_type=refresh_token");
            if refresh {
                *refresh_flag.lock().expect("refresh flag") = true;
            }
            ResponseTemplate::new(200).set_body_json(json!({
                "access_token": if refresh { "refreshed-token" } else { "oauth-token" },
                "token_type": "Bearer",
                "expires_in": 3600,
                "refresh_token": "refresh-token",
                "scope": "read"
            }))
        })
        .mount(server)
        .await;

    Mock::given(method("POST"))
        .and(path("/mcp"))
        .respond_with(move |request: &Request| {
            let authorized = request
                .headers
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value == format!("Bearer {required}"));
            if !authorized {
                return ResponseTemplate::new(401)
                    .insert_header("www-authenticate", "Bearer realm=\"mcp\"")
                    .set_body_string("unauthorized");
            }
            mcp_response(request)
        })
        .mount(server)
        .await;
}

fn mcp_response(request: &Request) -> ResponseTemplate {
    let Ok(body) = serde_json::from_slice::<Value>(&request.body) else {
        return ResponseTemplate::new(400);
    };
    let method = body["method"].as_str().unwrap_or_default();
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    match method {
        "initialize" => ResponseTemplate::new(200).set_body_json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-11-25",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "oauth-fixture", "version": "1.0.0"}
            }
        })),
        "notifications/initialized" => ResponseTemplate::new(202),
        "tools/list" => ResponseTemplate::new(200).set_body_json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": [{
                    "name": "echo",
                    "description": "Echo.",
                    "inputSchema": {"type": "object", "properties": {}}
                }]
            }
        })),
        "tools/call" => ResponseTemplate::new(200).set_body_json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {"content": [{"type": "text", "text": "oauth-ok"}], "isError": false}
        })),
        _ => ResponseTemplate::new(200).set_body_json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": -32601, "message": method}
        })),
    }
}

#[tokio::test]
#[spec("MCP-024")]
async fn spec_mcp_024_authorization_flow_stores_and_uses_a_token() {
    let server = MockServer::start().await;
    mount_oauth(&server, "oauth-token").await;
    let config = server_config(&server);
    let data = tempfile::tempdir().expect("data");
    let store = AuthStore::new(data.path());

    let token = authorize(
        &config,
        &store,
        AuthMode::Callback(Box::new(|authorization_url| {
            let url = Url::parse(authorization_url).expect("auth url");
            let mut redirect = None;
            let mut state = None;
            for (key, value) in url.query_pairs() {
                match key.as_ref() {
                    "redirect_uri" => redirect = Some(value.into_owned()),
                    "state" => state = Some(value.into_owned()),
                    _ => {}
                }
            }
            Ok(format!(
                "{}?code=test-code&state={}",
                redirect.expect("redirect_uri"),
                state.expect("state")
            ))
        })),
    )
    .await
    .expect("authorization succeeds");
    assert_eq!(token.access_token, "oauth-token");
    assert_eq!(
        store
            .load(
                "remote",
                &origin_of(&config.url.clone().expect("url")).expect("origin")
            )
            .expect("stored token")
            .access_token,
        "oauth-token"
    );

    let cwd = std::env::current_dir().expect("cwd");
    let reserved = BTreeSet::new();
    let set = McpSet::start(
        &McpConfig::parse_toml(&format!(
            r#"
            [mcp.servers.remote]
            url = "{}/mcp"
            protocol = "legacy"
            oauth = true
            "#,
            server.uri()
        ))
        .expect("config"),
        StartOptions {
            cwd: &cwd,
            reserved: &reserved,
            auth: Some(&store),
        },
    )
    .await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    set.shutdown().await;
}

#[tokio::test]
#[spec("MCP-024")]
async fn spec_mcp_024_expired_token_refreshes_and_rotates() {
    let server = MockServer::start().await;
    mount_oauth(&server, "refreshed-token").await;
    let config = server_config(&server);
    let data = tempfile::tempdir().expect("data");
    let store = AuthStore::new(data.path());
    let origin = origin_of(config.url.as_deref().expect("url")).expect("origin");
    store
        .save(&StoredToken {
            server: "remote".to_owned(),
            origin: origin.clone(),
            access_token: "expired-token".to_owned(),
            refresh_token: Some("refresh-token".to_owned()),
            expires_at: Some(1),
            token_endpoint: format!("{}/token", server.uri()),
            client_id: "codie-test-client".to_owned(),
            client_secret: Some("codie-test-secret".to_owned()),
            scopes: vec!["read".to_owned()],
            token_type: "Bearer".to_owned(),
        })
        .expect("save expired token");

    let bearer = prepare_bearer(&config, &store)
        .await
        .expect("refresh succeeds")
        .expect("bearer");
    assert_eq!(bearer, "refreshed-token");
    let stored = store.load("remote", &origin).expect("stored token");
    assert_eq!(stored.access_token, "refreshed-token");
    assert_eq!(stored.refresh_token.as_deref(), Some("refresh-token"));
    assert!(!stored.is_expired());

    let cwd = std::env::current_dir().expect("cwd");
    let reserved = BTreeSet::new();
    let set = McpSet::start(
        &McpConfig::parse_toml(&format!(
            r#"
            [mcp.servers.remote]
            url = "{}/mcp"
            protocol = "legacy"
            oauth = true
            "#,
            server.uri()
        ))
        .expect("config"),
        StartOptions {
            cwd: &cwd,
            reserved: &reserved,
            auth: Some(&store),
        },
    )
    .await;
    assert_eq!(set.len(), 1, "warnings: {:?}", set.warnings());
    set.shutdown().await;
}
