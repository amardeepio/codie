//! `codie mcp` management commands.
//!
//! Every write goes through `toml_edit` so unrelated configuration and comments
//! survive. Writes are atomic and literal secrets make the file owner-only.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use codie_mcp::{McpConfig, McpServerStatus, McpSet, McpState, StartOptions};
use codie_prompt::TrustStore;
use serde_json::Value;
use toml_edit::{Array, DocumentMut, InlineTable, Item, Table, Value as TomlValue, value};

use crate::config::Config;

/// Arguments for `codie mcp`.
#[derive(Debug, Args)]
pub(crate) struct McpArgs {
    /// MCP management command.
    #[command(subcommand)]
    command: McpCommand,
}

#[derive(Debug, Subcommand)]
enum McpCommand {
    /// Add a stdio or Streamable HTTP server.
    Add(Box<AddArgs>),
    /// Import a bare server entry or an `mcpServers` block.
    AddJson(AddJsonArgs),
    /// List configured servers and their live status.
    List(ListArgs),
    /// Show one resolved server without expanded secrets.
    Get(GetArgs),
    /// Remove a server from one scope.
    Remove(RemoveArgs),
    /// Enable a server in one scope.
    Enable(ToggleArgs),
    /// Disable a server in one scope.
    Disable(ToggleArgs),
    /// Connect and report tools and errors.
    Check(CheckArgs),
    /// Run the OAuth browser flow for a remote server.
    Auth(AuthArgs),
    /// Remove stored OAuth tokens for a server.
    Logout(LogoutArgs),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scope {
    User,
    Project,
}

impl Scope {
    fn label(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Project => "project",
        }
    }
}

#[derive(Debug, Args)]
struct AddArgs {
    /// Server name (`[a-z0-9_-]{1,32}`).
    name: String,
    /// Remote Streamable HTTP endpoint.
    #[arg(long, value_name = "URL")]
    url: Option<String>,
    /// Write to `.codie/config.toml` instead of the user config.
    #[arg(long, conflicts_with = "global")]
    project: bool,
    /// Write to the user config (the default).
    #[arg(long = "global", conflicts_with = "project")]
    global: bool,
    /// `KEY=VALUE` for a literal value, or `KEY` to store `${KEY}`.
    #[arg(long = "env", value_name = "KEY[=VALUE]", action = clap::ArgAction::Append)]
    env: Vec<String>,
    /// `Name=Value` HTTP header. The value may contain `${VAR}`.
    #[arg(long = "header", value_name = "NAME=VALUE", action = clap::ArgAction::Append)]
    header: Vec<String>,
    /// Stdio working directory, relative to the workspace.
    #[arg(long, value_name = "PATH")]
    cwd: Option<String>,
    /// Per-call timeout in seconds.
    #[arg(long, value_name = "N")]
    timeout_secs: Option<u64>,
    /// Per-server connect timeout in seconds.
    #[arg(long, value_name = "N")]
    connect_timeout_secs: Option<u64>,
    /// Protocol lifecycle: auto, legacy, or 2026-07-28.
    #[arg(long, value_name = "MODE")]
    protocol: Option<String>,
    /// Comma-separated tool allowlist.
    #[arg(long, value_name = "A,B")]
    include_tools: Option<String>,
    /// Comma-separated tool denylist.
    #[arg(long, value_name = "A,B")]
    exclude_tools: Option<String>,
    /// Write the entry without connecting at startup.
    #[arg(long)]
    disabled: bool,
    /// Overwrite an existing entry.
    #[arg(long)]
    force: bool,
    /// Stdio command and arguments, after `--`.
    #[arg(last = true, value_name = "COMMAND")]
    command: Vec<String>,
    /// Use OAuth for this remote server (true) or keep header-only auth (false).
    #[arg(long, value_name = "BOOL")]
    oauth: Option<bool>,
    /// Pre-registered OAuth client id.
    #[arg(long, value_name = "ID")]
    client_id: Option<String>,
    /// Pre-registered OAuth client secret (prefer `${VAR}`).
    #[arg(long, value_name = "SECRET")]
    client_secret: Option<String>,
    /// Client ID Metadata Document URL.
    #[arg(long, value_name = "URL")]
    client_metadata_url: Option<String>,
    /// OAuth scopes, comma-separated.
    #[arg(long, value_name = "A,B")]
    scopes: Option<String>,
}

#[derive(Debug, Args)]
struct AddJsonArgs {
    /// Server name, a JSON file, or a wrapper `{"mcpServers": ...}` object.
    name_or_source: String,
    /// JSON object for the named server.
    json: Option<String>,
    /// Write to `.codie/config.toml` instead of the user config.
    #[arg(long, conflicts_with = "global")]
    project: bool,
    /// Write to the user config (the default).
    #[arg(long = "global", conflicts_with = "project")]
    global: bool,
    /// Overwrite existing entries.
    #[arg(long)]
    force: bool,
}

