//! Slash-command parsing (`TUI-003`, Phase 2 command set).

use codie_core::ThinkingLevel;

/// A parsed slash command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    /// Show key help.
    Help,
    /// Show keybindings.
    Hotkeys,
    /// Quit the interactive session.
    Quit,
    /// Stop the active run.
    Stop,
    /// Start a new session.
    New,
    /// Show the current session.
    Session,
    /// Show the session tree.
    Tree,
    /// Branch at an entry, or show the tree when no identifier is given.
    Fork(Option<String>),
    /// Clone the current session into a new file.
    Clone,
    /// Set or clear the session name.
    Name(Option<String>),
    /// Export the session as JSONL.
    Export(Option<String>),
    /// Export the session as a self-contained HTML file.
    ExportHtml(Option<String>),
    /// Copy the last assistant message to the clipboard.
    Copy,
    /// Print diagnostic state.
    Debug,
    /// Check for a newer release.
    Update,
    /// Change or report the theme.
    Theme(Option<String>),
    /// Change or report the model.
    Model(Option<String>),
    /// Change or report the provider.
    Provider(Option<String>),
    /// Connect a provider by entering and checking an API key.
    Connect(Option<String>),
    /// Remove a stored API key.
    Logout(Option<String>),
    /// Show provider credential status.
    Auth,
    /// Change or report the thinking level.
    Thinking(Option<String>),
    /// Manual compaction (Phase 3).
    Compact(Option<String>),
    /// Show token, cost, and context usage.
    Usage,
    /// Inspect or change subagent delegation settings.
    Subagents(Option<String>),
    /// Show MCP servers and tools.
    Mcp(Option<String>),
    /// Invoke a skill with arguments.
    Skill(String, String),
    /// Expand a prompt template with arguments.
    Template(String, String),
    /// Reload skills, templates, and project memory.
    Reload,
    /// Create `PLAN.MD` and `CODIE.MD` for the current project.
    Init,
    /// An unknown command.
    Unknown(String),
}

/// Parses one line as a slash command.
///
/// Returns `None` when the input is not a slash command.
#[must_use]
pub fn parse(input: &str) -> Option<Command> {
    let input = input.trim();
    let rest = input.strip_prefix('/')?;
    if rest.is_empty() {
        return Some(Command::Unknown(String::new()));
    }
    let (name, argument) = rest
        .split_once(char::is_whitespace)
        .map_or((rest, ""), |(name, argument)| (name, argument.trim()));
    let argument = (!argument.is_empty()).then(|| argument.to_owned());

    if let Some(name) = name.strip_prefix("skill:") {
        return Some(Command::Skill(
            name.to_owned(),
            argument.unwrap_or_default(),
        ));
    }
    if let Some(name) = name.strip_prefix("template:") {
        return Some(Command::Template(
            name.to_owned(),
            argument.unwrap_or_default(),
        ));
    }

    Some(match name {
        "help" | "?" => Command::Help,
        "hotkeys" => Command::Hotkeys,
        "quit" | "exit" | "q" => Command::Quit,
        "stop" => Command::Stop,
        "new" => Command::New,
        "session" => Command::Session,
        "tree" => Command::Tree,
        "fork" => Command::Fork(argument),
        "clone" => Command::Clone,
        "name" => Command::Name(argument),
        "export" => match argument {
            Some(argument) if argument == "html" => Command::ExportHtml(None),
            Some(argument) if argument.starts_with("html ") => {
                Command::ExportHtml(Some(argument["html ".len()..].trim().to_owned()))
            }
            other => Command::Export(other),
        },
        "copy" => Command::Copy,
        "debug" => Command::Debug,
        "update" => Command::Update,
        "theme" => Command::Theme(argument),
        "model" | "models" => Command::Model(argument),
        "provider" => Command::Provider(argument),
        "connect" | "login" => Command::Connect(argument),
        "logout" => Command::Logout(argument),
        "auth" => Command::Auth,
        "thinking" => Command::Thinking(argument),
        "compact" => Command::Compact(argument),
        "usage" => Command::Usage,
        "subagents" | "agents" => Command::Subagents(argument),
        "mcp" => Command::Mcp(argument),
        "reload" => Command::Reload,
        "init" => Command::Init,
        other => Command::Unknown(other.to_owned()),
    })
}

/// Parses and validates a thinking level argument.
#[must_use]
pub fn parse_thinking(value: &str) -> Option<ThinkingLevel> {
    ThinkingLevel::parse(value.trim())
}

/// Returns the slash-command names used for autocomplete.
#[must_use]
pub fn names() -> &'static [&'static str] {
    &[
        "/help",
        "/hotkeys",
        "/quit",
        "/stop",
        "/new",
        "/session",
        "/tree",
        "/fork",
        "/clone",
        "/name",
        "/export",
        "/copy",
        "/debug",
        "/update",
        "/theme",
        "/model",
        "/models",
        "/provider",
        "/connect",
        "/logout",
        "/auth",
        "/thinking",
        "/compact",
        "/usage",
        "/subagents",
        "/mcp",
        "/reload",
        "/init",
    ]
}

