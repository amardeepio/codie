//! Model Context Protocol client support for codie.
//!
//! The crate owns configuration, stdio and Streamable HTTP connections, tool
//! adaptation, live catalog refreshes, and status snapshots. A failed server is
//! isolated: it becomes a warning and never prevents codie from starting.

#![forbid(unsafe_code)]
#![deny(missing_docs)]

pub mod auth;
mod client;
pub mod config;
mod status;
mod tool;

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use codie_core::{Tool, ToolDecl, Toolbox};
use rmcp::model::Tool as RemoteTool;
use tokio::sync::Notify;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

pub use config::{
    ConfigError, DEFAULT_CONNECT_TIMEOUT_SECS, DEFAULT_MAX_SERVERS, DEFAULT_MAX_TOOLS_PER_SERVER,
    DEFAULT_RESULT_MAX_BYTES, DEFAULT_TOOL_TIMEOUT_SECS, McpConfig, ProtocolMode, ServerConfig,
    expand_env, sanitized_environment, valid_server_name,
};
pub use status::{McpServerStatus, McpState, render_status};
pub use tool::{MAX_WIRE_NAME, McpTool, map_result, wire_name};

use client::{ConnectedServer, Connection, McpError};

/// Warn when a server exposes more tools than this, even under the hard cap.
const TOOL_WARNING_THRESHOLD: usize = 50;

/// Options for starting an [`McpSet`].
#[derive(Debug, Clone, Copy)]
pub struct StartOptions<'a> {
    /// Workspace used to resolve relative server working directories.
    pub cwd: &'a Path,
    /// Wire names already claimed by built-ins or extensions. MCP tools never
    /// shadow them.
    pub reserved: &'a BTreeSet<String>,
    /// Persistent OAuth token store. `None` disables automatic token use.
    pub auth: Option<&'a crate::auth::AuthStore>,
}

#[derive(Clone)]
struct ServerRuntime {
    config: ServerConfig,
    connection: Arc<Connection>,
}

/// All MCP servers for one codie process.
pub struct McpSet {
    config: McpConfig,
    reserved: BTreeSet<String>,
    cwd: std::path::PathBuf,
    auth: Option<crate::auth::AuthStore>,
    runtimes: RwLock<Vec<ServerRuntime>>,
    tools: RwLock<Vec<Arc<dyn Tool>>>,
    statuses: RwLock<Vec<McpServerStatus>>,
    read_only: RwLock<BTreeSet<String>>,
    warnings: RwLock<Vec<String>>,
    instructions: RwLock<Vec<(String, String)>>,
    notify: Arc<Notify>,
    watching: AtomicBool,
    shutdown: CancellationToken,
}

impl Default for McpSet {
    fn default() -> Self {
        Self {
            config: McpConfig::default(),
            reserved: BTreeSet::new(),
            cwd: std::path::PathBuf::new(),
            auth: None,
            runtimes: RwLock::new(Vec::new()),
            tools: RwLock::new(Vec::new()),
            statuses: RwLock::new(Vec::new()),
            read_only: RwLock::new(BTreeSet::new()),
            warnings: RwLock::new(Vec::new()),
            instructions: RwLock::new(Vec::new()),
            notify: Arc::new(Notify::new()),
            watching: AtomicBool::new(false),
            shutdown: CancellationToken::new(),
        }
    }
}

impl std::fmt::Debug for McpSet {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("McpSet")
            .field(
                "servers",
                &self.runtimes.read().map_or(0, |runtimes| runtimes.len()),
            )
            .field("tools", &self.tools.read().map_or(0, |tools| tools.len()))
            .finish()
    }
}