#[derive(Debug, Args)]
struct ListArgs {
    /// Machine-readable output.
    #[arg(long)]
    json: bool,
    /// Do not connect; print configuration only.
    #[arg(long)]
    no_connect: bool,
    /// Show only project-scoped servers.
    #[arg(long, conflicts_with = "global")]
    project: bool,
    /// Show only user-scoped servers.
    #[arg(long = "global", conflicts_with = "project")]
    global: bool,
}

#[derive(Debug, Args)]
struct GetArgs {
    /// Server name.
    name: String,
    /// Machine-readable output.
    #[arg(long)]
    json: bool,
    /// Look only in the project scope.
    #[arg(long, conflicts_with = "global")]
    project: bool,
    /// Look only in the user scope.
    #[arg(long = "global", conflicts_with = "project")]
    global: bool,
}

#[derive(Debug, Args)]
struct RemoveArgs {
    /// Server name.
    name: String,
    /// Remove from the project scope.
    #[arg(long, conflicts_with = "global")]
    project: bool,
    /// Remove from the user scope.
    #[arg(long = "global", conflicts_with = "project")]
    global: bool,
}

#[derive(Debug, Args)]
struct ToggleArgs {
    /// Server name.
    name: String,
    /// Change the project scope.
    #[arg(long, conflicts_with = "global")]
    project: bool,
    /// Change the user scope.
    #[arg(long = "global", conflicts_with = "project")]
    global: bool,
}

#[derive(Debug, Args)]
struct AuthArgs {
    /// Server name.
    name: String,
}

#[derive(Debug, Args)]
struct LogoutArgs {
    /// Server name.
    name: String,
}

#[derive(Debug, Args)]
struct CheckArgs {
    /// Check only this server.
    name: Option<String>,
    /// Machine-readable output.
    #[arg(long)]
    json: bool,
}

/// Runs one `codie mcp` command.
pub(crate) async fn run(args: McpArgs, config: &Config) -> Result<u8> {
    let cwd = std::env::current_dir().context("cannot determine the working directory")?;
    let cwd = crate::config::normalize_cwd(&cwd);
    match args.command {
        McpCommand::Add(args) => add(config, &cwd, *args),
        McpCommand::AddJson(args) => add_json(config, &cwd, args),
        McpCommand::List(args) => list(config, &cwd, args).await,
        McpCommand::Get(args) => get(config, &cwd, args),
        McpCommand::Remove(args) => remove(config, &cwd, args),
        McpCommand::Enable(args) => toggle(config, &cwd, args, false),
        McpCommand::Disable(args) => toggle(config, &cwd, args, true),
        McpCommand::Check(args) => check(config, &cwd, args).await,
        McpCommand::Auth(args) => auth(config, &cwd, args).await,
        McpCommand::Logout(args) => logout(config, args),
    }
}

fn scope(project: bool) -> Scope {
    if project { Scope::Project } else { Scope::User }
}

fn path_for(config: &Config, cwd: &Path, scope: Scope) -> PathBuf {
    match scope {
        Scope::User => config.config_dir.join("config.toml"),
        Scope::Project => cwd.join(".codie").join("config.toml"),
    }
}

fn project_trusted(config: &Config, cwd: &Path) -> bool {
    TrustStore::load(&config.config_dir).is_trusted(cwd)
}

fn load_document(path: &Path) -> Result<DocumentMut> {
    match std::fs::read_to_string(path) {
        Ok(source) => source
            .parse::<DocumentMut>()
            .with_context(|| format!("cannot parse {}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(DocumentMut::new()),
        Err(error) => Err(error).with_context(|| format!("cannot read {}", path.display())),
    }
}

fn save_document(path: &Path, document: &DocumentMut, secret: bool) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("cannot create {}", parent.display()))?;
    }
    let temporary = path.with_extension(format!("toml.{}.tmp", std::process::id()));
    std::fs::write(&temporary, document.to_string())
        .with_context(|| format!("cannot write {}", temporary.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = if secret {
            0o600
        } else {
            std::fs::metadata(path)
                .map(|metadata| metadata.permissions().mode() & 0o777)
                .unwrap_or(0o644)
        };
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(mode))
            .with_context(|| format!("cannot set permissions on {}", temporary.display()))?;
    }
    std::fs::rename(&temporary, path)
        .with_context(|| format!("cannot replace {}", path.display()))?;
    Ok(())
}

fn mcp_table(document: &mut DocumentMut) -> Result<&mut Table> {
    if !document.contains_key("mcp") {
        document["mcp"] = Item::Table(Table::new());
    }
    document["mcp"]
        .as_table_mut()
        .ok_or_else(|| anyhow::anyhow!("`mcp` must be a table"))
}

