//! MCP configuration: user and trusted-project files, validation, and
//! `${VAR}` expansion.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use serde::Deserialize;
use url::Url;

/// Default timeout for connecting to one MCP server.
pub const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 10;
/// Default timeout for listing a server's tool catalog.
pub const DEFAULT_CATALOG_TIMEOUT_SECS: u64 = 20;
/// Default timeout for one MCP tool call.
pub const DEFAULT_TOOL_TIMEOUT_SECS: u64 = 120;
/// Default maximum size of one MCP tool result.
pub const DEFAULT_RESULT_MAX_BYTES: usize = 262_144;
/// Default maximum number of tools loaded from one server.
pub const DEFAULT_MAX_TOOLS_PER_SERVER: usize = 100;
/// Default maximum number of configured servers.
pub const DEFAULT_MAX_SERVERS: usize = 20;

const MAX_ARGS: usize = 128;
const MAX_ENV: usize = 128;
const MAX_HEADERS: usize = 64;
const MAX_VALUE_BYTES: usize = 8 * 1024;

/// Which MCP lifecycle a server uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProtocolMode {
    /// Probe the modern lifecycle and fall back to the legacy handshake.
    #[default]
    Auto,
    /// Always use the legacy `initialize` handshake.
    Legacy,
    /// Use the `2026-07-28` discovery lifecycle.
    V2026,
}

impl ProtocolMode {
    /// Returns the configuration spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Legacy => "legacy",
            Self::V2026 => "2026-07-28",
        }
    }
}

impl fmt::Display for ProtocolMode {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// An unknown protocol mode.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("protocol must be one of `auto`, `legacy`, or `2026-07-28`")]
pub struct ProtocolModeError;

impl FromStr for ProtocolMode {
    type Err = ProtocolModeError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "auto" => Ok(Self::Auto),
            "legacy" => Ok(Self::Legacy),
            "2026-07-28" => Ok(Self::V2026),
            _ => Err(ProtocolModeError),
        }
    }
}

/// Configuration error for a whole MCP table.
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    /// The TOML document could not be parsed.
    #[error("invalid MCP configuration: {0}")]
    Toml(#[from] toml::de::Error),
    /// The `mcp` key is not a table.
    #[error("`mcp` must be a table")]
    NotATable,
}

/// One configured MCP server, after validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerConfig {
    /// Server name as written in configuration.
    pub name: String,
    /// Executable for a stdio server.
    pub command: Option<String>,
    /// Arguments passed to a stdio server.
    pub args: Vec<String>,
    /// Extra environment variables, possibly containing `${VAR}` references.
    pub env: BTreeMap<String, String>,
    /// Working directory for a stdio server, relative to the workspace.
    pub cwd: Option<PathBuf>,
    /// Streamable HTTP endpoint for a remote server.
    pub url: Option<String>,
    /// HTTP headers, possibly containing `${VAR}` references.
    pub headers: BTreeMap<String, String>,
    /// Whether OAuth is used for a remote server. Defaults to true unless an
    /// `Authorization` header is configured.
    pub oauth: Option<bool>,
    /// Pre-registered OAuth client id.
    pub client_id: Option<String>,
    /// Pre-registered OAuth client secret.
    pub client_secret: Option<String>,
    /// Client ID Metadata Document URL (SEP-991).
    pub client_metadata_url: Option<String>,
    /// Requested OAuth scopes. Empty lets the server choose.
    pub scopes: Vec<String>,
    /// Whether the user disabled this server.
    pub disabled: bool,
    /// Per-call timeout override.
    pub timeout_secs: Option<u64>,
    /// Per-server connect timeout override.
    pub connect_timeout_secs: Option<u64>,
    /// Lifecycle mode override.
    pub protocol: ProtocolMode,
    /// Tool allowlist. Empty means every tool is eligible.
    pub include_tools: Vec<String>,
    /// Tool denylist. Exclude wins over include.
    pub exclude_tools: Vec<String>,
}