impl McpSet {
    /// Starts every enabled server concurrently, applies caps and filters, and
    /// adapts remote tools into Codie tools.
    ///
    /// Connections that fail, need authentication, or are invalid become
    /// warnings. The returned set is always usable.
    pub async fn start(config: &McpConfig, options: StartOptions<'_>) -> Self {
        if !config.enabled {
            return Self::default();
        }

        let mut statuses = BTreeMap::new();
        let mut skipped = BTreeSet::new();
        let mut warnings = Vec::new();
        let mut scheduled = 0_usize;

        for (name, server) in &config.servers {
            if server.disabled {
                statuses.insert(
                    name.clone(),
                    McpServerStatus {
                        name: name.clone(),
                        transport: server.transport().to_owned(),
                        state: McpState::Disabled,
                        tools: Vec::new(),
                        error: None,
                        instructions: None,
                    },
                );
                continue;
            }
            if scheduled >= config.max_servers {
                skipped.insert(name.clone());
                warnings.push(format!(
                    "MCP server `{name}` skipped: max_servers ({}) reached",
                    config.max_servers
                ));
                continue;
            }
            scheduled += 1;
        }

        let mut joins = JoinSet::new();
        let auth_store = options.auth.cloned();
        let notify = Arc::new(Notify::new());
        for (name, server) in &config.servers {
            if server.disabled || skipped.contains(name) {
                continue;
            }
            let server = server.clone();
            let config = config.clone();
            let cwd = options.cwd.to_path_buf();
            let auth = auth_store.clone();
            let notify = Arc::clone(&notify);
            joins.spawn(async move {
                let result = client::connect(&server, &config, &cwd, auth.as_ref(), notify).await;
                (server.name, result)
            });
        }

        let mut connected = BTreeMap::new();
        while let Some(joined) = joins.join_next().await {
            match joined {
                Ok((name, Ok(server))) => {
                    connected.insert(name, server);
                }
                Ok((name, Err(error))) => {
                    let (state, message) = match error {
                        McpError::NeedsAuthentication(message) => {
                            (McpState::NeedsAuthentication, message)
                        }
                        other => (McpState::Failed, other.to_string()),
                    };
                    warnings.push(format!("MCP server `{name}` {message}"));
                    statuses.insert(
                        name.clone(),
                        McpServerStatus {
                            name: name.clone(),
                            transport: config.servers.get(&name).map_or_else(
                                || "unknown".to_owned(),
                                |server| server.transport().to_owned(),
                            ),
                            state,
                            tools: Vec::new(),
                            error: Some(message),
                            instructions: None,
                        },
                    );
                }
                Err(error) => warnings.push(format!("MCP connection task failed: {error}")),
            }
        }

        for (name, server) in &config.servers {
            if skipped.contains(name) {
                statuses.insert(
                    name.clone(),
                    McpServerStatus {
                        name: name.clone(),
                        transport: server.transport().to_owned(),
                        state: McpState::Failed,
                        tools: Vec::new(),
                        error: Some(format!(
                            "skipped: max_servers ({}) reached",
                            config.max_servers
                        )),
                        instructions: None,
                    },
                );
            }
        }

        let mut claimed = options.reserved.clone();
        let mut runtimes = Vec::new();
        let mut tools = Vec::new();
        let mut read_only = BTreeSet::new();
        let mut instructions = Vec::new();
        for (name, connected) in connected {
            let Some(server_config) = config.servers.get(&name).cloned() else {
                continue;
            };
            let ConnectedServer {
                connection,
                tools: remote_tools,
                instructions: server_instructions,
            } = connected;
            let built = build_server_tools(
                &name,
                &server_config,
                &connection,
                &remote_tools,
                config,
                &mut claimed,
            );
            warnings.extend(built.warnings);
            tools.extend(built.tools);
            read_only.extend(built.read_only);
            if let Some(text) = &server_instructions {
                instructions.push((name.clone(), text.clone()));
            }
            statuses.insert(
                name.clone(),
                McpServerStatus {
                    name: name.clone(),
                    transport: server_config.transport().to_owned(),
                    state: McpState::Connected,
                    tools: built.wire_names,
                    error: None,
                    instructions: server_instructions,
                },
            );
            runtimes.push(ServerRuntime {
                config: server_config,
                connection,
            });
        }

        Self {
            config: config.clone(),
            reserved: options.reserved.clone(),
            cwd: options.cwd.to_path_buf(),
            auth: options.auth.cloned(),
            runtimes: RwLock::new(runtimes),
            tools: RwLock::new(tools),
            statuses: RwLock::new(statuses.into_values().collect()),
            read_only: RwLock::new(read_only),
            warnings: RwLock::new(warnings),
            instructions: RwLock::new(instructions),
            notify,
            watching: AtomicBool::new(false),
            shutdown: CancellationToken::new(),
        }
    }

