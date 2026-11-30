//! Per-server MCP connection, handshake, catalog, and shutdown.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use rmcp::ErrorData as McpErrorData;
use rmcp::handler::client::ClientHandler;
use rmcp::model::ServerPeerInfo;
use rmcp::model::{
    CallToolRequestParams, CallToolResult, ClientCapabilities, ClientConfig, Cursor,
    Implementation, PaginatedRequestParams, ProtocolVersion, Tool,
};
use rmcp::service::{MaybeSendFuture, NotificationContext, Peer, RoleClient, RunningService};
use rmcp::transport::TokioChildProcess;
use rmcp::transport::streamable_http_client::{
    StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
};
use rmcp::{ClientLifecycleMode, ClientServiceExt};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_util::sync::CancellationToken;

use crate::auth::{AuthStore, prepare_bearer};
use crate::config::{McpConfig, ProtocolMode, ServerConfig, expand_env, sanitized_environment};

/// A failure while connecting or calling a server.
#[derive(Debug, thiserror::Error)]
pub(crate) enum McpError {
    /// The server requires authentication.
    #[error("{0}")]
    NeedsAuthentication(String),
    /// Configuration could not be resolved.
    #[error("{0}")]
    Config(String),
    /// The connection or request failed.
    #[error("{0}")]
    Transport(String),
    /// The server returned a protocol error.
    #[error("{0}")]
    Protocol(String),
    /// A call exceeded its timeout.
    #[error("{0}")]
    Timeout(String),
}

struct ConnectionState {
    peer: Peer<RoleClient>,
    service: Option<RunningService<RoleClient, CodieClient>>,
}

struct ReconnectSpec {
    server: ServerConfig,
    config: McpConfig,
    workspace: std::path::PathBuf,
    auth: Option<AuthStore>,
    notify: Arc<tokio::sync::Notify>,
}

/// One live MCP server connection.
pub(crate) struct Connection {
    pub(crate) name: String,
    state: tokio::sync::RwLock<ConnectionState>,
    reconnect: Option<Arc<ReconnectSpec>>,
    reconnect_lock: tokio::sync::Mutex<()>,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let closed = self
            .state
            .try_read()
            .map_or(true, |state| state.peer.is_transport_closed());
        formatter
            .debug_struct("Connection")
            .field("name", &self.name)
            .field("closed", &closed)
            .finish()
    }
}

/// A connected server plus the catalog fetched during startup.
pub(crate) struct ConnectedServer {
    pub(crate) connection: Arc<Connection>,
    pub(crate) tools: Vec<Tool>,
    pub(crate) instructions: Option<String>,
}

/// Connects to one server and fetches its tools.
pub(crate) async fn connect(
    server: &ServerConfig,
    config: &McpConfig,
    workspace: &Path,
    auth_store: Option<&AuthStore>,
    notify: Arc<tokio::sync::Notify>,
) -> Result<ConnectedServer, McpError> {
    let (running, instructions) =
        open_service(server, config, workspace, auth_store, Arc::clone(&notify)).await?;
    let connection = Arc::new(Connection {
        name: server.name.clone(),
        state: tokio::sync::RwLock::new(ConnectionState {
            peer: running.peer().clone(),
            service: Some(running),
        }),
        reconnect: Some(Arc::new(ReconnectSpec {
            server: server.clone(),
            config: config.clone(),
            workspace: workspace.to_path_buf(),
            auth: auth_store.cloned(),
            notify,
        })),
        reconnect_lock: tokio::sync::Mutex::new(()),
    });

    let tools = match tokio::time::timeout(
        config.catalog_timeout,
        list_tools(&connection, config.max_tools_per_server),
    )
    .await
    {
        Ok(Ok(tools)) => tools,
        Ok(Err(error)) => {
            connection.shutdown().await;
            return Err(error);
        }
        Err(_) => {
            connection.shutdown().await;
            return Err(McpError::Timeout(format!(
                "tool catalog timed out after {}s",
                config.catalog_timeout.as_secs()
            )));
        }
    };

    Ok(ConnectedServer {
        connection,
        tools,
        instructions,
    })
}