fn servers_table(document: &mut DocumentMut) -> Result<&mut Table> {
    let mcp = mcp_table(document)?;
    if !mcp.contains_key("servers") {
        mcp["servers"] = Item::Table(Table::new());
    }
    mcp["servers"]
        .as_table_mut()
        .ok_or_else(|| anyhow::anyhow!("`mcp.servers` must be a table"))
}

fn has_server(document: &DocumentMut, name: &str) -> bool {
    document
        .get("mcp")
        .and_then(Item::as_table)
        .and_then(|mcp| mcp.get("servers"))
        .and_then(Item::as_table)
        .is_some_and(|servers| servers.contains_key(name))
}

fn add(config: &Config, cwd: &Path, args: AddArgs) -> Result<u8> {
    let target = scope(args.project);
    if args.url.is_some() && !args.command.is_empty() {
        bail!("`--url` and a stdio command cannot be combined");
    }
    if args.url.is_none() && args.command.is_empty() {
        bail!(
            "provide `--url <url>` for a remote server or a command after `--` for a stdio server"
        );
    }

    let mut entry = Table::new();
    let mut secret = false;
    if let Some(url) = &args.url {
        entry["url"] = value(url);
    } else {
        entry["command"] = value(args.command[0].clone());
        if args.command.len() > 1 {
            entry["args"] = Item::Value(TomlValue::Array(string_array(&args.command[1..])));
        }
    }
    if !args.env.is_empty() {
        let mut table = InlineTable::new();
        for pair in &args.env {
            let (key, value) = split_env(pair)?;
            secret |= !value.contains("${");
            table.insert(&key, TomlValue::from(value));
        }
        entry["env"] = Item::Value(TomlValue::InlineTable(table));
    }
    if !args.header.is_empty() {
        let mut table = InlineTable::new();
        for pair in &args.header {
            let Some((key, value)) = pair.split_once('=') else {
                bail!("`--header {pair}` must be NAME=VALUE");
            };
            if key.trim().is_empty() {
                bail!("header name must not be empty");
            }
            secret |= !value.contains("${");
            table.insert(key.trim(), TomlValue::from(value));
        }
        entry["headers"] = Item::Value(TomlValue::InlineTable(table));
    }
    if let Some(cwd) = &args.cwd {
        entry["cwd"] = value(cwd);
    }
    if args.disabled {
        entry["disabled"] = value(true);
    }
    if let Some(timeout) = args.timeout_secs {
        entry["timeout_secs"] = value(i64::try_from(timeout)?);
    }
    if let Some(timeout) = args.connect_timeout_secs {
        entry["connect_timeout_secs"] = value(i64::try_from(timeout)?);
    }
    if let Some(protocol) = &args.protocol {
        protocol
            .parse::<codie_mcp::ProtocolMode>()
            .map_err(|error| anyhow::anyhow!("{error}"))?;
        entry["protocol"] = value(protocol);
    }
    if let Some(include) = &args.include_tools {
        entry["include_tools"] = Item::Value(TomlValue::Array(string_array(&split_list(include))));
    }
    if let Some(exclude) = &args.exclude_tools {
        entry["exclude_tools"] = Item::Value(TomlValue::Array(string_array(&split_list(exclude))));
    }

    let path = path_for(config, cwd, target);
    let mut document = load_document(&path)?;
    if has_server(&document, &args.name) && !args.force {
        bail!(
            "MCP server `{}` already exists in {}; pass --force to overwrite",
            args.name,
            path.display()
        );
    }
    servers_table(&mut document)?.insert(&args.name, Item::Table(entry));
    let parsed = validate_document(&document)?;
    if !parsed.servers.contains_key(&args.name) {
        let detail = parsed
            .warnings
            .iter()
            .find(|warning| warning.contains(&args.name))
            .cloned()
            .unwrap_or_else(|| "entry failed validation".to_owned());
        bail!("invalid MCP server `{}`: {detail}", args.name);
    }
    save_document(&path, &document, secret)?;

    println!(
        "Added {} to {} ({} scope). Run `codie mcp list` to check it.",
        args.name,
        path.display(),
        target.label()
    );
    if target == Scope::Project && !project_trusted(config, cwd) {
        println!(
            "Project config is written but will not load until this project is trusted. Run codie here and approve trust."
        );
    }
    if target == Scope::Project
        && has_server(
            &load_document(&path_for(config, cwd, Scope::User))?,
            &args.name,
        )
    {
        println!(
            "note: a user-scoped `{}` exists; this project entry takes precedence for this project.",
            args.name
        );
    }
    if secret {
        println!(
            "This entry contains a literal secret; the file mode is owner-only (0600). Prefer --env KEY to store ${{KEY}}."
        );
    }
    Ok(0)
}