/// Returns command names that start with `prefix`.
#[must_use]
pub fn completions(prefix: &str) -> Vec<&'static str> {
    names()
        .iter()
        .copied()
        .filter(|name| name.starts_with(prefix))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_commands_with_and_without_arguments() {
        assert_eq!(parse("/help"), Some(Command::Help));
        assert_eq!(parse("/quit now"), Some(Command::Quit));
        assert_eq!(parse("/stop"), Some(Command::Stop));
        assert_eq!(parse("/usage"), Some(Command::Usage));
        assert_eq!(
            parse("/model openrouter/auto"),
            Some(Command::Model(Some("openrouter/auto".to_owned())))
        );
        assert_eq!(parse("/models"), Some(Command::Model(None)));
        assert_eq!(parse("/provider"), Some(Command::Provider(None)));
        assert_eq!(
            parse("/provider openrouter"),
            Some(Command::Provider(Some("openrouter".to_owned())))
        );
        assert_eq!(parse("/thinking"), Some(Command::Thinking(None)));
        assert_eq!(
            parse("/compact keep tool results"),
            Some(Command::Compact(Some("keep tool results".to_owned())))
        );
    }

    #[test]
    fn parses_export_html_copy_and_debug() {
        assert_eq!(parse("/export"), Some(Command::Export(None)));
        assert_eq!(
            parse("/export notes.jsonl"),
            Some(Command::Export(Some("notes.jsonl".to_owned())))
        );
        assert_eq!(parse("/export html"), Some(Command::ExportHtml(None)));
        assert_eq!(
            parse("/export html out/transcript.html"),
            Some(Command::ExportHtml(Some("out/transcript.html".to_owned())))
        );
        assert_eq!(parse("/copy"), Some(Command::Copy));
        assert_eq!(parse("/debug"), Some(Command::Debug));
        assert_eq!(parse("/update"), Some(Command::Update));
    }

    #[test]
    fn plain_text_is_not_a_command() {
        assert_eq!(parse("hello"), None);
        assert_eq!(parse(" /help"), Some(Command::Help));
    }

    #[test]
    fn parses_skill_template_and_reload_commands() {
        assert_eq!(
            parse("/skill:review src/main.rs"),
            Some(Command::Skill(
                "review".to_owned(),
                "src/main.rs".to_owned()
            ))
        );
        assert_eq!(
            parse("/template:fix Cargo.toml"),
            Some(Command::Template("fix".to_owned(), "Cargo.toml".to_owned()))
        );
        assert_eq!(parse("/reload"), Some(Command::Reload));
        assert_eq!(parse("/init"), Some(Command::Init));
    }

    #[test]
    fn parses_connect_logout_and_auth() {
        assert_eq!(parse("/connect"), Some(Command::Connect(None)));
        assert_eq!(
            parse("/connect openrouter"),
            Some(Command::Connect(Some("openrouter".to_owned())))
        );
        assert_eq!(
            parse("/login gemini"),
            Some(Command::Connect(Some("gemini".to_owned())))
        );
        assert_eq!(parse("/logout"), Some(Command::Logout(None)));
        assert_eq!(parse("/auth"), Some(Command::Auth));
    }

    #[test]
    #[codie_testkit::spec("TUI-042")]
    fn spec_tui_042_subagent_command() {
        assert_eq!(parse("/subagents"), Some(Command::Subagents(None)));
        assert_eq!(parse("/mcp"), Some(Command::Mcp(None)));
        assert_eq!(
            parse("/mcp tools echo"),
            Some(Command::Mcp(Some("tools echo".to_owned())))
        );
        assert_eq!(
            parse("/subagents on"),
            Some(Command::Subagents(Some("on".to_owned())))
        );
        assert_eq!(
            parse("/subagents force"),
            Some(Command::Subagents(Some("force".to_owned())))
        );
        assert_eq!(
            parse("/subagents parallel 2"),
            Some(Command::Subagents(Some("parallel 2".to_owned())))
        );
        assert!(names().contains(&"/subagents"));
    }

    #[test]
    fn unknown_commands_are_preserved() {
        assert_eq!(parse("/bogus"), Some(Command::Unknown("bogus".to_owned())));
    }

    #[test]
    fn completions_filter_by_prefix() {
        assert_eq!(completions("/he"), ["/help"]);
        assert!(completions("/").len() >= 6);
    }

    #[test]
    fn thinking_levels_are_validated() {
        assert_eq!(
            parse_thinking("high"),
            Some(codie_core::ThinkingLevel::High)
        );
        assert_eq!(parse_thinking("nope"), None);
    }
}