fn lifecycle(mode: ProtocolMode) -> ClientLifecycleMode {
    match mode {
        // The SDK probes the modern lifecycle first and falls back to the
        // legacy handshake, which is what "auto" means here.
        ProtocolMode::Auto => ClientLifecycleMode::Auto {
            preferred_versions: vec![ProtocolVersion::LATEST],
            legacy_version: Some(ProtocolVersion::LATEST_WITH_INITIALIZE),
        },
        ProtocolMode::Legacy => ClientLifecycleMode::Initialize,
        ProtocolMode::V2026 => ClientLifecycleMode::Discover {
            preferred_versions: vec![ProtocolVersion::V_2026_07_28],
        },
    }
}

#[derive(Clone)]
struct CodieClient {
    info: ClientConfig,
    notify: Arc<tokio::sync::Notify>,
}

impl CodieClient {
    fn new(notify: Arc<tokio::sync::Notify>) -> Self {
        Self {
            info: ClientConfig::new(
                ClientCapabilities::default(),
                Implementation::new("codie", codie_core::VERSION),
            ),
            notify,
        }
    }
}

impl ClientHandler for CodieClient {
    fn get_info(&self) -> ClientConfig {
        self.info.clone()
    }

    fn on_tool_list_changed(
        &self,
        _context: NotificationContext<RoleClient>,
    ) -> impl std::future::Future<Output = ()> + MaybeSendFuture + '_ {
        self.notify.notify_one();
        std::future::ready(())
    }

    fn on_custom_request(
        &self,
        request: rmcp::model::CustomRequest,
        _context: rmcp::service::RequestContext<RoleClient>,
    ) -> impl std::future::Future<Output = Result<rmcp::model::CustomResult, McpErrorData>>
    + MaybeSendFuture
    + '_ {
        let method = request.method;
        std::future::ready(Err(McpErrorData::new(
            rmcp::model::ErrorCode::METHOD_NOT_FOUND,
            method,
            None,
        )))
    }
}

fn stdio_transport(
    server: &ServerConfig,
    workspace: &Path,
    env: &HashMap<String, String>,
) -> Result<TokioChildProcess, McpError> {
    let command = server
        .command
        .as_deref()
        .ok_or_else(|| McpError::Config("stdio server has no command".to_owned()))?;
    let cwd = server
        .cwd
        .as_ref()
        .map_or_else(|| workspace.to_path_buf(), |cwd| workspace.join(cwd));

    let inherited = sanitized_environment();
    let mut child = tokio::process::Command::new(command);
    child
        .args(&server.args)
        .current_dir(&cwd)
        .env_clear()
        .kill_on_drop(true);
    for (key, value) in inherited {
        child.env(key, value);
    }
    for (key, value) in env {
        child.env(key, value);
    }
    #[cfg(unix)]
    child.process_group(0);

    let (transport, stderr) = TokioChildProcess::builder(child)
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| McpError::Transport(format!("failed to start `{command}`: {error}")))?;
    if let Some(stderr) = stderr {
        let name = server.name.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "codie_mcp", "[mcp:{name}] {line}");
            }
        });
    }
    Ok(transport)
}

async fn resolve_auth_header(
    server: &ServerConfig,
    auth_store: Option<&AuthStore>,
) -> Result<Option<String>, McpError> {
    if !server.oauth_enabled() {
        return Ok(None);
    }
    let Some(store) = auth_store else {
        return Ok(None);
    };
    match prepare_bearer(server, store).await {
        Ok(token) => Ok(token),
        Err(crate::auth::AuthError::NeedsAuthorization { .. }) if server.oauth != Some(true) => {
            Ok(None)
        }
        Err(error) => Err(McpError::NeedsAuthentication(format!(
            "needs authentication; run `codie mcp auth {}` ({error})",
            server.name
        ))),
    }
}

fn http_config(
    url: &str,
    headers: &HashMap<String, String>,
    auth_header: Option<&str>,
) -> Result<StreamableHttpClientTransportConfig, McpError> {
    let mut custom_headers = HashMap::new();
    for (key, value) in headers {
        let name = http::HeaderName::from_bytes(key.as_bytes())
            .map_err(|error| McpError::Config(format!("invalid header name `{key}`: {error}")))?;
        let value = http::HeaderValue::from_str(value)
            .map_err(|_| McpError::Config(format!("invalid header value for `{key}`")))?;
        custom_headers.insert(name, value);
    }
    let mut config =
        StreamableHttpClientTransportConfig::with_uri(url).custom_headers(custom_headers);
    if let Some(token) = auth_header {
        config = config.auth_header(token);
    }
    Ok(config)
}