    /// Starts a background task that refreshes the catalog when a server sends
    /// `notifications/tools/list_changed`.
    ///
    /// Calling this more than once is harmless; only the first call starts a
    /// watcher.
    pub fn start_watcher(self: &Arc<Self>) {
        if self.watching.swap(true, Ordering::SeqCst) {
            return;
        }
        let set = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = set.shutdown.cancelled() => break,
                    _ = set.notify.notified() => {
                        // Coalesce bursts of notifications.
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        if set.shutdown.is_cancelled() {
                            break;
                        }
                        let warnings = set.refresh().await;
                        if !warnings.is_empty() {
                            tracing::debug!(
                                target: "codie_mcp",
                                "refreshed MCP tools with {} warning(s)",
                                warnings.len()
                            );
                        }
                    }
                }
            }
        });
    }

    /// Re-lists every connected server's tools and rebuilds the registry.
    ///
    /// Returns non-fatal warnings produced during the refresh.
    pub async fn refresh(&self) -> Vec<String> {
        let runtimes = self
            .runtimes
            .read()
            .map(|runtimes| runtimes.clone())
            .unwrap_or_default();
        let mut results = Vec::new();
        for runtime in &runtimes {
            let listed = tokio::time::timeout(
                self.config.catalog_timeout,
                client::list_tools(&runtime.connection, self.config.max_tools_per_server),
            )
            .await;
            results.push((runtime, listed));
        }

        let mut claimed = self.reserved.clone();
        let mut tools = Vec::new();
        let mut read_only = BTreeSet::new();
        let mut instructions = Vec::new();
        let mut warnings = Vec::new();
        let mut statuses = self
            .statuses
            .read()
            .map(|statuses| statuses.clone())
            .unwrap_or_default();

        for (runtime, listed) in results {
            let name = runtime.config.name.clone();
            match listed {
                Ok(Ok(remote_tools)) => {
                    let built = build_server_tools(
                        &name,
                        &runtime.config,
                        &runtime.connection,
                        &remote_tools,
                        &self.config,
                        &mut claimed,
                    );
                    warnings.extend(built.warnings);
                    tools.extend(built.tools);
                    read_only.extend(built.read_only);
                    let instructions_text = runtime
                        .connection
                        .peer_info()
                        .await
                        .and_then(|info| info.instructions.clone());
                    if let Some(instructions_text) = &instructions_text {
                        instructions.push((name.clone(), instructions_text.clone()));
                    }
                    set_status(
                        &mut statuses,
                        McpServerStatus {
                            name,
                            transport: runtime.config.transport().to_owned(),
                            state: McpState::Connected,
                            tools: built.wire_names,
                            error: None,
                            instructions: instructions_text,
                        },
                    );
                }
                Ok(Err(error)) => {
                    let message = error.to_string();
                    warnings.push(format!("MCP server `{name}` refresh failed: {message}"));
                    set_status(
                        &mut statuses,
                        McpServerStatus {
                            name,
                            transport: runtime.config.transport().to_owned(),
                            state: McpState::Failed,
                            tools: Vec::new(),
                            error: Some(message),
                            instructions: None,
                        },
                    );
                }
                Err(_) => {
                    let message = format!(
                        "tool catalog timed out after {}s",
                        self.config.catalog_timeout.as_secs()
                    );
                    warnings.push(format!("MCP server `{name}` refresh failed: {message}"));
                    set_status(
                        &mut statuses,
                        McpServerStatus {
                            name,
                            transport: runtime.config.transport().to_owned(),
                            state: McpState::Failed,
                            tools: Vec::new(),
                            error: Some(message),
                            instructions: None,
                        },
                    );
                }
            }
        }

        if let Ok(mut guard) = self.tools.write() {
            *guard = tools;
        }
        if let Ok(mut guard) = self.statuses.write() {
            *guard = statuses;
        }
        if let Ok(mut guard) = self.read_only.write() {
            *guard = read_only;
        }
        if let Ok(mut guard) = self.instructions.write() {
            *guard = instructions;
        }
        if let Ok(mut guard) = self.warnings.write() {
            *guard = warnings.clone();
        }
        warnings
    }

    /// Returns true when no server is connected.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Returns the number of connected servers.
    #[must_use]
    pub fn len(&self) -> usize {
        self.runtimes.read().map_or(0, |runtimes| runtimes.len())
    }

    /// Enables or disables a server for this process without editing config.
    ///
    /// The change is runtime-only; persisted changes use `codie mcp enable` or
    /// `codie mcp disable`.
    ///
    /// # Errors
    ///
    /// Returns a message when the server is unknown or cannot connect.
    pub async fn set_enabled(&self, name: &str, enabled: bool) -> Result<(), String> {
        if !self.config.servers.contains_key(name) {
            return Err(format!("MCP server `{name}` is not configured"));
        }
        if enabled {
            let already = self
                .runtimes
                .read()
                .map(|runtimes| runtimes.iter().any(|runtime| runtime.config.name == name))
                .unwrap_or(false);
            if !already {
                let server = self.config.servers[name].clone();
                let connected = client::connect(
                    &server,
                    &self.config,
                    &self.cwd,
                    self.auth.as_ref(),
                    Arc::clone(&self.notify),
                )
                .await
                .map_err(|error| error.to_string())?;
                if let Ok(mut runtimes) = self.runtimes.write() {
                    runtimes.push(ServerRuntime {
                        config: server,
                        connection: connected.connection,
                    });
                }
            }
        } else {
            let removed = self
                .runtimes
                .write()
                .map(|mut runtimes| {
                    let position = runtimes
                        .iter()
                        .position(|runtime| runtime.config.name == name);
                    position.map(|position| runtimes.remove(position))
                })
                .ok()
                .flatten();
            if let Some(runtime) = removed {
                runtime.connection.shutdown().await;
            }
        }
        if let Ok(mut statuses) = self.statuses.write() {
            if let Some(status) = statuses.iter_mut().find(|status| status.name == name) {
                if enabled {
                    status.state = McpState::Connected;
                    status.error = None;
                } else {
                    status.state = McpState::Disabled;
                    status.tools.clear();
                    status.error = None;
                }
            }
        }
        self.refresh().await;
        Ok(())
    }

    /// Returns model-visible MCP tools.
    #[must_use]
    pub fn tools(&self) -> Vec<Arc<dyn Tool>> {
        self.tools
            .read()
            .map(|tools| tools.clone())
            .unwrap_or_default()
    }

    /// Returns one tool by wire name.
    #[must_use]
    pub fn tool(&self, name: &str) -> Option<Arc<dyn Tool>> {
        self.tools
            .read()
            .ok()
            .and_then(|tools| tools.iter().find(|tool| tool.name() == name).cloned())
    }

    /// Returns status for every configured server that reached startup.
    #[must_use]
    pub fn statuses(&self) -> Vec<McpServerStatus> {
        self.statuses
            .read()
            .map(|statuses| statuses.clone())
            .unwrap_or_default()
    }

    /// Returns non-fatal warnings from startup or the last refresh.
    #[must_use]
    pub fn warnings(&self) -> Vec<String> {
        self.warnings
            .read()
            .map(|warnings| warnings.clone())
            .unwrap_or_default()
    }

    /// Returns server-provided instructions in deterministic server order.
    #[must_use]
    pub fn instructions(&self) -> Vec<(String, String)> {
        self.instructions
            .read()
            .map(|instructions| instructions.clone())
            .unwrap_or_default()
    }

    /// Returns wire names that the server marked read-only when
    /// `trust_read_only` is enabled.
    #[must_use]
    pub fn read_only_tools(&self) -> Vec<String> {
        self.read_only
            .read()
            .map(|read_only| read_only.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Returns true when any connected server supplied instructions.
    #[must_use]
    pub fn has_instructions(&self) -> bool {
        self.instructions
            .read()
            .is_ok_and(|instructions| !instructions.is_empty())
    }

    /// Closes every connection and terminates stdio children.
    pub async fn shutdown(&self) {
        self.shutdown.cancel();
        let runtimes = self
            .runtimes
            .read()
            .map(|runtimes| runtimes.clone())
            .unwrap_or_default();
        for runtime in runtimes {
            runtime.connection.shutdown().await;
        }
    }
}

struct BuiltTools {
    tools: Vec<Arc<dyn Tool>>,
    wire_names: Vec<String>,
    read_only: BTreeSet<String>,
    warnings: Vec<String>,
}

fn build_server_tools(
    name: &str,
    server_config: &ServerConfig,
    connection: &Arc<Connection>,
    remote_tools: &[RemoteTool],
    config: &McpConfig,
    claimed: &mut BTreeSet<String>,
) -> BuiltTools {
    let timeout = Duration::from_secs(
        server_config
            .timeout_secs
            .unwrap_or(config.tool_timeout.as_secs()),
    );
    let eligible = remote_tools
        .iter()
        .filter(|remote| server_config.tool_allowed(&remote.name))
        .count();
    let mut warnings = Vec::new();
    if eligible > TOOL_WARNING_THRESHOLD {
        warnings.push(format!(
            "MCP server `{name}` exposes {eligible} tools; consider include_tools or exclude_tools"
        ));
    }

    let mut tools = Vec::new();
    let mut wire_names = Vec::new();
    let mut read_only = BTreeSet::new();
    for remote in remote_tools {
        if !server_config.tool_allowed(&remote.name) {
            continue;
        }
        if wire_names.len() >= config.max_tools_per_server {
            warnings.push(format!(
                "MCP server `{name}` exposes more than {} tools; the rest were skipped",
                config.max_tools_per_server
            ));
            break;
        }
        let wire = wire_name(name, &remote.name);
        if !claimed.insert(wire.clone()) {
            warnings.push(format!(
                "MCP tool `{wire}` from server `{name}` was skipped: the name is already in use"
            ));
            continue;
        }
        wire_names.push(wire.clone());
        let read_only_hint = config.trust_read_only
            && remote
                .annotations
                .as_ref()
                .and_then(|annotations| annotations.read_only_hint)
                .unwrap_or(false);
        if read_only_hint {
            read_only.insert(wire.clone());
        }
        tools.push(Arc::new(McpTool::new(
            Arc::clone(connection),
            remote,
            wire,
            timeout,
            config.result_max_bytes,
            read_only_hint,
        )) as Arc<dyn Tool>);
    }

    BuiltTools {
        tools,
        wire_names,
        read_only,
        warnings,
    }
}

fn set_status(statuses: &mut Vec<McpServerStatus>, status: McpServerStatus) {
    if let Some(existing) = statuses.iter_mut().find(|item| item.name == status.name) {
        *existing = status;
    } else {
        statuses.push(status);
    }
}

/// Overlays live MCP tools on another toolbox.
///
/// The overlay reads the current catalog on every call, so tools discovered
/// after a `tools/list_changed` refresh are immediately usable.
pub struct McpToolbox {
    inner: Arc<dyn Toolbox>,
    set: Arc<McpSet>,
    filter: Option<BTreeSet<String>>,
}

impl McpToolbox {
    /// Wraps `inner` and adds the MCP tools currently in `set`.
    ///
    /// When `filter` is present, only those wire names are exposed.
    #[must_use]
    pub fn new(
        inner: Arc<dyn Toolbox>,
        set: Arc<McpSet>,
        filter: Option<BTreeSet<String>>,
    ) -> Self {
        Self { inner, set, filter }
    }
}

impl std::fmt::Debug for McpToolbox {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("McpToolbox")
            .field("tools", &self.set.tools().len())
            .finish_non_exhaustive()
    }
}

