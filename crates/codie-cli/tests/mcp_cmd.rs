//! `codie mcp` management command tests.

use assert_cmd::Command;
use codie_testkit::TempHome;
use codie_testkit::spec;
use predicates::prelude::*;
use serde_json::Value;

fn codie(home: &TempHome, cwd: &std::path::Path) -> Command {
    let mut command = Command::cargo_bin("codie").expect("codie binary");
    for (key, value) in home.envs() {
        command.env(key, value);
    }
    command.current_dir(cwd);
    command
}

fn config_text(home: &TempHome) -> String {
    std::fs::read_to_string(home.config_dir().join("config.toml")).unwrap_or_default()
}

fn trust(home: &TempHome, project: &std::path::Path) {
    let canonical = project.canonicalize().expect("canonical project");
    home.write_config(
        "trust.toml",
        format!(
            "trusted = [{}]\n",
            serde_json::to_string(&canonical).expect("path")
        ),
    )
    .expect("trust file");
}

#[test]
#[spec("MCP-016")]
fn spec_mcp_016_add_writes_a_stdio_entry_and_references_env() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    codie(&home, work.path())
        .args([
            "mcp",
            "add",
            "echo",
            "--env",
            "TOKEN",
            "--env",
            "MODE=debug",
            "--",
            "python3",
            "server.py",
            "--flag",
        ])
        .assert()
        .success()
        .stdout(predicate::str::contains("Added echo"));

    let text = config_text(&home);
    assert!(text.contains("[mcp.servers.echo]"), "{text}");
    assert!(text.contains("command = \"python3\""), "{text}");
    assert!(text.contains("\"server.py\""), "{text}");
    assert!(text.contains("TOKEN = \"${TOKEN}\""), "{text}");
    assert!(text.contains("MODE = \"debug\""), "{text}");

    codie(&home, work.path())
        .args(["mcp", "list", "--no-connect"])
        .assert()
        .success()
        .stdout(predicate::str::contains("echo"))
        .stdout(predicate::str::contains("stdio"));
}

#[test]
#[spec("MCP-015")]
fn spec_mcp_015_comments_and_unrelated_config_survive() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    home.write_config(
        "config.toml",
        "# keep this comment\ndefault_provider = \"deepseek\"\n\n[mcp]\nenabled = true # mcp comment\n",
    )
    .expect("config");

    codie(&home, work.path())
        .args(["mcp", "add", "remote", "--url", "https://example.com/mcp"])
        .assert()
        .success();

    let text = config_text(&home);
    assert!(text.contains("# keep this comment"), "{text}");
    assert!(text.contains("# mcp comment"), "{text}");
    assert!(text.contains("default_provider = \"deepseek\""), "{text}");
    assert!(text.contains("[mcp.servers.remote]"), "{text}");
}

#[test]
#[spec("MCP-016")]
fn spec_mcp_016_invalid_entries_are_not_written() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    codie(&home, work.path())
        .args(["mcp", "add", "insecure", "--url", "http://example.com/mcp"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("http is only allowed"));
    assert!(!config_text(&home).contains("insecure"));

    codie(&home, work.path())
        .args([
            "mcp",
            "add",
            "combined",
            "--url",
            "https://example.com/mcp",
            "--",
            "npx",
        ])
        .assert()
        .failure()
        .stderr(predicate::str::contains("cannot be combined"));
}

#[test]
#[spec("MCP-016")]
fn spec_mcp_016_duplicate_requires_force() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    codie(&home, work.path())
        .args(["mcp", "add", "echo", "--url", "https://example.com/mcp"])
        .assert()
        .success();
    codie(&home, work.path())
        .args(["mcp", "add", "echo", "--url", "https://other.example/mcp"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("--force"));
    codie(&home, work.path())
        .args([
            "mcp",
            "add",
            "echo",
            "--url",
            "https://other.example/mcp",
            "--force",
        ])
        .assert()
        .success();
    assert!(config_text(&home).contains("https://other.example/mcp"));
}