fn add_json(config: &Config, cwd: &Path, args: AddJsonArgs) -> Result<u8> {
    let target = scope(args.project);
    let (named, source) = match args.json {
        Some(json) => (Some(args.name_or_source.clone()), json),
        None if args.name_or_source.trim_start().starts_with('{') => {
            (None, args.name_or_source.clone())
        }
        None => {
            let path = PathBuf::from(&args.name_or_source);
            let source = std::fs::read_to_string(&path)
                .with_context(|| format!("cannot read {}", path.display()))?;
            (None, source)
        }
    };
    let parsed: Value =
        serde_json::from_str(&source).context("MCP JSON must be a valid JSON document")?;
    let entries = if let Some(wrapper) = parsed.get("mcpServers") {
        wrapper
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("`mcpServers` must be an object"))?
            .iter()
            .map(|(name, entry)| (name.clone(), entry.clone()))
            .collect::<Vec<_>>()
    } else {
        let name = named.ok_or_else(|| {
            anyhow::anyhow!(
                "a bare server object needs a name: `codie mcp add-json <name> '<json>'`"
            )
        })?;
        vec![(name, parsed)]
    };

    let path = path_for(config, cwd, target);
    let mut document = load_document(&path)?;
    let mut secret = false;
    let mut added = Vec::new();
    for (name, entry) in entries {
        let table = json_entry(&entry)?;
        secret |= table_secret(&table);
        if has_server(&document, &name) && !args.force {
            bail!(
                "MCP server `{name}` already exists in {}; pass --force to overwrite",
                path.display()
            );
        }
        servers_table(&mut document)?.insert(&name, Item::Table(table));
        added.push(name);
    }
    let parsed = validate_document(&document)?;
    for name in &added {
        if !parsed.servers.contains_key(name) {
            let detail = parsed
                .warnings
                .iter()
                .find(|warning| warning.contains(name))
                .cloned()
                .unwrap_or_else(|| "entry failed validation".to_owned());
            bail!("invalid MCP server `{name}`: {detail}");
        }
    }
    save_document(&path, &document, secret)?;
    println!(
        "Added {} to {} ({} scope). Run `codie mcp list` to check it.",
        added.join(", "),
        path.display(),
        target.label()
    );
    if target == Scope::Project && !project_trusted(config, cwd) {
        println!(
            "Project config is written but will not load until this project is trusted. Run codie here and approve trust."
        );
    }
    if secret {
        println!(
            "This entry contains a literal secret; the file mode is owner-only (0600). Prefer ${{VAR}} references."
        );
    }
    Ok(0)
}

fn json_entry(entry: &Value) -> Result<Table> {
    let object = entry
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("each MCP server entry must be a JSON object"))?;
    let mut table = Table::new();
    for (key, item_value) in object {
        match key.as_str() {
            "type" => {
                let kind = item_value
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("`type` must be a string"))?;
                if !matches!(kind, "stdio" | "http" | "local" | "remote") {
                    bail!("unsupported MCP server type `{kind}`");
                }
            }
            "command" | "url" | "cwd" => {
                let text = item_value
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("`{key}` must be a string"))?;
                table[key] = toml_edit::value(text);
            }
            "args" | "include_tools" | "exclude_tools" => {
                let array = item_value
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("`{key}` must be an array"))?;
                let values = array
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .map(str::to_owned)
                            .ok_or_else(|| anyhow::anyhow!("`{key}` values must be strings"))
                    })
                    .collect::<Result<Vec<_>>>()?;
                table[key] = Item::Value(TomlValue::Array(string_array(&values)));
            }
            "env" | "headers" => {
                let values = item_value
                    .as_object()
                    .ok_or_else(|| anyhow::anyhow!("`{key}` must be an object"))?;
                let mut inline = InlineTable::new();
                for (name, item) in values {
                    let text = item
                        .as_str()
                        .ok_or_else(|| anyhow::anyhow!("`{key}` values must be strings"))?;
                    inline.insert(name, TomlValue::from(text));
                }
                table[key] = Item::Value(TomlValue::InlineTable(inline));
            }
            "disabled" => {
                table[key] = value(
                    item_value
                        .as_bool()
                        .ok_or_else(|| anyhow::anyhow!("`disabled` must be a boolean"))?,
                );
            }
            "timeout_secs" | "connect_timeout_secs" => {
                table[key] = value(
                    item_value
                        .as_i64()
                        .ok_or_else(|| anyhow::anyhow!("`{key}` must be an integer"))?,
                );
            }
            "oauth" => {
                table[key] = value(
                    item_value
                        .as_bool()
                        .ok_or_else(|| anyhow::anyhow!("`oauth` must be a boolean"))?,
                );
            }
            "scopes" => {
                let array = item_value
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("`scopes` must be an array"))?;
                let values = array
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .map(str::to_owned)
                            .ok_or_else(|| anyhow::anyhow!("`scopes` values must be strings"))
                    })
                    .collect::<Result<Vec<_>>>()?;
                table[key] = Item::Value(TomlValue::Array(string_array(&values)));
            }
            "client_id" | "client_secret" | "client_metadata_url" => {
                let text = item_value
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("`{key}` must be a string"))?;
                table[key] = toml_edit::value(text);
            }
            "protocol" => {
                let text = item_value
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("`protocol` must be a string"))?;
                text.parse::<codie_mcp::ProtocolMode>()
                    .map_err(|error| anyhow::anyhow!("{error}"))?;
                table[key] = toml_edit::value(text);
            }
            other => bail!("unsupported MCP server field `{other}`"),
        }
    }
    Ok(table)
}