pub(crate) async fn list_tools(
    connection: &Connection,
    max_tools: usize,
) -> Result<Vec<Tool>, McpError> {
    let peer = connection.peer().await;
    let mut tools = Vec::new();
    let mut cursor: Option<Cursor> = None;
    for _ in 0..64 {
        let params = cursor
            .take()
            .map(|cursor| PaginatedRequestParams::default().with_cursor(Some(cursor)));
        let result = peer.list_tools(params).await.map_err(|error| {
            let message = error.to_string();
            if is_auth_error(&message) {
                McpError::NeedsAuthentication(format!(
                    "needs authentication; run `codie mcp auth {}`",
                    connection.name
                ))
            } else {
                McpError::Protocol(format!("cannot list tools: {message}"))
            }
        })?;
        tools.extend(result.tools);
        if tools.len() >= max_tools {
            tools.truncate(max_tools);
            break;
        }
        match result.next_cursor {
            Some(next) if !next.is_empty() => cursor = Some(next),
            _ => break,
        }
    }
    Ok(tools)
}

async fn open_service(
    server: &ServerConfig,
    config: &McpConfig,
    workspace: &Path,
    auth_store: Option<&AuthStore>,
    notify: Arc<tokio::sync::Notify>,
) -> Result<(RunningService<RoleClient, CodieClient>, Option<String>), McpError> {
    let env = resolve_map(&server.env, "environment")?;
    let headers = resolve_map(&server.headers, "header")?;
    let connect_timeout = Duration::from_secs(
        server
            .connect_timeout_secs
            .unwrap_or(config.connect_timeout.as_secs()),
    );
    let auth_header = resolve_auth_header(server, auth_store).await?;

    let running = if server.is_stdio() {
        let transport = stdio_transport(server, workspace, &env)?;
        let lifecycle = lifecycle(server.protocol);
        tokio::time::timeout(
            connect_timeout,
            CodieClient::new(Arc::clone(&notify)).serve_with_lifecycle(transport, lifecycle),
        )
        .await
        .map_err(|_| {
            McpError::Timeout(format!(
                "connection timed out after {}s",
                connect_timeout.as_secs()
            ))
        })?
        .map_err(|error| classify_initialize(error, &server.name))?
    } else {
        let url = server
            .url
            .as_deref()
            .ok_or_else(|| McpError::Config("remote server has no url".to_owned()))?;
        let lifecycle = lifecycle(server.protocol);
        let mut attempt = 0_usize;
        loop {
            let transport_config = http_config(url, &headers, auth_header.as_deref())?;
            let transport = StreamableHttpClientTransport::from_config(transport_config);
            let result = tokio::time::timeout(
                connect_timeout,
                CodieClient::new(Arc::clone(&notify))
                    .serve_with_lifecycle(transport, lifecycle.clone()),
            )
            .await
            .map_err(|_| {
                McpError::Timeout(format!(
                    "connection timed out after {}s",
                    connect_timeout.as_secs()
                ))
            })?
            .map_err(|error| classify_initialize(error, &server.name));
            match result {
                Ok(running) => break running,
                Err(McpError::Transport(message)) if attempt < 2 => {
                    attempt += 1;
                    tracing::debug!(
                        target: "codie_mcp",
                        "[mcp:{}] connection attempt {attempt} failed: {message}",
                        server.name
                    );
                    tokio::time::sleep(Duration::from_millis(200 * attempt as u64)).await;
                }
                Err(error) => return Err(error),
            }
        }
    };

    let instructions = running
        .peer()
        .peer_info()
        .and_then(|info| info.instructions.clone())
        .filter(|instructions| !instructions.trim().is_empty());
    Ok((running, instructions))
}

fn resolve_map(
    values: &std::collections::BTreeMap<String, String>,
    kind: &str,
) -> Result<HashMap<String, String>, McpError> {
    let mut resolved = HashMap::new();
    for (key, value) in values {
        let value = expand_env(value).map_err(|variable| {
            McpError::Config(format!(
                "missing environment variable `${variable}` for {kind} `{key}`"
            ))
        })?;
        resolved.insert(key.clone(), value);
    }
    Ok(resolved)
}