impl ServerConfig {
    /// Returns true when this server is a stdio server.
    #[must_use]
    pub const fn is_stdio(&self) -> bool {
        self.command.is_some()
    }

    /// Returns true when this server uses Streamable HTTP.
    #[must_use]
    pub const fn is_remote(&self) -> bool {
        self.url.is_some()
    }

    /// Returns the transport label used by status output.
    #[must_use]
    pub const fn transport(&self) -> &'static str {
        if self.is_stdio() { "stdio" } else { "http" }
    }

    /// Returns true when a remote tool passes the include/exclude filters.
    #[must_use]
    pub fn tool_allowed(&self, tool: &str) -> bool {
        if self.exclude_tools.iter().any(|name| name == tool) {
            return false;
        }
        self.include_tools.is_empty() || self.include_tools.iter().any(|name| name == tool)
    }

    /// Returns true when this remote server should use OAuth.
    ///
    /// An explicit `Authorization` header disables OAuth unless the user sets
    /// `oauth = true`.
    #[must_use]
    pub fn oauth_enabled(&self) -> bool {
        self.is_remote()
            && self.oauth.unwrap_or_else(|| {
                !self
                    .headers
                    .keys()
                    .any(|key| key.eq_ignore_ascii_case("authorization"))
            })
    }
}