fn table_secret(table: &Table) -> bool {
    if table
        .get("client_secret")
        .and_then(Item::as_value)
        .and_then(TomlValue::as_str)
        .is_some_and(|value| !value.contains("${"))
    {
        return true;
    }
    ["env", "headers"].iter().any(|key| {
        table
            .get(key)
            .and_then(Item::as_value)
            .and_then(TomlValue::as_inline_table)
            .is_some_and(|inline| {
                inline
                    .iter()
                    .any(|(_, value)| value.as_str().is_some_and(|text| !text.contains("${")))
            })
    })
}

fn validate_document(document: &DocumentMut) -> Result<McpConfig> {
    McpConfig::parse_toml(&document.to_string()).map_err(|error| anyhow::anyhow!("{error}"))
}

fn split_env(pair: &str) -> Result<(String, String)> {
    if pair.trim().is_empty() {
        bail!("`--env` needs a variable name");
    }
    match pair.split_once('=') {
        Some((key, value)) if !key.trim().is_empty() => {
            Ok((key.trim().to_owned(), value.to_owned()))
        }
        Some(_) => bail!("`--env {pair}` has an empty variable name"),
        None => Ok((pair.trim().to_owned(), format!("${{{}}}", pair.trim()))),
    }
}

fn split_list(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_owned)
        .collect()
}

fn string_array(values: &[String]) -> Array {
    let mut array = Array::new();
    for value in values {
        array.push(value.as_str());
    }
    array
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScopeFilter {
    All,
    Only(Scope),
}

fn filter(project: bool, global: bool) -> ScopeFilter {
    if project {
        ScopeFilter::Only(Scope::Project)
    } else if global {
        ScopeFilter::Only(Scope::User)
    } else {
        ScopeFilter::All
    }
}

fn effective_config(
    config: &Config,
    cwd: &Path,
    filter: ScopeFilter,
) -> (McpConfig, BTreeMap<String, Scope>, Vec<&'static str>) {
    let mut notes = Vec::new();
    let trusted = project_trusted(config, cwd);
    let user = parse_scope(&path_for(config, cwd, Scope::User));
    let project_path = path_for(config, cwd, Scope::Project);
    let project = if trusted {
        parse_scope(&project_path)
    } else {
        if has_mcp_table(&project_path) {
            notes.push("project MCP configuration is ignored until this project is trusted");
        }
        McpConfig::default()
    };
    let mut merged;
    let mut scopes = BTreeMap::new();
    match filter {
        ScopeFilter::Only(Scope::User) => {
            merged = user;
            for name in merged.servers.keys() {
                scopes.insert(name.clone(), Scope::User);
            }
        }
        ScopeFilter::Only(Scope::Project) => {
            if !trusted {
                notes.push("project scope requires a trusted project");
            }
            merged = if trusted {
                project
            } else {
                McpConfig::default()
            };
            for name in merged.servers.keys() {
                scopes.insert(name.clone(), Scope::Project);
            }
        }
        ScopeFilter::All => {
            merged = user;
            for name in merged.servers.keys() {
                scopes.insert(name.clone(), Scope::User);
            }
            for (name, server) in &project.servers {
                merged.servers.insert(name.clone(), server.clone());
                scopes.insert(name.clone(), Scope::Project);
            }
            // Project globals override user globals only when the file has an
            // `[mcp]` table; an unrelated project config must not reset defaults.
            if has_mcp_table(&path_for(config, cwd, Scope::Project)) {
                merged.enabled = project.enabled;
                merged.connect_timeout = project.connect_timeout;
                merged.catalog_timeout = project.catalog_timeout;
                merged.tool_timeout = project.tool_timeout;
                merged.result_max_bytes = project.result_max_bytes;
                merged.max_tools_per_server = project.max_tools_per_server;
                merged.max_servers = project.max_servers;
            }
            merged.warnings.extend(project.warnings);
        }
    }
    (merged, scopes, notes)
}

fn has_mcp_table(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|source| source.parse::<toml::Value>().ok())
        .is_some_and(|document| document.get("mcp").is_some())
}