fn classify_initialize(error: rmcp::service::ClientInitializeError, server: &str) -> McpError {
    if error.is_authorization_required() {
        McpError::NeedsAuthentication(format!(
            "needs authentication; run `codie mcp auth {server}`"
        ))
    } else {
        let message = error.to_string();
        if is_auth_error(&message) {
            McpError::NeedsAuthentication(format!(
                "needs authentication; run `codie mcp auth {server}`"
            ))
        } else {
            McpError::Transport(message)
        }
    }
}

fn is_auth_error(message: &str) -> bool {
    message.contains("401")
        || message.contains("403")
        || message
            .to_ascii_lowercase()
            .contains("authorization required")
        || message.to_ascii_lowercase().contains("insufficient scope")
}

impl Connection {
    /// Returns the server's handshake information.
    pub(crate) async fn peer_info(&self) -> Option<Arc<ServerPeerInfo>> {
        self.state.read().await.peer.peer_info()
    }

    async fn peer(&self) -> Peer<RoleClient> {
        self.state.read().await.peer.clone()
    }

    async fn reconnect(&self) -> Result<(), McpError> {
        let Some(spec) = &self.reconnect else {
            return Err(McpError::Transport("connection is closed".to_owned()));
        };
        let _guard = self.reconnect_lock.lock().await;
        let (running, _) = open_service(
            &spec.server,
            &spec.config,
            &spec.workspace,
            spec.auth.as_ref(),
            Arc::clone(&spec.notify),
        )
        .await?;
        let mut state = self.state.write().await;
        if let Some(mut old) = state.service.take() {
            let _ = old.close_with_timeout(Duration::from_secs(2)).await;
        }
        state.peer = running.peer().clone();
        state.service = Some(running);
        spec.notify.notify_one();
        Ok(())
    }

    /// Calls one remote tool, honouring the call timeout and cancellation.
    pub(crate) async fn call_tool(
        &self,
        remote: &str,
        arguments: serde_json::Value,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<CallToolResult, McpError> {
        let arguments = match arguments {
            serde_json::Value::Object(arguments) => arguments,
            serde_json::Value::Null => serde_json::Map::new(),
            _ => {
                return Err(McpError::Config(
                    "MCP tool arguments must be a JSON object".to_owned(),
                ));
            }
        };
        let params = CallToolRequestParams::new(remote.to_owned()).with_arguments(arguments);
        if cancel.is_cancelled() {
            return Err(McpError::Transport("Tool call aborted".to_owned()));
        }
        let mut peer = self.peer().await;
        if peer.is_transport_closed() {
            self.reconnect().await?;
            peer = self.peer().await;
        }
        let mut retried = false;
        loop {
            match self
                .call_with_peer(&peer, params.clone(), timeout, cancel)
                .await
            {
                Ok(result) => return Ok(result),
                Err(error) if !retried && !cancel.is_cancelled() && peer.is_transport_closed() => {
                    self.reconnect().await?;
                    peer = self.peer().await;
                    retried = true;
                    let _ = error;
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn call_with_peer(
        &self,
        peer: &Peer<RoleClient>,
        params: CallToolRequestParams,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<CallToolResult, McpError> {
        tokio::select! {
            _ = cancel.cancelled() => {
                Err(McpError::Transport("Tool call aborted".to_owned()))
            }
            result = tokio::time::timeout(timeout, peer.call_tool(params)) => {
                match result {
                    Err(_) => Err(McpError::Timeout(format!(
                        "MCP tool timed out after {}s",
                        timeout.as_secs()
                    ))),
                    Ok(Err(error)) => {
                        let message = error.to_string();
                        if is_auth_error(&message) {
                            Err(McpError::NeedsAuthentication(format!(
                                "needs authentication; run `codie mcp auth {}`",
                                self.name
                            )))
                        } else {
                            Err(McpError::Protocol(format!(
                                "MCP tool failed: {message}"
                            )))
                        }
                    }
                    Ok(Ok(result)) => Ok(result),
                }
            }
        }
    }

    /// Closes the connection and terminates a stdio child.
    pub(crate) async fn shutdown(&self) {
        let mut state = self.state.write().await;
        if let Some(mut running) = state.service.take() {
            let _ = running.close_with_timeout(Duration::from_secs(2)).await;
        }
    }
}