/// Resolved MCP configuration. Servers are ordered by name.
#[derive(Debug, Clone)]
pub struct McpConfig {
    /// Whether MCP is enabled at all.
    pub enabled: bool,
    /// Timeout for connecting to one server.
    pub connect_timeout: Duration,
    /// Timeout for listing a server's tools.
    pub catalog_timeout: Duration,
    /// Default per-call timeout.
    pub tool_timeout: Duration,
    /// Maximum bytes of one tool result.
    pub result_max_bytes: usize,
    /// Maximum tools loaded from one server.
    pub max_tools_per_server: usize,
    /// Maximum servers considered in one run.
    pub max_servers: usize,
    /// Reserved for honouring server read-only hints.
    pub trust_read_only: bool,
    /// Validated server definitions.
    pub servers: BTreeMap<String, ServerConfig>,
    /// Non-fatal validation and loading warnings.
    pub warnings: Vec<String>,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            connect_timeout: Duration::from_secs(DEFAULT_CONNECT_TIMEOUT_SECS),
            catalog_timeout: Duration::from_secs(DEFAULT_CATALOG_TIMEOUT_SECS),
            tool_timeout: Duration::from_secs(DEFAULT_TOOL_TIMEOUT_SECS),
            result_max_bytes: DEFAULT_RESULT_MAX_BYTES,
            max_tools_per_server: DEFAULT_MAX_TOOLS_PER_SERVER,
            max_servers: DEFAULT_MAX_SERVERS,
            trust_read_only: false,
            servers: BTreeMap::new(),
            warnings: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawMcp {
    enabled: Option<bool>,
    connect_timeout_secs: Option<u64>,
    catalog_timeout_secs: Option<u64>,
    tool_timeout_secs: Option<u64>,
    result_max_bytes: Option<usize>,
    max_tools_per_server: Option<usize>,
    max_servers: Option<usize>,
    trust_read_only: Option<bool>,
    servers: Option<BTreeMap<String, RawServer>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawServer {
    command: Option<String>,
    args: Option<Vec<String>>,
    env: Option<BTreeMap<String, String>>,
    cwd: Option<String>,
    url: Option<String>,
    headers: Option<BTreeMap<String, String>>,
    disabled: Option<bool>,
    timeout_secs: Option<u64>,
    connect_timeout_secs: Option<u64>,
    protocol: Option<String>,
    include_tools: Option<Vec<String>>,
    exclude_tools: Option<Vec<String>>,
    oauth: Option<bool>,
    client_id: Option<String>,
    client_secret: Option<String>,
    client_metadata_url: Option<String>,
    scopes: Option<Vec<String>>,
}

impl McpConfig {
    /// Loads user configuration and, when the project is trusted, project
    /// configuration. A project server replaces a user server with the same
    /// name; tables are never deep-merged.
    ///
    /// Missing files are not an error. Malformed files and invalid entries are
    /// reported as warnings and skipped.
    #[must_use]
    pub fn load(config_dir: &Path, project_root: Option<&Path>) -> Self {
        let mut config = Self::default();
        config.apply_file(&config_dir.join("config.toml"));
        if let Some(root) = project_root {
            config.apply_file(&root.join(".codie").join("config.toml"));
        }
        config
    }

    /// Parses an `[mcp]` table from a TOML document. Invalid server entries are
    /// skipped with warnings; a malformed document is an error.
    ///
    /// # Errors
    ///
    /// Returns an error when the document is not valid TOML or `mcp` is not a
    /// table.
    pub fn parse_toml(source: &str) -> Result<Self, ConfigError> {
        let raw = Self::parse_document(source)?;
        let mut config = Self::default();
        config.apply_raw(raw);
        Ok(config)
    }

    fn parse_document(source: &str) -> Result<RawMcp, ConfigError> {
        let document: toml::Value = toml::from_str(source)?;
        let Some(mcp) = document.get("mcp") else {
            return Ok(RawMcp::default());
        };
        if !mcp.is_table() {
            return Err(ConfigError::NotATable);
        }
        Ok(mcp.clone().try_into()?)
    }

    fn apply_file(&mut self, path: &Path) {
        let source = match fs::read_to_string(path) {
            Ok(source) => source,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => {
                self.warnings.push(format!(
                    "cannot read MCP configuration {}: {error}",
                    path.display()
                ));
                return;
            }
        };
        match Self::parse_document(&source) {
            Ok(raw) => self.apply_raw(raw),
            Err(error) => self.warnings.push(format!("{}: {error}", path.display())),
        }
    }

    fn apply_raw(&mut self, raw: RawMcp) {
        if let Some(value) = raw.enabled {
            self.enabled = value;
        }
        if let Some(value) = raw.connect_timeout_secs.filter(|value| *value > 0) {
            self.connect_timeout = Duration::from_secs(value);
        }
        if let Some(value) = raw.catalog_timeout_secs.filter(|value| *value > 0) {
            self.catalog_timeout = Duration::from_secs(value);
        }
        if let Some(value) = raw.tool_timeout_secs.filter(|value| *value > 0) {
            self.tool_timeout = Duration::from_secs(value);
        }
        if let Some(value) = raw.result_max_bytes.filter(|value| *value > 0) {
            self.result_max_bytes = value;
        }
        if let Some(value) = raw.max_tools_per_server.filter(|value| *value > 0) {
            self.max_tools_per_server = value;
        }
        if let Some(value) = raw.max_servers.filter(|value| *value > 0) {
            self.max_servers = value;
        }
        if let Some(value) = raw.trust_read_only {
            self.trust_read_only = value;
        }
        let mut seen = BTreeSet::new();
        for (name, raw_server) in raw.servers.unwrap_or_default() {
            match validate_server(&name, raw_server) {
                Ok(server) => {
                    if !seen.insert(server.name.clone()) {
                        self.warnings.push(format!(
                            "MCP server `{}` is defined twice after normalization; using the last definition",
                            server.name
                        ));
                    }
                    self.servers.insert(server.name.clone(), server);
                }
                Err(error) => self
                    .warnings
                    .push(format!("ignoring MCP server `{name}`: {error}")),
            }
        }
    }
}

fn validate_server(name: &str, raw: RawServer) -> Result<ServerConfig, String> {
    if !valid_server_name(name) {
        return Err(
            "server names must match [a-z0-9_-]{1,32} and start with a letter or digit".to_owned(),
        );
    }
    let command = raw.command.filter(|command| !command.trim().is_empty());
    let url = raw.url.filter(|url| !url.trim().is_empty());
    match (&command, &url) {
        (Some(_), Some(_)) => {
            return Err("exactly one of `command` or `url` must be set".to_owned());
        }
        (None, None) => {
            return Err("one of `command` or `url` must be set".to_owned());
        }
        _ => {}
    }
    if let Some(url) = &url {
        validate_url(url)?;
    } else if raw.oauth == Some(true) {
        return Err("`oauth` applies only to servers configured with `url`".to_owned());
    }
    if raw.client_secret.is_some() && raw.client_id.is_none() {
        return Err("`client_secret` requires `client_id`".to_owned());
    }
    if let Some(metadata) = &raw.client_metadata_url {
        let parsed = Url::parse(metadata)
            .map_err(|error| format!("invalid client_metadata_url: {error}"))?;
        if parsed.scheme() != "https" {
            return Err("client_metadata_url must use https".to_owned());
        }
    }

    let args = raw.args.unwrap_or_default();
    if args.len() > MAX_ARGS {
        return Err(format!("at most {MAX_ARGS} arguments are allowed"));
    }
    if args.iter().any(|arg| arg.len() > MAX_VALUE_BYTES) {
        return Err(format!(
            "argument values must be at most {MAX_VALUE_BYTES} bytes"
        ));
    }

    let env = raw.env.unwrap_or_default();
    if env.len() > MAX_ENV {
        return Err(format!("at most {MAX_ENV} environment entries are allowed"));
    }
    validate_map("environment", &env)?;

    let headers = raw.headers.unwrap_or_default();
    if headers.len() > MAX_HEADERS {
        return Err(format!("at most {MAX_HEADERS} headers are allowed"));
    }
    validate_map("header", &headers)?;

    let protocol = raw
        .protocol
        .as_deref()
        .unwrap_or("auto")
        .parse::<ProtocolMode>()
        .map_err(|error| error.to_string())?;

    if raw.timeout_secs == Some(0) {
        return Err("timeout_secs must be greater than zero".to_owned());
    }
    if raw.connect_timeout_secs == Some(0) {
        return Err("connect_timeout_secs must be greater than zero".to_owned());
    }

    let include_tools = validate_tool_names(raw.include_tools.unwrap_or_default())?;
    let exclude_tools = validate_tool_names(raw.exclude_tools.unwrap_or_default())?;

    Ok(ServerConfig {
        name: name.to_owned(),
        command,
        args,
        env,
        cwd: raw
            .cwd
            .filter(|cwd| !cwd.trim().is_empty())
            .map(PathBuf::from),
        url,
        headers,
        oauth: raw.oauth,
        client_id: raw.client_id,
        client_secret: raw.client_secret,
        client_metadata_url: raw.client_metadata_url,
        scopes: raw.scopes.unwrap_or_default(),
        disabled: raw.disabled.unwrap_or(false),
        timeout_secs: raw.timeout_secs,
        connect_timeout_secs: raw.connect_timeout_secs,
        protocol,
        include_tools,
        exclude_tools,
    })
}

/// Returns true when a server name is safe and deterministic on the wire.
#[must_use]
pub fn valid_server_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && name
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        && name.chars().all(|character| {
            character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || matches!(character, '_' | '-')
        })
}

fn validate_map(kind: &str, values: &BTreeMap<String, String>) -> Result<(), String> {
    for (key, value) in values {
        if key.trim().is_empty() {
            return Err(format!("{kind} keys must not be empty"));
        }
        if key.len() > MAX_VALUE_BYTES || value.len() > MAX_VALUE_BYTES {
            return Err(format!(
                "{kind} names and values must be at most {MAX_VALUE_BYTES} bytes"
            ));
        }
    }
    Ok(())
}

fn validate_tool_names(names: Vec<String>) -> Result<Vec<String>, String> {
    if names.iter().any(|name| name.trim().is_empty()) {
        return Err("tool filter names must not be empty".to_owned());
    }
    Ok(names)
}

fn validate_url(value: &str) -> Result<(), String> {
    let url = Url::parse(value).map_err(|error| format!("invalid url: {error}"))?;
    match url.scheme() {
        "https" => Ok(()),
        "http" if is_loopback(&url) => Ok(()),
        "http" => Err("http is only allowed for localhost, 127.0.0.1, or [::1]".to_owned()),
        scheme => Err(format!("url scheme `{scheme}` is not supported; use https")),
    }
}

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

/// Expands `${VAR}` references in a configured value.
///
/// # Errors
///
/// Returns the name of the first missing variable. Callers must skip the
/// server rather than sending an empty secret.
pub fn expand_env(value: &str) -> Result<String, String> {
    let mut output = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        output.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            output.push_str(&rest[start..]);
            return Ok(output);
        };
        let name = &after[..end];
        if name.is_empty()
            || !name
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '_')
        {
            output.push_str(&rest[start..start + 2 + end + 1]);
            rest = &after[end + 1..];
            continue;
        }
        match std::env::var(name) {
            Ok(value) => output.push_str(&value),
            Err(_) => return Err(name.to_owned()),
        }
        rest = &after[end + 1..];
    }
    output.push_str(rest);
    Ok(output)
}