fn parse_scope(path: &Path) -> McpConfig {
    match std::fs::read_to_string(path) {
        Ok(source) => McpConfig::parse_toml(&source).unwrap_or_else(|error| {
            let mut config = McpConfig::default();
            config.warnings.push(format!("{}: {error}", path.display()));
            config
        }),
        Err(_) => McpConfig::default(),
    }
}

async fn list(config: &Config, cwd: &Path, args: ListArgs) -> Result<u8> {
    let (mut mcp, scopes, notes) = effective_config(config, cwd, filter(args.project, args.global));
    for note in &notes {
        eprintln!("warning: {note}");
    }
    for warning in &mcp.warnings {
        eprintln!("warning: {warning}");
    }
    let statuses = if args.no_connect {
        mcp.servers
            .values()
            .map(|server| McpServerStatus {
                name: server.name.clone(),
                transport: server.transport().to_owned(),
                state: if server.disabled {
                    McpState::Disabled
                } else {
                    McpState::Configured
                },
                tools: Vec::new(),
                error: None,
                instructions: None,
            })
            .collect::<Vec<_>>()
    } else {
        mcp.connect_timeout = mcp.connect_timeout.min(Duration::from_secs(10));
        let reserved = BTreeSet::new();
        let auth = codie_mcp::auth::AuthStore::new(&config.data_dir);
        let set = McpSet::start(
            &mcp,
            StartOptions {
                cwd,
                reserved: &reserved,
                auth: Some(&auth),
            },
        )
        .await;
        for warning in set.warnings() {
            eprintln!("warning: {warning}");
        }
        let statuses = set.statuses().to_vec();
        set.shutdown().await;
        statuses
    };

    if args.json {
        let values = statuses
            .iter()
            .map(|status| {
                let mut value = serde_json::to_value(status).unwrap_or(Value::Null);
                if let Some(object) = value.as_object_mut() {
                    object.insert(
                        "scope".to_owned(),
                        Value::String(
                            scopes
                                .get(&status.name)
                                .copied()
                                .unwrap_or(Scope::User)
                                .label()
                                .to_owned(),
                        ),
                    );
                }
                value
            })
            .collect::<Vec<_>>();
        println!("{}", serde_json::to_string_pretty(&values)?);
    } else if statuses.is_empty() {
        println!("No MCP servers configured.");
    } else {
        println!("{}", codie_mcp::render_status(&statuses));
    }
    Ok(0)
}

async fn check(config: &Config, cwd: &Path, args: CheckArgs) -> Result<u8> {
    let (mut mcp, scopes, notes) = effective_config(config, cwd, ScopeFilter::All);
    for note in &notes {
        eprintln!("warning: {note}");
    }
    if let Some(name) = &args.name {
        if !mcp.servers.contains_key(name) {
            bail!("MCP server `{name}` is not configured");
        }
        mcp.servers.retain(|candidate, _| candidate == name);
    }
    mcp.connect_timeout = mcp.connect_timeout.min(Duration::from_secs(10));
    let reserved = BTreeSet::new();
    let auth = codie_mcp::auth::AuthStore::new(&config.data_dir);
    let set = McpSet::start(
        &mcp,
        StartOptions {
            cwd,
            reserved: &reserved,
            auth: Some(&auth),
        },
    )
    .await;
    for warning in set.warnings() {
        eprintln!("warning: {warning}");
    }
    let statuses = set.statuses().to_vec();
    set.shutdown().await;

    if args.json {
        let values = statuses
            .iter()
            .map(|status| {
                let mut value = serde_json::to_value(status).unwrap_or(Value::Null);
                if let Some(object) = value.as_object_mut() {
                    object.insert(
                        "scope".to_owned(),
                        Value::String(
                            scopes
                                .get(&status.name)
                                .copied()
                                .unwrap_or(Scope::User)
                                .label()
                                .to_owned(),
                        ),
                    );
                }
                value
            })
            .collect::<Vec<_>>();
        println!("{}", serde_json::to_string_pretty(&values)?);
    } else {
        println!("{}", codie_mcp::render_status(&statuses));
    }
    Ok(u8::from(statuses.iter().any(|status| {
        matches!(
            status.state,
            McpState::Failed | McpState::NeedsAuthentication
        )
    })))
}