impl Toolbox for McpToolbox {
    fn get(&self, name: &str) -> Option<Arc<dyn Tool>> {
        if self
            .filter
            .as_ref()
            .is_some_and(|filter| !filter.contains(name))
            && name.starts_with("mcp__")
        {
            return None;
        }
        self.set.tool(name).or_else(|| self.inner.get(name))
    }

    fn declarations(&self) -> Vec<ToolDecl> {
        let mut declarations = self.inner.declarations();
        for tool in self.set.tools() {
            if self
                .filter
                .as_ref()
                .is_some_and(|filter| !filter.contains(tool.name()))
            {
                continue;
            }
            if declarations.iter().any(|decl| decl.name == tool.name()) {
                continue;
            }
            declarations.push(ToolDecl {
                name: tool.name().to_owned(),
                description: tool.description().to_owned(),
                parameters: tool.schema(),
            });
        }
        declarations
    }

    fn denial(&self, name: &str) -> Option<String> {
        self.inner.denial(name)
    }
}

#[cfg(test)]
mod tests {
    use codie_testkit::spec;

    use super::*;

    #[test]
    #[spec("MCP-010")]
    fn spec_mcp_010_disabled_configuration_starts_nothing() {
        let runtime = tokio::runtime::Runtime::new().expect("runtime");
        let mut config = McpConfig {
            enabled: false,
            ..McpConfig::default()
        };
        config.servers.insert(
            "x".to_owned(),
            ServerConfig {
                name: "x".to_owned(),
                command: Some("definitely-not-a-real-binary".to_owned()),
                args: Vec::new(),
                env: BTreeMap::new(),
                cwd: None,
                url: None,
                headers: BTreeMap::new(),
                oauth: None,
                client_id: None,
                client_secret: None,
                client_metadata_url: None,
                scopes: Vec::new(),
                disabled: false,
                timeout_secs: None,
                connect_timeout_secs: None,
                protocol: ProtocolMode::Auto,
                include_tools: Vec::new(),
                exclude_tools: Vec::new(),
            },
        );
        let cwd = std::env::current_dir().expect("cwd");
        let reserved = BTreeSet::new();
        let set = runtime.block_on(McpSet::start(
            &config,
            StartOptions {
                cwd: &cwd,
                reserved: &reserved,
                auth: None,
            },
        ));
        assert!(set.is_empty());
        assert!(set.tools().is_empty());
        assert!(set.warnings().is_empty());
    }
}