/// Returns the sanitized environment inherited by stdio MCP servers.
///
/// Only non-secret process plumbing is forwarded. Everything else must be
/// listed explicitly in the server's `env` table.
#[must_use]
pub fn sanitized_environment() -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    std::env::vars_os()
        .filter(|(key, _)| {
            let key = key.to_string_lossy();
            is_allowed_environment(&key)
        })
        .collect()
}

fn is_allowed_environment(key: &str) -> bool {
    if matches!(
        key,
        "PATH"
            | "HOME"
            | "USER"
            | "LOGNAME"
            | "SHELL"
            | "TERM"
            | "TMPDIR"
            | "TZ"
            | "LANG"
            // Windows process plumbing; harmless and required to start children.
            | "SYSTEMROOT"
            | "SystemRoot"
            | "COMSPEC"
            | "PATHEXT"
            | "WINDIR"
            | "USERPROFILE"
            | "APPDATA"
            | "LOCALAPPDATA"
    ) {
        return true;
    }
    key.starts_with("LC_")
}

#[cfg(test)]
mod tests {
    use super::*;
    use codie_testkit::spec;

    #[test]
    #[spec("MCP-001")]
    fn spec_mcp_001_parses_a_stdio_server() {
        let config = McpConfig::parse_toml(
            r#"
            [mcp.servers.everything]
            command = "npx"
            args = ["-y", "@modelcontextprotocol/server-everything"]
            env = { LOG_LEVEL = "info", TOKEN = "${SOME_TOKEN}" }
            cwd = "."
            "#,
        )
        .expect("config parses");

        assert!(config.enabled);
        assert_eq!(config.connect_timeout, Duration::from_secs(10));
        let server = &config.servers["everything"];
        assert_eq!(server.command.as_deref(), Some("npx"));
        assert_eq!(server.args.len(), 2);
        assert_eq!(server.env["TOKEN"], "${SOME_TOKEN}");
        assert_eq!(server.transport(), "stdio");
        assert!(!server.disabled);
        assert!(config.warnings.is_empty(), "{:?}", config.warnings);
    }