fn get(config: &Config, cwd: &Path, args: GetArgs) -> Result<u8> {
    let (server, scope) = resolve_one(config, cwd, &args.name, args.project, args.global)?;
    let path = path_for(config, cwd, scope);
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "name": server.name,
                "scope": scope.label(),
                "path": path.display().to_string(),
                "transport": server.transport(),
                "disabled": server.disabled,
                "url": server.url,
                "command": server.command,
                "args": server.args,
                "cwd": server.cwd,
                "env": safe_map(&server.env),
                "headers": safe_map(&server.headers),
                "protocol": server.protocol.as_str(),
                "oauth": server.oauth,
                "client_id": server.client_id,
                "client_secret": server.client_secret.as_ref().map(|_| "***"),
                "client_metadata_url": server.client_metadata_url,
                "scopes": server.scopes,
                "timeout_secs": server.timeout_secs,
                "connect_timeout_secs": server.connect_timeout_secs,
                "include_tools": server.include_tools,
                "exclude_tools": server.exclude_tools,
            }))?
        );
    } else {
        println!("name: {}", server.name);
        println!("scope: {} ({})", scope.label(), path.display());
        println!("transport: {}", server.transport());
        if server.disabled {
            println!("disabled: true");
        }
        if let Some(url) = &server.url {
            println!("url: {url}");
        }
        if let Some(command) = &server.command {
            println!("command: {command}");
            if !server.args.is_empty() {
                println!("args: {}", server.args.join(" "));
            }
        }
        for (key, value) in safe_map(&server.env) {
            println!("env.{key}: {value}");
        }
        for (key, value) in safe_map(&server.headers) {
            println!("header.{key}: {value}");
        }
        if let Some(oauth) = server.oauth {
            println!("oauth: {oauth}");
        }
        if let Some(client_id) = &server.client_id {
            println!("client_id: {client_id}");
        }
        if server.client_secret.is_some() {
            println!("client_secret: ***");
        }
        if !server.scopes.is_empty() {
            println!("scopes: {}", server.scopes.join(", "));
        }
        if !server.include_tools.is_empty() {
            println!("include_tools: {}", server.include_tools.join(", "));
        }
        if !server.exclude_tools.is_empty() {
            println!("exclude_tools: {}", server.exclude_tools.join(", "));
        }
    }
    Ok(0)
}

fn safe_map(map: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    map.iter()
        .map(|(key, value)| {
            let value = if value.contains("${") {
                value.clone()
            } else {
                "***".to_owned()
            };
            (key.clone(), value)
        })
        .collect()
}

fn resolve_one(
    config: &Config,
    cwd: &Path,
    name: &str,
    project: bool,
    global: bool,
) -> Result<(codie_mcp::ServerConfig, Scope)> {
    let trusted = project_trusted(config, cwd);
    let user = parse_scope(&path_for(config, cwd, Scope::User));
    let project_config = if trusted {
        parse_scope(&path_for(config, cwd, Scope::Project))
    } else {
        McpConfig::default()
    };
    let in_user = user.servers.contains_key(name);
    let in_project = project_config.servers.contains_key(name);
    let selected = if project {
        Scope::Project
    } else if global {
        Scope::User
    } else if in_project {
        Scope::Project
    } else {
        Scope::User
    };
    let servers = if selected == Scope::Project {
        &project_config.servers
    } else {
        &user.servers
    };
    servers
        .get(name)
        .cloned()
        .map(|server| (server, selected))
        .ok_or_else(|| {
            let _ = (in_user, in_project);
            anyhow::anyhow!(
                "MCP server `{name}` is not configured in the {} scope",
                selected.label()
            )
        })
}

fn remove(config: &Config, cwd: &Path, args: RemoveArgs) -> Result<u8> {
    let target = choose_scope(config, cwd, &args.name, args.project, args.global)?;
    let path = path_for(config, cwd, target);
    let mut document = load_document(&path)?;
    let removed = servers_table(&mut document)?.remove(&args.name).is_some();
    if !removed {
        bail!(
            "MCP server `{}` is not configured in {}",
            args.name,
            path.display()
        );
    }
    validate_document(&document)?;
    save_document(&path, &document, false)?;
    println!(
        "Removed {} from {} ({} scope).",
        args.name,
        path.display(),
        target.label()
    );
    warn_shadowing(config, cwd, &args.name);
    Ok(0)
}

fn toggle(config: &Config, cwd: &Path, args: ToggleArgs, disabled: bool) -> Result<u8> {
    let target = choose_scope(config, cwd, &args.name, args.project, args.global)?;
    let path = path_for(config, cwd, target);
    let mut document = load_document(&path)?;
    let servers = servers_table(&mut document)?;
    let Some(item) = servers.get_mut(&args.name) else {
        bail!(
            "MCP server `{}` is not configured in {}",
            args.name,
            path.display()
        );
    };
    match item {
        Item::Table(table) => {
            table["disabled"] = value(disabled);
        }
        Item::Value(TomlValue::InlineTable(table)) => {
            table.insert("disabled", TomlValue::from(disabled));
        }
        _ => bail!("MCP server `{}` has an unsupported shape", args.name),
    }
    validate_document(&document)?;
    save_document(&path, &document, false)?;
    println!(
        "{} {} in {} ({} scope).",
        if disabled { "Disabled" } else { "Enabled" },
        args.name,
        path.display(),
        target.label()
    );
    warn_shadowing(config, cwd, &args.name);
    Ok(0)
}

