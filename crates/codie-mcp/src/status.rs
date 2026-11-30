//! Server status snapshots for CLI output and the TUI.

use serde::Serialize;

/// The state of one configured MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum McpState {
    /// Connected and the tool catalog was fetched.
    Connected,
    /// Configured but not contacted (`--no-connect`).
    Configured,
    /// Configured but disabled by the user.
    Disabled,
    /// The server needs credentials or OAuth.
    NeedsAuthentication,
    /// The server could not be started, configured, or queried.
    Failed,
}

impl McpState {
    /// Returns the human-readable state label without an error detail.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Connected => "connected",
            Self::Configured => "configured",
            Self::Disabled => "disabled",
            Self::NeedsAuthentication => "needs authentication",
            Self::Failed => "failed",
        }
    }
}

/// A secret-free snapshot of one server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct McpServerStatus {
    /// Server name from configuration.
    pub name: String,
    /// Transport spelling (`stdio` or `http`).
    pub transport: String,
    /// Current state.
    pub state: McpState,
    /// Wire names of loaded tools.
    pub tools: Vec<String>,
    /// Last error, if any. Never contains resolved headers or environment values.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Whether the server supplied instructions for the model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
}

impl McpServerStatus {
    /// Returns true when the server is connected.
    #[must_use]
    pub const fn is_connected(&self) -> bool {
        matches!(self.state, McpState::Connected)
    }

    /// Renders the one-line form used by `codie mcp list`.
    #[must_use]
    pub fn display_line(&self) -> String {
        let marker = match self.state {
            McpState::Connected => "✓",
            McpState::Configured => "·",
            McpState::Disabled => "○",
            McpState::NeedsAuthentication | McpState::Failed => "✗",
        };
        let summary = if self.state == McpState::Connected {
            format!("{} tools", self.tools.len())
        } else if let Some(error) = &self.error {
            format!("{}: {error}", self.state.label())
        } else {
            self.state.label().to_owned()
        };
        format!("{marker} {:<12} {:<6} {summary}", self.name, self.transport)
    }
}

/// Renders a fixed-width status table.
#[must_use]
pub fn render_status(statuses: &[McpServerStatus]) -> String {
    statuses
        .iter()
        .map(McpServerStatus::display_line)
        .collect::<Vec<_>>()
        .join("\n")
}