    #[test]
    #[spec("MCP-001")]
    fn spec_mcp_001_rejects_invalid_servers_without_failing_the_file() {
        let config = McpConfig::parse_toml(
            r#"
            [mcp]
            max_servers = 3

            [mcp.servers.both]
            command = "npx"
            url = "https://example.com/mcp"

            [mcp.servers.insecure]
            url = "http://example.com/mcp"

            [mcp.servers.BadName]
            command = "npx"

            [mcp.servers.ok]
            url = "http://localhost:3000/mcp"
            "#,
        )
        .expect("file parses");

        assert_eq!(config.max_servers, 3);
        assert!(config.servers.contains_key("ok"));
        assert!(!config.servers.contains_key("both"));
        assert!(!config.servers.contains_key("insecure"));
        assert!(!config.servers.contains_key("BadName"));
        assert_eq!(config.warnings.len(), 3);
    }

    #[test]
    #[spec("MCP-001")]
    fn spec_mcp_001_enforces_limits_and_defaults() {
        let config = McpConfig::parse_toml(
            r#"
            [mcp]
            connect_timeout_secs = 5
            tool_timeout_secs = 0
            max_tools_per_server = 7
            result_max_bytes = 1024

            [mcp.servers.slow]
            command = "node"
            timeout_secs = 0
            protocol = "future"
            "#,
        )
        .expect("file parses");

        assert_eq!(config.connect_timeout, Duration::from_secs(5));
        assert_eq!(
            config.tool_timeout,
            Duration::from_secs(DEFAULT_TOOL_TIMEOUT_SECS)
        );
        assert_eq!(config.max_tools_per_server, 7);
        assert_eq!(config.result_max_bytes, 1024);
        assert!(config.servers.is_empty());
        assert_eq!(config.warnings.len(), 1);
    }