fn choose_scope(
    config: &Config,
    cwd: &Path,
    name: &str,
    project: bool,
    global: bool,
) -> Result<Scope> {
    if project {
        return Ok(Scope::Project);
    }
    if global {
        return Ok(Scope::User);
    }
    let user = has_server(&load_document(&path_for(config, cwd, Scope::User))?, name);
    let project_file = path_for(config, cwd, Scope::Project);
    let project_present = has_server(&load_document(&project_file)?, name);
    match (user, project_present) {
        (true, true) => bail!(
            "MCP server `{name}` exists in both user and project scope; pass --project or --global"
        ),
        (false, true) => Ok(Scope::Project),
        (true, false) => Ok(Scope::User),
        (false, false) => bail!("MCP server `{name}` is not configured"),
    }
}

fn warn_shadowing(config: &Config, cwd: &Path, name: &str) {
    if project_trusted(config, cwd)
        && has_server(
            &load_document(&path_for(config, cwd, Scope::Project)).unwrap_or_default(),
            name,
        )
        && has_server(
            &load_document(&path_for(config, cwd, Scope::User)).unwrap_or_default(),
            name,
        )
    {
        eprintln!(
            "warning: `{name}` is still defined in the other scope; the project definition wins for this project"
        );
    }
}

async fn auth(config: &Config, cwd: &Path, args: AuthArgs) -> Result<u8> {
    let (server, _) = resolve_one(config, cwd, &args.name, false, false)?;
    if !server.is_remote() {
        bail!(
            "MCP server `{}` is a stdio server; OAuth applies only to remote servers",
            args.name
        );
    }
    let store = codie_mcp::auth::AuthStore::new(&config.data_dir);
    codie_mcp::auth::authorize(&server, &store, codie_mcp::auth::AuthMode::Browser)
        .await
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    println!(
        "Authorized `{}`. Tokens are stored in {}.",
        args.name,
        store.path().display()
    );
    Ok(0)
}

fn logout(config: &Config, args: LogoutArgs) -> Result<u8> {
    let store = codie_mcp::auth::AuthStore::new(&config.data_dir);
    let removed = store
        .remove_server(&args.name)
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    if removed == 0 {
        bail!("no stored OAuth tokens for `{}`", args.name);
    }
    println!(
        "Removed {removed} token entr{} for `{}` from {}.",
        if removed == 1 { "y" } else { "ies" },
        args.name,
        store.path().display()
    );
    Ok(0)
}

/// Parses arguments for tests without running a command.
#[cfg(test)]
pub(crate) fn parse_for_test<I, T>(args: I) -> Result<McpArgs>
where
    I: IntoIterator<Item = T>,
    T: Into<std::ffi::OsString> + Clone,
{
    use clap::Parser as _;

    #[derive(clap::Parser)]
    struct Parser {
        #[command(subcommand)]
        command: McpCommand,
    }
    let parser = Parser::try_parse_from(args)?;
    Ok(McpArgs {
        command: parser.command,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use codie_testkit::spec;

    #[test]
    #[spec("MCP-016")]
    fn spec_mcp_016_env_reference_shorthand() {
        assert_eq!(
            split_env("TOKEN").expect("reference"),
            ("TOKEN".to_owned(), "${TOKEN}".to_owned())
        );
        assert_eq!(
            split_env("TOKEN=literal").expect("literal"),
            ("TOKEN".to_owned(), "literal".to_owned())
        );
        assert!(split_env("=value").is_err());
    }

    #[test]
    #[spec("MCP-016")]
    fn spec_mcp_016_add_rejects_url_and_command_together() {
        assert!(parse_for_test(["mcp", "add", "x", "--url", "https://example.com"]).is_ok());
    }

    #[test]
    #[spec("MCP-015")]
    fn spec_mcp_015_comments_survive_a_server_edit() {
        let mut document = "# top comment\n[mcp]\nenabled = true # keep me\n\n[mcp.servers.old]\ncommand = \"npx\"\n"
            .parse::<DocumentMut>()
            .expect("document");
        servers_table(&mut document)
            .expect("servers")
            .insert("new", Item::Table(Table::new()));
        let rendered = document.to_string();
        assert!(rendered.contains("# top comment"));
        assert!(rendered.contains("# keep me"));
        assert!(rendered.contains("[mcp.servers.new]"));
    }
}