#[test]
#[spec("MCP-016")]
fn spec_mcp_016_add_json_accepts_bare_and_wrapper_forms() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    codie(&home, work.path())
        .args([
            "mcp",
            "add-json",
            "filesystem",
            r#"{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","."]}"#,
        ])
        .assert()
        .success();
    codie(&home, work.path())
        .args([
            "mcp",
            "add-json",
            r#"{"mcpServers":{"sentry":{"url":"https://mcp.sentry.dev/mcp","headers":{"Authorization":"Bearer ${SENTRY_TOKEN}"}}}}"#,
        ])
        .assert()
        .success();
    let text = config_text(&home);
    assert!(text.contains("[mcp.servers.filesystem]"), "{text}");
    assert!(text.contains("[mcp.servers.sentry]"), "{text}");
    assert!(text.contains("SENTRY_TOKEN"), "{text}");

    codie(&home, work.path())
        .args(["mcp", "add-json", "unknown", r#"{"nonsense":true}"#])
        .assert()
        .failure()
        .stderr(predicate::str::contains("unsupported MCP server field"));
}

#[test]
#[spec("MCP-017")]
fn spec_mcp_017_remove_requires_disambiguation_across_scopes() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    trust(&home, work.path());
    codie(&home, work.path())
        .args(["mcp", "add", "db", "--url", "https://example.com/mcp"])
        .assert()
        .success();
    codie(&home, work.path())
        .args([
            "mcp",
            "add",
            "db",
            "--project",
            "--url",
            "https://example.com/mcp",
        ])
        .assert()
        .success();

    codie(&home, work.path())
        .args(["mcp", "remove", "db"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("--project or --global"));
    codie(&home, work.path())
        .args(["mcp", "remove", "db", "--project"])
        .assert()
        .success();
    assert!(config_text(&home).contains("[mcp.servers.db]"));
    assert!(
        !std::fs::read_to_string(work.path().join(".codie/config.toml"))
            .expect("project config")
            .contains("[mcp.servers.db]")
    );
}

#[test]
#[spec("MCP-018")]
fn spec_mcp_018_list_json_is_secret_free() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    codie(&home, work.path())
        .args([
            "mcp",
            "add",
            "remote",
            "--url",
            "https://example.com/mcp",
            "--header",
            "Authorization=Bearer literal-secret",
        ])
        .assert()
        .success();
    let output = codie(&home, work.path())
        .args(["mcp", "list", "--json", "--no-connect"])
        .output()
        .expect("list");
    assert!(output.status.success());
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(!text.contains("literal-secret"), "{text}");
    let values: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(values[0]["name"], "remote");
    assert_eq!(values[0]["scope"], "user");
    assert_eq!(values[0]["state"], "configured");

    let got = codie(&home, work.path())
        .args(["mcp", "get", "remote", "--json"])
        .output()
        .expect("get");
    let text = String::from_utf8_lossy(&got.stdout);
    assert!(!text.contains("literal-secret"), "{text}");
    assert!(text.contains("***"), "{text}");
}

#[test]
#[spec("MCP-019")]
fn spec_mcp_019_enable_and_disable_only_touch_the_selected_scope() {
    let home = TempHome::new().expect("home");
    let work = tempfile::tempdir().expect("work");
    trust(&home, work.path());
    codie(&home, work.path())
        .args(["mcp", "add", "echo", "--url", "https://example.com/mcp"])
        .assert()
        .success();
    codie(&home, work.path())
        .args([
            "mcp",
            "add",
            "echo",
            "--project",
            "--url",
            "https://example.com/mcp",
        ])
        .assert()
        .success();

    codie(&home, work.path())
        .args(["mcp", "disable", "echo", "--global"])
        .assert()
        .success();
    assert!(config_text(&home).contains("disabled = true"));
    assert!(
        !std::fs::read_to_string(work.path().join(".codie/config.toml"))
            .expect("project config")
            .contains("disabled = true")
    );

    codie(&home, work.path())
        .args(["mcp", "enable", "echo", "--global"])
        .assert()
        .success();
    assert!(!config_text(&home).contains("disabled = true"));
}