    #[test]
    #[spec("MCP-001")]
    fn spec_mcp_001_project_config_replaces_a_user_server() {
        let home = tempfile::tempdir().expect("home");
        let project = tempfile::tempdir().expect("project");
        std::fs::create_dir_all(project.path().join(".codie")).expect("project dir");
        std::fs::write(
            home.path().join("config.toml"),
            r#"
            [mcp]
            max_servers = 4

            [mcp.servers.db]
            command = "user-binary"
            "#,
        )
        .expect("user config");
        std::fs::write(
            project.path().join(".codie").join("config.toml"),
            r#"
            [mcp.servers.db]
            command = "project-binary"
            "#,
        )
        .expect("project config");

        let config = McpConfig::load(home.path(), Some(project.path()));
        assert_eq!(
            config.servers["db"].command.as_deref(),
            Some("project-binary")
        );
        assert_eq!(config.max_servers, 4);
    }

    #[test]
    #[spec("MCP-001")]
    fn spec_mcp_001_expands_variables_and_reports_missing_ones() {
        let path = std::env::var("PATH").expect("PATH is set in the test environment");
        assert_eq!(
            expand_env("bin:${PATH}").expect("expands"),
            format!("bin:{path}")
        );
        assert_eq!(
            expand_env("${CODIE_MCP_TEST_MISSING}").expect_err("missing"),
            "CODIE_MCP_TEST_MISSING"
        );
        assert_eq!(expand_env("no references").expect("plain"), "no references");
    }

    #[test]
    #[spec("MCP-001")]
    fn spec_mcp_001_tool_filters_use_exclude_wins() {
        let mut server = ServerConfig {
            name: "github".to_owned(),
            command: None,
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
            url: Some("https://example.com/mcp".to_owned()),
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
            include_tools: vec!["search".to_owned(), "issue".to_owned()],
            exclude_tools: vec!["issue".to_owned()],
        };
        assert!(server.tool_allowed("search"));
        assert!(!server.tool_allowed("issue"));
        assert!(!server.tool_allowed("other"));
        server.include_tools.clear();
        assert!(server.tool_allowed("other"));
    }

    #[test]
    #[spec("MCP-022")]
    fn spec_mcp_022_per_server_overrides_are_retained() {
        let config = McpConfig::parse_toml(
            r#"
            [mcp.servers.remote]
            url = "https://example.com/mcp"
            timeout_secs = 5
            connect_timeout_secs = 3
            protocol = "2026-07-28"
            "#,
        )
        .expect("config parses");
        let server = &config.servers["remote"];
        assert_eq!(server.timeout_secs, Some(5));
        assert_eq!(server.connect_timeout_secs, Some(3));
        assert_eq!(server.protocol, ProtocolMode::V2026);
    }

    #[test]
    #[spec("MCP-008")]
    fn spec_mcp_008_env_allowlist_excludes_secrets() {
        assert!(is_allowed_environment("PATH"));
        assert!(is_allowed_environment("LC_ALL"));
        assert!(is_allowed_environment("TERM"));
        assert!(!is_allowed_environment("OPENAI_API_KEY"));
        assert!(!is_allowed_environment("GITHUB_TOKEN"));
        assert!(!is_allowed_environment("AWS_SECRET_ACCESS_KEY"));
    }
}
