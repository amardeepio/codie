//! Tauri commands. These are the only IPC surface the webview can call.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use codie_protocol::{
    PermissionDecision, PermissionMode, RpcAttachment, RpcCommand, RpcSubagentMode,
};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::bridge::{self, BridgeEvent, SessionInfo, Supervisor};
use crate::terminal::{TerminalEvent, TerminalManager};

/// Managed application state. Each window owns one sidecar so workspaces can
/// run in parallel without sharing an RPC stream.
#[derive(Default)]
pub struct AppState {
    supervisors: Mutex<HashMap<String, Arc<Supervisor>>>,
    terminals: TerminalManager,
    /// Files the user picked or dropped, which may live outside the workspace.
    pub attachment_grants: AttachmentGrants,
}

/// How many user-chosen attachment paths stay remembered.
const MAX_ATTACHMENT_GRANTS: usize = 256;

/// Files the user explicitly chose with a native dialog or dropped on a window.
///
/// Attachments may live outside the workspace, but only for paths that came from
/// the operating system rather than from the webview. Without this, anything
/// running in the webview — including a prompt-injected transcript — could
/// attach `~/.ssh/id_rsa` and have the sidecar send it to the model.
#[derive(Default)]
pub struct AttachmentGrants {
    inner: Mutex<GrantSet>,
}

#[derive(Default)]
struct GrantSet {
    order: VecDeque<PathBuf>,
    paths: HashSet<PathBuf>,
}

impl AttachmentGrants {
    /// Records a canonical path as attachable.
    pub fn grant(&self, path: &Path) {
        let Ok(mut grants) = self.inner.lock() else {
            return;
        };
        if grants.paths.insert(path.to_path_buf()) {
            grants.order.push_back(path.to_path_buf());
            while grants.order.len() > MAX_ATTACHMENT_GRANTS {
                if let Some(oldest) = grants.order.pop_front() {
                    grants.paths.remove(&oldest);
                }
            }
        }
    }

    /// Reports whether the user chose this canonical path.
    pub fn allows(&self, path: &Path) -> bool {
        self.inner
            .lock()
            .map(|grants| grants.paths.contains(path))
            .unwrap_or(false)
    }
}

/// Separates the window label from the tab id in the supervisor map.
///
/// Tauri window labels are user-visible identifiers and cannot contain the unit
/// separator, so the joined key is unambiguous.
const TAB_SEPARATOR: char = '\u{1f}';

fn supervisor_key(label: &str, tab: &str) -> String {
    format!("{label}{TAB_SEPARATOR}{tab}")
}

impl AppState {
    /// Returns the supervisor for one tab in a window, creating it on first use.
    ///
    /// Tabs default to `main` so older callers and single-tab windows keep
    /// working without sending the field.
    fn supervisor(&self, label: &str, tab: Option<&str>) -> Arc<Supervisor> {
        let key = supervisor_key(label, tab.unwrap_or("main"));
        let mut supervisors = self
            .supervisors
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        supervisors
            .entry(key)
            .or_insert_with(|| Arc::new(Supervisor::default()))
            .clone()
    }

    /// Stops and forgets one tab's sidecar.
    pub async fn stop_tab(&self, label: &str, tab: &str) {
        let key = supervisor_key(label, tab);
        let supervisor = {
            let mut supervisors = self
                .supervisors
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            supervisors.remove(&key)
        };
        if let Some(supervisor) = supervisor {
            supervisor.stop().await;
        }
        self.terminals.close_key(&key);
    }

    /// Stops and forgets every sidecar owned by a closed window.
    pub async fn stop_window(&self, label: &str) {
        let prefix = format!("{label}{TAB_SEPARATOR}");
        self.terminals.close_prefix(&prefix);
        let supervisors = {
            let mut supervisors = self
                .supervisors
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let keys = supervisors
                .keys()
                .filter(|key| key.starts_with(&prefix))
                .cloned()
                .collect::<Vec<_>>();
            keys.into_iter()
                .filter_map(|key| supervisors.remove(&key))
                .collect::<Vec<_>>()
        };
        for supervisor in supervisors {
            supervisor.stop().await;
        }
    }

    /// Stops every window's sidecar when the app exits.
    pub async fn stop_all(&self) {
        self.terminals.clear();
        let supervisors = {
            let mut supervisors = self
                .supervisors
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            supervisors
                .drain()
                .map(|(_, supervisor)| supervisor)
                .collect::<Vec<_>>()
        };
        for supervisor in supervisors {
            supervisor.stop().await;
        }
    }
}

/// Workspace suggestions for the first launch.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDefaults {
    pub cwd: String,
    pub home: String,
}

/// Returns the repository (or process) directory plus the home directory.
#[tauri::command]
pub fn initial_workspace(app: AppHandle) -> Result<WorkspaceDefaults, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("could not resolve the home directory: {error}"))?;
    let cwd = default_workspace(&home);
    tracing::info!(workspace = %cwd.display(), "webview requested the initial workspace");
    Ok(WorkspaceDefaults {
        cwd: cwd.display().to_string(),
        home: home.display().to_string(),
    })
}

/// Build and runtime metadata surfaced in the desktop footer and diagnostics.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub version: String,
    pub target: String,
    pub pid: Option<u32>,
}

#[tauri::command]
pub async fn runtime_info(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<RuntimeInfo, String> {
    Ok(RuntimeInfo {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        target: option_env!("BUILD_TARGET")
            .filter(|value| !value.is_empty())
            .unwrap_or("unknown")
            .to_owned(),
        pid: state.supervisor(window.label(), tab.as_deref()).pid().await,
    })
}

/// A contextual starter prompt shown on the empty session view.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSuggestion {
    pub icon: String,
    pub title: String,
    pub description: String,
    pub prompt: String,
}

/// Builds a pool of starter prompts from the workspace's manifests and layout.
#[tauri::command]
pub async fn workspace_suggestions(
    workspace: String,
    dirty: bool,
) -> Result<Vec<WorkspaceSuggestion>, String> {
    let root = PathBuf::from(&workspace);
    if !root.is_dir() {
        return Err(format!("workspace {} is not a directory", root.display()));
    }
    tauri::async_runtime::spawn_blocking(move || build_suggestions(&root, dirty))
        .await
        .map_err(|error| format!("suggestion scan failed: {error}"))
}

fn build_suggestions(root: &Path, dirty: bool) -> Vec<WorkspaceSuggestion> {
    let has = |name: &str| root.join(name).exists();

    let rust = has("Cargo.toml");
    let node = has("package.json");
    let python = has("pyproject.toml") || has("requirements.txt") || has("setup.py");
    let go = has("go.mod");
    let tauri = has("src-tauri/tauri.conf.json")
        || has("desktop-app/src-tauri/tauri.conf.json")
        || has("app/src-tauri/tauri.conf.json");
    let git = has(".git");
    let docs = root.join("docs").is_dir();
    let docker = has("Dockerfile") || has("docker-compose.yml") || has("compose.yml");
    let tests = [
        "tests",
        "src-tauri/tests",
        "test",
        "__tests__",
        "spec",
        "specs",
    ]
    .iter()
    .any(|path| root.join(path).is_dir());
    let readme = ["README.md", "readme.md", "README.rst", "README.txt"]
        .iter()
        .any(|path| has(path));

    let mut stacks = Vec::new();
    if rust {
        stacks.push("Rust");
    }
    if node {
        stacks.push("TypeScript");
    }
    if python {
        stacks.push("Python");
    }
    if go {
        stacks.push("Go");
    }
    let stack = if stacks.is_empty() {
        "this workspace".to_owned()
    } else {
        format!("{} code", stacks.join(" and "))
    };

    let mut pool = vec![WorkspaceSuggestion {
        icon: "chart".to_owned(),
        title: "Map this workspace".to_owned(),
        description: format!("Get oriented in {stack}: layout, entry points, and structure."),
        prompt: "Give me a tour of this workspace. Outline the directory layout, the main entry points, and how the pieces fit together.".to_owned(),
    }];

    if rust {
        pool.push(WorkspaceSuggestion {
            icon: "chart".to_owned(),
            title: "Explain the crate structure".to_owned(),
            description: "Map the workspace crates, their dependencies, and public APIs.".to_owned(),
            prompt: "Explain the crate structure of this Rust workspace: which crates exist, how they depend on each other, and where the public APIs live.".to_owned(),
        });
    }
    if node {
        pool.push(WorkspaceSuggestion {
            icon: "chart".to_owned(),
            title: "Explain the app architecture".to_owned(),
            description: "Trace the entry point, build config, and module structure.".to_owned(),
            prompt: "Explain this project's architecture: the entry point, build and bundler configuration, and how the main modules fit together.".to_owned(),
        });
    }
    if python {
        pool.push(WorkspaceSuggestion {
            icon: "chart".to_owned(),
            title: "Map modules and entry points".to_owned(),
            description: "Trace packages, CLI entry points, and the import flow.".to_owned(),
            prompt: "Map this Python project: its packages, entry points, and the main import and execution flow.".to_owned(),
        });
    }
    if go {
        pool.push(WorkspaceSuggestion {
            icon: "chart".to_owned(),
            title: "Map packages and commands".to_owned(),
            description: "Summarize the Go packages, commands, and dependency graph.".to_owned(),
            prompt: "Map this Go project: its packages, commands, and how the dependency graph hangs together.".to_owned(),
        });
    }
    if tauri {
        pool.push(WorkspaceSuggestion {
            icon: "terminal".to_owned(),
            title: "Verify the desktop build".to_owned(),
            description: "Check the Tauri config, sidecar, and build artifacts.".to_owned(),
            prompt: "Verify the Tauri desktop build: inspect the configuration, sidecar binary, and build artifacts, then report anything missing.".to_owned(),
        });
    }
    if tests {
        pool.push(WorkspaceSuggestion {
            icon: "flask".to_owned(),
            title: "Find and run the tests".to_owned(),
            description: "Locate the test suite, explain how to run it, and execute it.".to_owned(),
            prompt: "Find this project's test suite, explain how to run it, and run the tests. Summarize any failures.".to_owned(),
        });
    } else {
        pool.push(WorkspaceSuggestion {
            icon: "flask".to_owned(),
            title: "Assess test coverage".to_owned(),
            description: "Identify what is tested and where coverage is thin.".to_owned(),
            prompt: "Assess the test coverage in this workspace: what is tested, what is missing, and where a first test would add the most value.".to_owned(),
        });
    }
    if readme {
        pool.push(WorkspaceSuggestion {
            icon: "file".to_owned(),
            title: "Explain the README and setup".to_owned(),
            description: "Summarize what this project does and how to run it.".to_owned(),
            prompt: "Read the README and explain what this project does, how to set it up, and how to run it. Flag stale or missing instructions.".to_owned(),
        });
    } else {
        pool.push(WorkspaceSuggestion {
            icon: "file".to_owned(),
            title: "Explain the documentation".to_owned(),
            description: "Summarize the docs, or flag that setup notes are missing.".to_owned(),
            prompt: "Explain the documentation in this workspace. If setup or usage notes are missing, say what should be written first.".to_owned(),
        });
    }
    if git {
        pool.push(if dirty {
            WorkspaceSuggestion {
                icon: "branch".to_owned(),
                title: "Review unstaged Git diff".to_owned(),
                description: "Analyze pending edits and look for risky changes.".to_owned(),
                prompt: "Review the unstaged Git diff in this workspace. Explain the changes and call out anything risky, unfinished, or out of place.".to_owned(),
            }
        } else {
            WorkspaceSuggestion {
                icon: "branch".to_owned(),
                title: "Review recent Git history".to_owned(),
                description: "Summarize recent commits and what changed.".to_owned(),
                prompt: "Summarize the recent Git history in this workspace: what changed recently and whether anything looks incomplete.".to_owned(),
            }
        });
    }
    if docs {
        pool.push(WorkspaceSuggestion {
            icon: "file".to_owned(),
            title: "Skim the docs".to_owned(),
            description: "Find the important design notes and usage guides.".to_owned(),
            prompt: "Skim the documentation in this workspace and point me at the most important design notes and usage guides.".to_owned(),
        });
    }
    if docker {
        pool.push(WorkspaceSuggestion {
            icon: "terminal".to_owned(),
            title: "Check the container setup".to_owned(),
            description: "Review Dockerfiles and compose config for issues.".to_owned(),
            prompt: "Review this project's container setup: Dockerfiles, compose configuration, and anything that would break a fresh build.".to_owned(),
        });
    }
    pool.push(WorkspaceSuggestion {
        icon: "search".to_owned(),
        title: "Find the main entry points".to_owned(),
        description: "Locate the files that start the app and trace the boot path.".to_owned(),
        prompt: "Find the main entry points in this workspace, then trace what happens at startup step by step.".to_owned(),
    });
    pool.push(WorkspaceSuggestion {
        icon: "search".to_owned(),
        title: "Find unfinished work".to_owned(),
        description: "Scan for TODO, FIXME, and rough edges worth fixing.".to_owned(),
        prompt: "Search this workspace for TODO, FIXME, HACK, and other unfinished work. Group the findings by importance.".to_owned(),
    });
    pool.push(WorkspaceSuggestion {
        icon: "shield".to_owned(),
        title: "Review config and secrets".to_owned(),
        description: "Inspect settings and check for committed credentials.".to_owned(),
        prompt: "Review the configuration in this workspace and check for committed secrets, unsafe defaults, or missing environment setup.".to_owned(),
    });

    pool
}

/// Starts (or restarts) the codie sidecar for a workspace.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_session(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    workspace: String,
    resume: Option<String>,
    subagents: Option<String>,
    subagent_parallel: Option<usize>,
    provider: Option<String>,
    model: Option<String>,
    on_event: Channel<BridgeEvent>,
) -> Result<SessionInfo, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .start(
            PathBuf::from(workspace),
            bridge::StartOptions {
                resume,
                provider,
                model,
                subagents,
                subagent_parallel,
            },
            on_event,
        )
        .await
        .inspect_err(|error| tracing::warn!(%error, "failed to start the codie sidecar"))
}

/// One attachment supplied by the webview.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AttachmentInput {
    /// A file inside the workspace, referenced by path.
    Path { path: String },
    /// A base64-encoded image, usually pasted from the clipboard.
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
        #[serde(default)]
        name: Option<String>,
    },
}

/// One file discovered for the `@` mention picker.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFile {
    pub path: String,
    pub name: String,
    pub dir: String,
}

/// One image returned to the transcript renderer.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceImage {
    pub data_url: String,
    pub mime_type: String,
    pub bytes: u64,
}

/// Match the CLI's limits so the desktop fails early with a useful message.
const MAX_ATTACHMENTS: usize = 20;
const MAX_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;
const MAX_MESSAGE_ATTACHMENT_BYTES: u64 = 40 * 1024 * 1024;
const MAX_DISPLAY_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_WORKSPACE_FILES: usize = 20_000;
/// Open the editor only for reasonably sized text files.
const MAX_TEXT_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_TEXT_WRITE_BYTES: usize = 10 * 1024 * 1024;

/// Directories the explorer and `@` completion skip by default.
const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    "dist",
    ".next",
    ".nuxt",
    "vendor",
    "coverage",
    ".cache",
    ".turbo",
    ".venv",
    "venv",
    "__pycache__",
    "build",
];

/// Opens the native file picker and remembers every chosen file as attachable.
///
/// The dialog runs in Rust so the webview cannot name a path the user did not
/// choose. [`resolve_attachment_file`] enforces the grant when the attachment
/// is sent.
#[tauri::command]
pub async fn pick_attachments(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Attach files")
        .add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp", "svg"])
        .add_filter("All files", &["*"])
        .pick_files(move |selection| {
            let _ = sender.send(selection);
        });
    let selection = receiver
        .await
        .map_err(|_| "the file picker was closed".to_owned())?;
    let Some(selection) = selection else {
        return Ok(Vec::new());
    };

    let mut chosen = Vec::new();
    for file in selection {
        let path = file
            .into_path()
            .map_err(|error| format!("could not resolve the selection: {error}"))?;
        let canonical = fs::canonicalize(&path)
            .map_err(|error| format!("{} is not accessible: {error}", path.display()))?;
        if !canonical.is_file() {
            continue;
        }
        state.attachment_grants.grant(&canonical);
        chosen.push(canonical.display().to_string());
    }
    Ok(chosen)
}

/// Asks the user where to save a file and returns the chosen path.
///
/// Every write destination comes from this dialog rather than from the webview,
/// so a save command cannot be turned into an arbitrary file write.
async fn pick_save_path(
    app: &AppHandle,
    title: &str,
    file_name: &str,
    filter: Option<(&str, &[&str])>,
) -> Result<Option<PathBuf>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let mut builder = app
        .dialog()
        .file()
        .set_title(title)
        .set_file_name(file_name);
    if let Some((name, extensions)) = filter {
        builder = builder.add_filter(name, extensions);
    }
    builder.save_file(move |selection| {
        let _ = sender.send(selection);
    });
    let selection = receiver
        .await
        .map_err(|_| "the save dialog was closed".to_owned())?;
    match selection {
        Some(file) => file
            .into_path()
            .map(Some)
            .map_err(|error| format!("could not resolve the destination: {error}")),
        None => Ok(None),
    }
}

/// Maps webview attachments to the RPC shape, validating workspace paths.
fn map_attachments(
    workspace: &str,
    attachments: Vec<AttachmentInput>,
    grants: &AttachmentGrants,
) -> Result<Vec<RpcAttachment>, String> {
    if attachments.len() > MAX_ATTACHMENTS {
        return Err(format!(
            "too many attachments: at most {MAX_ATTACHMENTS} per message"
        ));
    }
    let mut total = 0u64;
    let mut mapped = Vec::with_capacity(attachments.len());
    for attachment in attachments {
        match attachment {
            AttachmentInput::Path { path } => {
                let target = resolve_attachment_file(workspace, &path, grants)?;
                let size = fs::metadata(&target)
                    .map_err(|error| format!("could not inspect {path}: {error}"))?
                    .len();
                if size > MAX_ATTACHMENT_BYTES {
                    return Err(format!(
                        "{path} is larger than {} MiB",
                        MAX_ATTACHMENT_BYTES / (1024 * 1024)
                    ));
                }
                total = total.saturating_add(size);
                mapped.push(RpcAttachment::Path {
                    path: target.display().to_string(),
                });
            }
            AttachmentInput::Image {
                data,
                mime_type,
                name,
            } => {
                if !mime_type.starts_with("image/") {
                    return Err(format!(
                        "unsupported attachment type `{mime_type}`; expected image/*"
                    ));
                }
                // Base64 expands by 4/3; validate the decoded size without
                // paying for a decode in the webview thread.
                let decoded = (data.len() as u64).saturating_mul(3) / 4;
                if decoded > MAX_ATTACHMENT_BYTES {
                    return Err(format!(
                        "{} is larger than {} MiB",
                        name.as_deref().unwrap_or("image"),
                        MAX_ATTACHMENT_BYTES / (1024 * 1024)
                    ));
                }
                total = total.saturating_add(decoded);
                mapped.push(RpcAttachment::Image {
                    data,
                    mime_type,
                    name,
                });
            }
        }
        if total > MAX_MESSAGE_ATTACHMENT_BYTES {
            return Err(format!(
                "attachments total more than {} MiB",
                MAX_MESSAGE_ATTACHMENT_BYTES / (1024 * 1024)
            ));
        }
    }
    Ok(mapped)
}

/// Sends a prompt. codie queues it as a follow-up while a run is active.
#[tauri::command]
pub async fn send_prompt(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    workspace: String,
    message: String,
    attachments: Option<Vec<AttachmentInput>>,
) -> Result<String, String> {
    let attachments = map_attachments(
        &workspace,
        attachments.unwrap_or_default(),
        &state.attachment_grants,
    )?;
    if message.trim().is_empty() && attachments.is_empty() {
        return Err("message is empty".to_owned());
    }
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::Prompt {
            message,
            attachments,
        })
        .await
}

/// Steers the active run with additional guidance and optional attachments.
#[tauri::command]
pub async fn steer_run(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    workspace: String,
    message: String,
    attachments: Option<Vec<AttachmentInput>>,
) -> Result<String, String> {
    let attachments = map_attachments(
        &workspace,
        attachments.unwrap_or_default(),
        &state.attachment_grants,
    )?;
    if message.trim().is_empty() && attachments.is_empty() {
        return Err("message is empty".to_owned());
    }
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::Steer {
            message,
            attachments,
        })
        .await
}

/// Queues a message for after the active run settles.
#[tauri::command]
pub async fn follow_up(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    workspace: String,
    message: String,
    attachments: Option<Vec<AttachmentInput>>,
) -> Result<String, String> {
    let attachments = map_attachments(
        &workspace,
        attachments.unwrap_or_default(),
        &state.attachment_grants,
    )?;
    if message.trim().is_empty() && attachments.is_empty() {
        return Err("message is empty".to_owned());
    }
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::FollowUp {
            message,
            attachments,
        })
        .await
}

/// Requests the projected transcript, used to restore a resumed session.
#[tauri::command]
pub async fn request_messages(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetMessages)
        .await
}

/// Requests the persisted session tree and branch markers.
#[tauri::command]
pub async fn request_entries(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetEntries)
        .await
}

/// Requests branch-scoped usage totals and context statistics.
#[tauri::command]
pub async fn request_stats(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetSessionStats)
        .await
}

/// Compacts the session context once, optionally with custom instructions.
#[tauri::command]
pub async fn compact_context(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    instructions: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::Compact { instructions })
        .await
}

/// Moves the session branch pointer to an existing entry.
#[tauri::command]
pub async fn set_leaf(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    entry_id: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::SetLeaf { entry_id })
        .await
}

/// Creates a new session file from the branch at `entry_id`.
#[tauri::command]
pub async fn fork_session(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    entry_id: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::ForkSession { entry_id })
        .await
}

/// Copies the whole session tree into a new session file.
#[tauri::command]
pub async fn clone_session(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::CloneSession)
        .await
}

/// Changes how mutating tools are authorized: `ask` or `allow`.
#[tauri::command]
pub async fn set_permission_mode(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    mode: String,
) -> Result<String, String> {
    let parsed = match mode.as_str() {
        "ask" => PermissionMode::Ask,
        "allow" => PermissionMode::Allow,
        "headless" => PermissionMode::Headless,
        other => return Err(format!("unknown permission mode `{other}`")),
    };
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::SetPermissionMode { mode: parsed })
        .await
}

/// Toggles the session's opt-in plan mode.
#[tauri::command]
pub async fn set_plan_mode(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    enabled: bool,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::SetPlanMode { enabled })
        .await
}

/// Answers one pending permission request.
#[tauri::command]
pub async fn respond_permission(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    request_id: String,
    decision: String,
) -> Result<String, String> {
    let parsed = match decision.as_str() {
        "allow_once" => PermissionDecision::AllowOnce,
        "allow_always" => PermissionDecision::AllowAlways,
        "deny" => PermissionDecision::Deny,
        other => return Err(format!("unknown permission decision `{other}`")),
    };
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::PermissionResponse {
            request_id,
            decision: parsed,
        })
        .await
}

/// Cancels the active run.
#[tauri::command]
pub async fn abort_run(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::Abort)
        .await
}

/// Requests model, thinking, and token state.
#[tauri::command]
pub async fn refresh_state(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetState)
        .await
}

/// Starts a fresh session in the connected workspace.
#[tauri::command]
pub async fn new_session(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::NewSession)
        .await
}

/// Requests the effective configuration without secrets.
#[tauri::command]
pub async fn request_config(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetConfig)
        .await
}

/// Requests selectable models and provider metadata.
#[tauri::command]
pub async fn request_catalog(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetCatalog)
        .await
}

/// Requests delegation status, bounds, types, and child runs.
#[tauri::command]
pub async fn request_subagents(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetSubagents)
        .await
}

/// Changes the session delegation mode and optional parallelism.
#[tauri::command]
pub async fn set_subagents(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    mode: Option<String>,
    parallel: Option<usize>,
) -> Result<String, String> {
    let mode = match mode.as_deref() {
        None => None,
        Some("off") => Some(RpcSubagentMode::Off),
        Some("auto") => Some(RpcSubagentMode::Auto),
        Some("force") => Some(RpcSubagentMode::Force),
        Some("once") => Some(RpcSubagentMode::Once),
        Some(other) => return Err(format!("unknown subagent mode `{other}`")),
    };
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::SetSubagents { mode, parallel })
        .await
}

/// Cancels one queued or running child run by its parent call id.
#[tauri::command]
pub async fn cancel_subagent(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    call_id: String,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::CancelSubagent { call_id })
        .await
}

/// Requests credential state for every provider.
#[tauri::command]
pub async fn request_auth_status(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::AuthStatus)
        .await
}

/// Stores an API key in the sidecar's credential store.
#[tauri::command]
pub async fn set_auth_key(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    provider: String,
    key: String,
    verify: bool,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::AuthSetKey {
            provider,
            key,
            verify,
        })
        .await
}

/// Removes a stored API key.
#[tauri::command]
pub async fn logout_provider(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    provider: String,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::AuthLogout { provider })
        .await
}

/// Writes one value to `config.toml`, mirroring `codie config set`.
#[tauri::command]
pub async fn set_config_value(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    key: String,
    value: String,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::SetConfig { key, value })
        .await
}

/// Switches the model of the running session without restarting the sidecar.
///
/// The CLI refuses a provider change here, so the webview keeps provider
/// changes on the restart path. Persisting the choice to `config.toml` stays a
/// separate `set_config_value` call.
#[tauri::command]
pub async fn set_model(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
    model: String,
    provider: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::SetModel { model, provider })
        .await
}

/// Git branch, repository root, and dirty state for a workspace.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub branch: Option<String>,
    pub root: Option<String>,
    pub dirty: bool,
}

/// One local git branch and whether HEAD points at it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    pub current: bool,
}

/// Reads git metadata for the workspace without blocking the IPC thread.
#[tauri::command]
pub async fn project_info(workspace: String) -> Result<ProjectInfo, String> {
    let path = PathBuf::from(&workspace);
    if !path.is_dir() {
        return Ok(ProjectInfo {
            branch: None,
            root: None,
            dirty: false,
        });
    }
    tauri::async_runtime::spawn_blocking(move || read_project_info(&path))
        .await
        .map_err(|error| format!("git probe failed: {error}"))
}

/// Lists the workspace's local branches, most recently committed first.
#[tauri::command]
pub async fn list_branches(workspace: String) -> Result<Vec<BranchInfo>, String> {
    let path = PathBuf::from(&workspace);
    if !path.is_dir() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || read_branches(&path))
        .await
        .map_err(|error| format!("git probe failed: {error}"))
}

/// Switches the workspace repository to an existing local branch.
#[tauri::command]
pub async fn switch_branch(workspace: String, branch: String) -> Result<ProjectInfo, String> {
    checkout_branch(workspace, branch, false).await
}

/// Creates a local branch at HEAD and switches to it.
#[tauri::command]
pub async fn create_branch(workspace: String, branch: String) -> Result<ProjectInfo, String> {
    checkout_branch(workspace, branch, true).await
}

fn read_project_info(workspace: &Path) -> ProjectInfo {
    let branch = current_branch(workspace);
    let root = git(workspace, &["rev-parse", "--show-toplevel"])
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let dirty =
        git(workspace, &["status", "--porcelain"]).is_some_and(|value| !value.trim().is_empty());
    ProjectInfo {
        branch,
        root,
        dirty,
    }
}

fn read_branches(workspace: &Path) -> Vec<BranchInfo> {
    let current = current_branch(workspace);
    let Some(output) = git(
        workspace,
        &[
            "for-each-ref",
            "--format=%(refname:short)",
            "--sort=-committerdate",
            "refs/heads/",
        ],
    ) else {
        return Vec::new();
    };
    output
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| BranchInfo {
            name: name.to_owned(),
            current: current.as_deref() == Some(name),
        })
        .collect()
}

fn current_branch(workspace: &Path) -> Option<String> {
    git(workspace, &["rev-parse", "--abbrev-ref", "HEAD"]).and_then(|value| {
        let value = value.trim().to_owned();
        (value != "HEAD" && !value.is_empty()).then_some(value)
    })
}

async fn checkout_branch(
    workspace: String,
    branch: String,
    create: bool,
) -> Result<ProjectInfo, String> {
    let path = PathBuf::from(&workspace);
    if !path.is_dir() {
        return Err("The workspace is not a directory.".to_owned());
    }
    let name = branch.trim().to_owned();
    if name.is_empty() || name.starts_with('-') {
        return Err("Enter a valid branch name.".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || checkout_branch_blocking(&path, &name, create))
        .await
        .map_err(|error| format!("git switch failed: {error}"))?
}

fn checkout_branch_blocking(
    workspace: &Path,
    branch: &str,
    create: bool,
) -> Result<ProjectInfo, String> {
    let mut args = vec!["switch"];
    if create {
        args.push("-c");
    }
    args.push(branch);
    git_result(workspace, &args)?;
    Ok(read_project_info(workspace))
}

fn git(workspace: &Path, args: &[&str]) -> Option<String> {
    git_result(workspace, args).ok()
}

fn git_result(workspace: &Path, args: &[&str]) -> Result<String, String> {
    let bytes = git_bytes(workspace, args)?;
    String::from_utf8(bytes).map_err(|error| format!("git output was not UTF-8: {error}"))
}

/// Output captured from one helper process.
#[derive(Debug)]
struct ProcessOutput {
    success: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// How long a helper process may run before it is killed.
const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);
/// How much stdout a helper process may produce before it is killed.
const MAX_PROCESS_OUTPUT_BYTES: usize = 64 * 1024 * 1024;

/// Runs a helper process with a wall-clock deadline and an output cap.
///
/// `Command::output` waits forever and buffers without limit, so a hung `git`
/// (a lock held by another process, a network remote) or a huge `git show`
/// would pin a blocking task and its memory for as long as the process lives.
fn run_bounded(command: Command) -> Result<ProcessOutput, String> {
    run_bounded_with(command, PROCESS_TIMEOUT, MAX_PROCESS_OUTPUT_BYTES)
}

fn run_bounded_with(
    mut command: Command,
    timeout: Duration,
    max_output: usize,
) -> Result<ProcessOutput, String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("could not start the process: {error}"))?;

    let stdout = child.stdout.take().ok_or("process stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("process stderr unavailable")?;
    let stdout_reader = drain_bounded(stdout, max_output);
    let stderr_reader = drain_bounded(stderr, max_output);

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(format!("could not wait for the process: {error}")),
        }
    };

    let stdout = stdout_reader
        .join()
        .unwrap_or_else(|_| Ok(Vec::new()))
        .map_err(|error: String| error)?;
    let stderr = stderr_reader
        .join()
        .unwrap_or_else(|_| Ok(Vec::new()))
        .map_err(|error: String| error)?;

    let Some(status) = status else {
        return Err(format!(
            "the process did not finish within {}s",
            timeout.as_secs()
        ));
    };
    Ok(ProcessOutput {
        success: status.success(),
        stdout,
        stderr,
    })
}

/// Reads one pipe to EOF on a helper thread, refusing to buffer past the cap.
fn drain_bounded<R: Read + Send + 'static>(
    mut reader: R,
    max_output: usize,
) -> thread::JoinHandle<Result<Vec<u8>, String>> {
    thread::spawn(move || {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => return Ok(buffer),
                Ok(read) => {
                    if buffer.len() + read > max_output {
                        return Err(format!(
                            "the process produced more than {} bytes of output",
                            max_output
                        ));
                    }
                    buffer.extend_from_slice(&chunk[..read]);
                }
                Err(error) => return Err(format!("could not read process output: {error}")),
            }
        }
    })
}

fn git_bytes(workspace: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(workspace).args(args);
    let output = run_bounded(command).map_err(|error| format!("Could not run git: {error}"))?;
    if !output.success {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            format!("git {} failed", args.join(" "))
        } else {
            stderr
        });
    }
    Ok(output.stdout)
}

/// Requests the built-in theme palettes from the sidecar.
#[tauri::command]
pub async fn request_themes(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<String, String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .send(RpcCommand::GetThemes)
        .await
}

/// Stops the sidecar and releases the session.
#[tauri::command]
pub async fn stop_session(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: Option<String>,
) -> Result<(), String> {
    state
        .supervisor(window.label(), tab.as_deref())
        .stop()
        .await;
    Ok(())
}

/// Stops one tab's sidecar without touching its siblings.
#[tauri::command]
pub async fn stop_tab(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: String,
) -> Result<(), String> {
    state.stop_tab(window.label(), &tab).await;
    Ok(())
}

/// Closes the window after the webview confirmed nothing is lost.
///
/// `CloseRequested` is intercepted so the webview can warn about an active run
/// or unsaved buffers; this is the confirmed path that actually closes, and it
/// bypasses that interception on purpose.
#[tauri::command]
pub fn close_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .destroy()
        .map_err(|error| format!("could not close the window: {error}"))
}

/// Starts a PTY-backed shell for one tab.
#[tauri::command]
pub fn terminal_open(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: String,
    cwd: String,
    cols: u16,
    rows: u16,
    on_event: Channel<TerminalEvent>,
) -> Result<(), String> {
    let key = supervisor_key(window.label(), &tab);
    state
        .terminals
        .open(key, PathBuf::from(cwd), cols, rows, on_event)
}

/// Sends input to the tab's shell.
#[tauri::command]
pub fn terminal_write(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: String,
    data: String,
) -> Result<(), String> {
    let key = supervisor_key(window.label(), &tab);
    state.terminals.write(&key, &data)
}

/// Resizes the tab's PTY to the xterm viewport.
#[tauri::command]
pub fn terminal_resize(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let key = supervisor_key(window.label(), &tab);
    state.terminals.resize(&key, cols, rows)
}

/// Stops the tab's shell.
#[tauri::command]
pub fn terminal_close(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: String,
) -> Result<(), String> {
    let key = supervisor_key(window.label(), &tab);
    state.terminals.close_key(&key);
    Ok(())
}

/// Reports that the webview wrote output to the terminal, releasing the reader
/// thread's flow-control window.
#[tauri::command]
pub fn terminal_ack(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    tab: String,
    bytes: usize,
) -> Result<(), String> {
    let key = supervisor_key(window.label(), &tab);
    state.terminals.ack(&key, bytes);
    Ok(())
}

/// Resolves a file selected by the user, rejecting directories and missing
/// paths. Attachments may live outside the workspace only when the user chose
/// them with the native picker or dropped them on the window; rendering and
/// revealing agent output still go through [`resolve_workspace_file`].
fn resolve_attachment_file(
    workspace: &str,
    path: &str,
    grants: &AttachmentGrants,
) -> Result<PathBuf, String> {
    let root = PathBuf::from(workspace)
        .canonicalize()
        .map_err(|error| format!("workspace {workspace} is not accessible: {error}"))?;
    let candidate = PathBuf::from(path);
    let candidate = if candidate.is_absolute() {
        candidate
    } else {
        root.join(candidate)
    };
    let target = candidate
        .canonicalize()
        .map_err(|error| format!("{path} is not accessible: {error}"))?;
    if !target.is_file() {
        return Err(format!("{path} is not a file"));
    }
    if !target.starts_with(&root) && !grants.allows(&target) {
        return Err(format!(
            "{path} is outside the workspace and was not chosen with a file dialog or dropped on the window"
        ));
    }
    Ok(target)
}

/// Resolves a file inside the workspace, rejecting escapes and directories.
/// Resolves a workspace file or directory, keeping the path confined to the
/// workspace root. Used by actions that can target either a file or a folder
/// (such as opening in VS Code).
fn resolve_workspace_entry(workspace: &str, path: &str) -> Result<PathBuf, String> {
    let root = PathBuf::from(workspace)
        .canonicalize()
        .map_err(|error| format!("workspace {workspace} is not accessible: {error}"))?;
    let candidate = PathBuf::from(path);
    let candidate = if candidate.is_absolute() {
        candidate
    } else {
        root.join(candidate)
    };
    let target = candidate
        .canonicalize()
        .map_err(|error| format!("{path} is not accessible: {error}"))?;
    if !target.starts_with(&root) {
        return Err(format!("{path} is outside the workspace"));
    }
    if !target.is_file() && !target.is_dir() {
        return Err(format!("{path} is not a file or directory"));
    }
    Ok(target)
}

fn resolve_workspace_file(workspace: &str, path: &str) -> Result<PathBuf, String> {
    let root = PathBuf::from(workspace)
        .canonicalize()
        .map_err(|error| format!("workspace {workspace} is not accessible: {error}"))?;
    let candidate = PathBuf::from(path);
    let candidate = if candidate.is_absolute() {
        candidate
    } else {
        root.join(candidate)
    };
    let target = candidate
        .canonicalize()
        .map_err(|error| format!("{path} is not accessible: {error}"))?;
    if !target.starts_with(&root) {
        return Err(format!("{path} is outside the workspace"));
    }
    if !target.is_file() {
        return Err(format!("{path} is not a file"));
    }
    Ok(target)
}

/// Returns an image from the workspace as a data URL for the transcript.
#[tauri::command]
pub async fn read_workspace_image(
    workspace: String,
    path: String,
) -> Result<WorkspaceImage, String> {
    tauri::async_runtime::spawn_blocking(move || read_workspace_image_blocking(&workspace, &path))
        .await
        .map_err(|error| format!("image read failed: {error}"))?
}

fn read_workspace_image_blocking(workspace: &str, path: &str) -> Result<WorkspaceImage, String> {
    let target = resolve_workspace_file(workspace, path)?;
    let extension = target
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_lowercase)
        .ok_or_else(|| format!("{path} has no file extension"))?;
    if !matches!(
        extension.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg"
    ) {
        return Err(format!(
            "{path} is not a supported image (png, jpg, gif, webp, svg)"
        ));
    }
    let size = fs::metadata(&target)
        .map_err(|error| format!("could not inspect {path}: {error}"))?
        .len();
    if size > MAX_DISPLAY_IMAGE_BYTES {
        return Err(format!(
            "{path} is larger than {} MiB",
            MAX_DISPLAY_IMAGE_BYTES / (1024 * 1024)
        ));
    }
    let bytes = fs::read(&target).map_err(|error| format!("could not read {path}: {error}"))?;
    let mime_type = detect_image_mime(&bytes, &extension)
        .ok_or_else(|| format!("{path} does not look like a {extension} image"))?;
    let data_url = format!(
        "data:{mime_type};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    );
    Ok(WorkspaceImage {
        data_url,
        mime_type: mime_type.to_owned(),
        bytes: size,
    })
}

/// Detects the real image type and rejects extension/MIME mismatches.
fn detect_image_mime(bytes: &[u8], extension: &str) -> Option<&'static str> {
    let detected = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", extension == "png"))
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(("image/jpeg", matches!(extension, "jpg" | "jpeg")))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("image/gif", extension == "gif"))
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("image/webp", extension == "webp"))
    } else if extension == "svg" && looks_like_svg(bytes) {
        Some(("image/svg+xml", true))
    } else {
        None
    };
    detected.and_then(|(mime, matches)| matches.then_some(mime))
}

/// SVG is text; require a root `<svg` near the start of the document.
fn looks_like_svg(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(bytes);
    let head = text.chars().take(4096).collect::<String>().to_lowercase();
    head.contains("<svg")
}

/// Lists workspace files for the `@` mention picker.
#[tauri::command]
pub async fn list_workspace_files(workspace: String) -> Result<Vec<WorkspaceFile>, String> {
    tauri::async_runtime::spawn_blocking(move || list_workspace_files_blocking(&workspace))
        .await
        .map_err(|error| format!("workspace scan failed: {error}"))?
}

fn list_workspace_files_blocking(workspace: &str) -> Result<Vec<WorkspaceFile>, String> {
    let root = workspace_root(workspace)?;
    let mut builder = WalkBuilder::new(&root);
    builder
        .hidden(false)
        .follow_links(true)
        .require_git(false)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            !IGNORED_DIRS.contains(&name.as_ref()) && name != ".DS_Store"
        });
    let mut found = Vec::new();
    for entry in builder.build().flatten() {
        if found.len() >= MAX_WORKSPACE_FILES {
            break;
        }
        if entry.depth() == 0 {
            continue;
        }
        let path = entry.path();
        if entry.path_is_symlink() {
            let Ok(target) = path.canonicalize() else {
                continue;
            };
            if !target.starts_with(&root) {
                continue;
            }
        }
        let Ok(metadata) = fs::metadata(path) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let Ok(relative) = path.strip_prefix(&root) else {
            continue;
        };
        let relative = relative.to_string_lossy().replace('\\', "/");
        let name = entry.file_name().to_string_lossy().to_string();
        let dir = relative
            .rsplit_once('/')
            .map(|(parent, _)| parent.to_owned())
            .filter(|parent| !parent.is_empty())
            .unwrap_or_else(|| ".".to_owned());
        found.push(WorkspaceFile {
            path: relative,
            name,
            dir,
        });
    }
    found.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(found)
}

/// One immediate child of a workspace directory.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntry {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: u64,
}

/// A UTF-8 text file loaded into the in-app editor.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceText {
    pub path: String,
    pub content: String,
    pub bytes: u64,
    pub modified_ms: u64,
}

/// File metadata used to detect edits made outside the app.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStat {
    pub bytes: u64,
    pub modified_ms: u64,
}

fn workspace_root(workspace: &str) -> Result<PathBuf, String> {
    PathBuf::from(workspace)
        .canonicalize()
        .map_err(|error| format!("workspace {workspace} is not accessible: {error}"))
}

fn resolve_workspace_dir(root: &Path, path: &str) -> Result<PathBuf, String> {
    let candidate = if path.is_empty() {
        root.to_path_buf()
    } else {
        root.join(path)
    };
    let target = candidate
        .canonicalize()
        .map_err(|error| format!("{path} is not accessible: {error}"))?;
    if !target.starts_with(root) {
        return Err(format!("{path} is outside the workspace"));
    }
    if !target.is_dir() {
        return Err(format!("{path} is not a directory"));
    }
    Ok(target)
}

fn relative_workspace_path(root: &Path, path: &Path) -> Option<String> {
    path.strip_prefix(root)
        .ok()
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
}

fn modified_millis(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

/// Lists one directory level for the file explorer.
#[tauri::command]
pub async fn list_workspace_dir(
    workspace: String,
    path: String,
    show_ignored: Option<bool>,
) -> Result<Vec<WorkspaceEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        list_workspace_dir_blocking(&workspace, &path, show_ignored.unwrap_or(false))
    })
    .await
    .map_err(|error| format!("workspace scan failed: {error}"))?
}

fn list_workspace_dir_blocking(
    workspace: &str,
    path: &str,
    show_ignored: bool,
) -> Result<Vec<WorkspaceEntry>, String> {
    let root = workspace_root(workspace)?;
    let directory = resolve_workspace_dir(&root, path)?;
    let mut builder = WalkBuilder::new(&directory);
    builder
        .hidden(false)
        .follow_links(true)
        .parents(true)
        .max_depth(Some(1))
        .ignore(!show_ignored)
        .git_ignore(!show_ignored)
        .git_global(!show_ignored)
        .git_exclude(!show_ignored)
        .require_git(false)
        .filter_entry({
            let root = root.clone();
            move |entry| {
                if entry.depth() == 0 {
                    return true;
                }
                let name = entry.file_name().to_string_lossy();
                if IGNORED_DIRS.contains(&name.as_ref()) || name == ".DS_Store" {
                    return false;
                }
                if entry.path_is_symlink() {
                    let Ok(target) = entry.path().canonicalize() else {
                        return false;
                    };
                    if !target.starts_with(&root) {
                        return false;
                    }
                }
                true
            }
        });

    let mut entries = Vec::new();
    for entry in builder.build().flatten() {
        if entry.depth() == 0 {
            continue;
        }
        let child_path = entry.path();
        let Ok(metadata) = fs::metadata(child_path) else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(relative) = relative_workspace_path(&root, child_path) else {
            continue;
        };
        if metadata.is_dir() {
            entries.push(WorkspaceEntry {
                name,
                path: relative,
                kind: "dir".to_owned(),
                size: 0,
            });
        } else if metadata.is_file() {
            entries.push(WorkspaceEntry {
                name,
                path: relative,
                kind: "file".to_owned(),
                size: metadata.len(),
            });
        }
    }
    entries.sort_by(|left, right| {
        let left_dir = left.kind == "dir";
        let right_dir = right.kind == "dir";
        right_dir
            .cmp(&left_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(entries)
}

/// Reads a UTF-8 text file from the workspace.
#[tauri::command]
pub async fn read_workspace_text(workspace: String, path: String) -> Result<WorkspaceText, String> {
    tauri::async_runtime::spawn_blocking(move || read_workspace_text_blocking(&workspace, &path))
        .await
        .map_err(|error| format!("file read failed: {error}"))?
}

fn read_workspace_text_blocking(workspace: &str, path: &str) -> Result<WorkspaceText, String> {
    let target = resolve_workspace_file(workspace, path)?;
    let metadata =
        fs::metadata(&target).map_err(|error| format!("could not inspect {path}: {error}"))?;
    if metadata.len() > MAX_TEXT_FILE_BYTES {
        return Err(format!(
            "{path} is larger than {} MiB",
            MAX_TEXT_FILE_BYTES / (1024 * 1024)
        ));
    }
    let bytes = fs::read(&target).map_err(|error| format!("could not read {path}: {error}"))?;
    if bytes.iter().take(8192).any(|byte| *byte == 0) {
        return Err(format!("{path} looks like a binary file"));
    }
    let content =
        String::from_utf8(bytes).map_err(|_| format!("{path} is not valid UTF-8 text"))?;
    Ok(WorkspaceText {
        path: path.to_owned(),
        content,
        bytes: metadata.len(),
        modified_ms: modified_millis(&metadata),
    })
}

/// Saves a UTF-8 text file inside the workspace.
#[tauri::command]
pub async fn write_workspace_text(
    workspace: String,
    path: String,
    contents: String,
) -> Result<WorkspaceText, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_workspace_text_blocking(&workspace, &path, contents)
    })
    .await
    .map_err(|error| format!("file write failed: {error}"))?
}

fn write_workspace_text_blocking(
    workspace: &str,
    path: &str,
    contents: String,
) -> Result<WorkspaceText, String> {
    if contents.len() > MAX_TEXT_WRITE_BYTES {
        return Err(format!(
            "{path} is larger than {} MiB",
            MAX_TEXT_WRITE_BYTES / (1024 * 1024)
        ));
    }
    let target = resolve_workspace_file(workspace, path)?;
    let parent = target
        .parent()
        .ok_or_else(|| format!("{path} has no parent directory"))?;
    // Write beside the target and rename, so a failed save never truncates the
    // file the user already has on disk.
    let mut temp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("could not stage {path}: {error}"))?;
    temp.write_all(contents.as_bytes())
        .map_err(|error| format!("could not write {path}: {error}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|error| format!("could not flush {path}: {error}"))?;
    if let Ok(metadata) = fs::metadata(&target) {
        let _ = temp.as_file().set_permissions(metadata.permissions());
    }
    temp.persist(&target)
        .map_err(|error| format!("could not replace {path}: {error}"))?;
    read_workspace_text_blocking(workspace, path)
}

/// Returns metadata for a workspace file without reading its contents.
#[tauri::command]
pub async fn workspace_file_stat(workspace: String, path: String) -> Result<WorkspaceStat, String> {
    tauri::async_runtime::spawn_blocking(move || workspace_file_stat_blocking(&workspace, &path))
        .await
        .map_err(|error| format!("file probe failed: {error}"))?
}

fn workspace_file_stat_blocking(workspace: &str, path: &str) -> Result<WorkspaceStat, String> {
    let target = resolve_workspace_file(workspace, path)?;
    let metadata =
        fs::metadata(&target).map_err(|error| format!("could not inspect {path}: {error}"))?;
    Ok(WorkspaceStat {
        bytes: metadata.len(),
        modified_ms: modified_millis(&metadata),
    })
}

/// Returns the committed version of a file at HEAD, or `None` when the file is
/// untracked, absent from HEAD, or not readable text.
#[tauri::command]
pub async fn workspace_head_text(
    workspace: String,
    path: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || workspace_head_text_blocking(&workspace, &path))
        .await
        .map_err(|error| format!("HEAD read failed: {error}"))?
}

fn workspace_head_text_blocking(workspace: &str, path: &str) -> Result<Option<String>, String> {
    let root = workspace_root(workspace)?;
    let target = resolve_workspace_file(workspace, path)?;
    let Some(relative) = relative_workspace_path(&root, &target) else {
        return Ok(None);
    };
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(&root)
        .arg("show")
        .arg(format!("HEAD:{relative}"));
    let Ok(output) = run_bounded(command) else {
        return Ok(None);
    };
    if !output.success || output.stdout.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Ok(None);
    }
    if output.stdout.iter().take(8192).any(|byte| *byte == 0) {
        return Ok(None);
    }
    Ok(String::from_utf8(output.stdout).ok())
}

/// One file in the working tree or index.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub additions: u64,
    pub deletions: u64,
}

/// Lists changed files for the Changes pane.
#[tauri::command]
pub async fn workspace_changes(
    workspace: String,
    scope: String,
) -> Result<Vec<ChangedFile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = workspace_root(&workspace)?;
        read_workspace_changes(&root, scope == "staged")
    })
    .await
    .map_err(|error| format!("git status failed: {error}"))?
}

fn read_workspace_changes(workspace: &Path, staged: bool) -> Result<Vec<ChangedFile>, String> {
    let status_text =
        String::from_utf8_lossy(&git_bytes(workspace, &["status", "--porcelain=v1", "-z"])?)
            .into_owned();
    let stats = numstat(workspace, staged)?;
    let mut files = Vec::new();
    for (index, worktree, path) in parse_status(&status_text) {
        let included = if staged {
            index != ' ' && index != '?'
        } else {
            worktree != ' '
        };
        if !included {
            continue;
        }
        let code = if staged { index } else { worktree };
        let (additions, deletions) = if code == '?' {
            (untracked_line_count(workspace, &path), 0)
        } else {
            stats.get(&path).copied().unwrap_or((0, 0))
        };
        files.push(ChangedFile {
            path,
            status: status_label(code),
            staged,
            additions,
            deletions,
        });
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

fn status_label(code: char) -> String {
    match code {
        'M' => "M",
        'A' => "A",
        'D' => "D",
        'R' => "R",
        'C' => "C",
        'U' => "U",
        '?' => "?",
        '!' => "!",
        _ => "M",
    }
    .to_owned()
}

fn parse_status(output: &str) -> Vec<(char, char, String)> {
    let mut fields = output.split('\0');
    let mut entries = Vec::new();
    while let Some(entry) = fields.next() {
        if entry.is_empty() {
            continue;
        }
        let bytes = entry.as_bytes();
        if bytes.len() < 4 {
            continue;
        }
        let index = bytes[0] as char;
        let worktree = bytes[1] as char;
        let path = entry[3..].to_owned();
        if matches!(index, 'R' | 'C') || matches!(worktree, 'R' | 'C') {
            // `-z` puts the original path in the following NUL-terminated field.
            let _ = fields.next();
        }
        entries.push((index, worktree, path));
    }
    entries
}

fn numstat(workspace: &Path, staged: bool) -> Result<HashMap<String, (u64, u64)>, String> {
    let args = if staged {
        vec!["diff", "--cached", "--numstat", "-z"]
    } else {
        vec!["diff", "--numstat", "-z"]
    };
    let text = String::from_utf8_lossy(&git_bytes(workspace, &args)?).into_owned();
    let mut stats = HashMap::new();
    let mut fields = text.split('\0');
    while let Some(field) = fields.next() {
        if field.is_empty() {
            continue;
        }
        let parts = field.splitn(3, '\t').collect::<Vec<_>>();
        if parts.len() < 3 {
            continue;
        }
        let additions = parts[0].parse::<u64>().unwrap_or(0);
        let deletions = parts[1].parse::<u64>().unwrap_or(0);
        if parts[2].is_empty() {
            // Renames encode the old and new paths in the next two fields.
            let _old = fields.next();
            if let Some(new) = fields.next() {
                if !new.is_empty() {
                    stats.insert(new.to_owned(), (additions, deletions));
                }
            }
        } else {
            stats.insert(parts[2].to_owned(), (additions, deletions));
        }
    }
    Ok(stats)
}

fn untracked_line_count(workspace: &Path, path: &str) -> u64 {
    let full = workspace.join(path);
    let Ok(metadata) = fs::metadata(&full) else {
        return 0;
    };
    if metadata.len() > 1024 * 1024 {
        return 0;
    }
    let Ok(bytes) = fs::read(&full) else {
        return 0;
    };
    if bytes.iter().take(8192).any(|byte| *byte == 0) {
        return 0;
    }
    let newlines = bytes.iter().filter(|byte| **byte == b'\n').count() as u64;
    if bytes.last().is_some_and(|byte| *byte != b'\n') {
        newlines + 1
    } else {
        newlines
    }
}

/// Returns one file's unified diff for the Changes pane.
#[tauri::command]
pub async fn workspace_diff(
    workspace: String,
    path: String,
    scope: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = workspace_root(&workspace)?;
        read_workspace_diff(&root, &path, scope == "staged")
    })
    .await
    .map_err(|error| format!("git diff failed: {error}"))?
}

fn read_workspace_diff(workspace: &Path, path: &str, staged: bool) -> Result<String, String> {
    if path.is_empty() || path.starts_with('-') {
        return Err("Enter a valid file path.".to_owned());
    }
    let status = String::from_utf8_lossy(&git_bytes(
        workspace,
        &["status", "--porcelain=v1", "-z", "--", path],
    )?)
    .into_owned();
    let entries = parse_status(&status);
    let untracked = entries
        .iter()
        .any(|(index, worktree, _)| *index == '?' && *worktree == '?');
    if untracked && !staged {
        return synthesize_untracked_diff(workspace, path);
    }
    let mut args = vec!["diff", "-U3"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(path);
    let patch = String::from_utf8_lossy(&git_bytes(workspace, &args)?).into_owned();
    if patch.trim().is_empty() {
        return Err("No diff is available for this file.".to_owned());
    }
    Ok(patch)
}

fn synthesize_untracked_diff(workspace: &Path, path: &str) -> Result<String, String> {
    let full = workspace.join(path);
    let bytes = fs::read(&full).map_err(|error| format!("could not read {path}: {error}"))?;
    if bytes.len() > MAX_TEXT_FILE_BYTES as usize {
        return Err(format!(
            "{path} is larger than {} MiB",
            MAX_TEXT_FILE_BYTES / (1024 * 1024)
        ));
    }
    if bytes.iter().take(8192).any(|byte| *byte == 0) {
        return Err(format!("{path} looks like a binary file"));
    }
    let text = String::from_utf8(bytes).map_err(|_| format!("{path} is not valid UTF-8 text"))?;
    let lines = text.lines().collect::<Vec<_>>();
    let mut patch = format!("--- /dev/null\n+++ b/{path}\n");
    if lines.is_empty() {
        patch.push_str("@@ -0,0 +0,0 @@\n");
        return Ok(patch);
    }
    patch.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
    for line in lines {
        patch.push('+');
        patch.push_str(line);
        patch.push('\n');
    }
    Ok(patch)
}

/// Reveals a workspace file in the platform file manager.
///
/// The path is canonicalized and must stay inside the workspace root; the
/// webview never gets to hand the shell arbitrary arguments.
#[tauri::command]
pub async fn reveal_path(workspace: String, path: String) -> Result<(), String> {
    let root = PathBuf::from(&workspace)
        .canonicalize()
        .map_err(|error| format!("workspace {workspace} is not accessible: {error}"))?;
    let candidate = PathBuf::from(&path);
    let candidate = if candidate.is_absolute() {
        candidate
    } else {
        root.join(candidate)
    };
    let target = candidate
        .canonicalize()
        .map_err(|error| format!("{path} is not accessible: {error}"))?;
    if !target.starts_with(&root) {
        return Err(format!("{path} is outside the workspace"));
    }

    let mut command = reveal_command(&target);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("could not reveal {}: {error}", target.display()))?;
    Ok(())
}

fn reveal_command(target: &Path) -> Command {
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("open");
        command.arg("-R").arg(target);
        command
    }
    #[cfg(target_os = "windows")]
    {
        let mut command = Command::new("explorer");
        command.arg(format!("/select,{}", target.display()));
        command
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let mut command = Command::new("xdg-open");
        command.arg(target.parent().unwrap_or(target));
        command
    }
}

/// Whether an optional external editor is available.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorStatus {
    pub vscode: bool,
    pub vscode_path: Option<String>,
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&paths) {
        let candidate = directory.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Candidate VS Code CLI locations. A packaged macOS app does not inherit the
/// shell PATH, so the well-known install locations matter.
fn vscode_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if cfg!(windows) {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join("Programs/Microsoft VS Code/bin/code.cmd"));
        }
        return candidates;
    }

    candidates.push(PathBuf::from("/usr/local/bin/code"));
    candidates.push(PathBuf::from("/opt/homebrew/bin/code"));
    candidates.push(PathBuf::from("/usr/bin/code"));
    candidates.push(PathBuf::from("/snap/bin/code"));
    candidates.push(PathBuf::from(
        "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
    ));
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        candidates.push(home.join(".local/bin/code"));
        candidates
            .push(home.join("Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"));
    }
    candidates
}

/// Resolves the `code` CLI, preferring an explicit override.
fn vscode_cli() -> Option<PathBuf> {
    if let Some(value) = std::env::var_os("CODIE_VSCODE_BIN") {
        let candidate = PathBuf::from(value);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let name = if cfg!(windows) { "code.cmd" } else { "code" };
    if let Some(found) = find_on_path(name) {
        return Some(found);
    }
    vscode_candidates()
        .into_iter()
        .find(|candidate| candidate.is_file())
}

fn vscode_arguments(target: &Path, line: Option<u32>) -> Vec<std::ffi::OsString> {
    let mut arguments = vec![std::ffi::OsString::from("--reuse-window")];
    if let Some(line) = line {
        arguments.push(std::ffi::OsString::from("-g"));
        arguments.push(std::ffi::OsString::from(format!(
            "{}:{line}",
            target.display()
        )));
    } else {
        arguments.push(target.as_os_str().to_owned());
    }
    arguments
}

/// Reports whether VS Code can be launched, so the UI can hide the action.
#[tauri::command]
pub fn editor_status() -> EditorStatus {
    let cli = vscode_cli();
    EditorStatus {
        vscode: cli.is_some(),
        vscode_path: cli.map(|path| path.display().to_string()),
    }
}

/// Opens a workspace file in VS Code, optionally at a line.
#[tauri::command]
pub async fn open_in_editor(
    workspace: String,
    path: String,
    line: Option<u32>,
) -> Result<(), String> {
    let target = resolve_workspace_entry(&workspace, &path)?;
    if let Some(cli) = vscode_cli() {
        #[cfg(windows)]
        let mut command = if cli
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|extension| {
                extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
            }) {
            let mut command = Command::new("cmd");
            command.arg("/C").arg(&cli);
            command
        } else {
            Command::new(&cli)
        };
        #[cfg(not(windows))]
        let mut command = Command::new(&cli);
        command.args(vscode_arguments(&target, line));
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("could not open {path} in VS Code: {error}"))?;
        return Ok(());
    }

    // A macOS user can have the app without the command-line helper; open the
    // file with the bundle instead of failing. Line jumps need the CLI.
    #[cfg(target_os = "macos")]
    {
        let bundled = Path::new("/Applications/Visual Studio Code.app").exists()
            || std::env::var_os("HOME")
                .map(|home| {
                    PathBuf::from(home)
                        .join("Applications/Visual Studio Code.app")
                        .exists()
                })
                .unwrap_or(false);
        if bundled {
            let mut command = Command::new("open");
            command
                .args(["-b", "com.microsoft.VSCode"])
                .arg(&target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|error| format!("could not open {path} in VS Code: {error}"))?;
            return Ok(());
        }
    }

    Err(
        "Visual Studio Code was not found. Install it, or run \"Shell Command: Install 'code' command in PATH\" from the command palette."
            .to_owned(),
    )
}

/// Opens a workspace file in the platform's default handler.
#[tauri::command]
pub async fn open_path(workspace: String, path: String) -> Result<(), String> {
    let target = resolve_workspace_file(&workspace, &path)?;

    #[cfg(windows)]
    reject_cmd_metacharacters(&target.to_string_lossy())?;

    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("cmd");
        command.args(["/C", "start", ""]);
        command
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = Command::new("xdg-open");

    command
        .arg(&target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("could not open {}: {error}", target.display()))?;
    Ok(())
}

/// Asks the user where to save a report and writes it there.
///
/// The destination comes from the native save dialog, never from the webview, so
/// this cannot write to an arbitrary path.
#[tauri::command]
pub async fn save_text_report(
    app: AppHandle,
    title: String,
    file_name: String,
    contents: String,
) -> Result<Option<String>, String> {
    if contents.len() > MAX_TEXT_WRITE_BYTES {
        return Err(format!(
            "report is larger than {} MiB",
            MAX_TEXT_WRITE_BYTES / (1024 * 1024)
        ));
    }
    let Some(target) = pick_save_path(&app, &title, &file_name, None).await? else {
        return Ok(None);
    };
    fs::write(&target, contents)
        .map_err(|error| format!("cannot write {}: {error}", target.display()))?;
    Ok(Some(target.display().to_string()))
}

/// Opens the native print dialog for the calling window.
///
/// The webview renders a print-only copy of the chat behind `@media print`, so
/// the dialog sees just the transcript rather than the app chrome.
#[tauri::command]
pub fn print_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .print()
        .map_err(|error| format!("could not open the print dialog: {error}"))
}

/// Opens an allowlisted external URL in the default browser.
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), String> {
    let allowed = ["http://", "https://", "mailto:"]
        .iter()
        .any(|scheme| url.starts_with(scheme));
    if !allowed {
        return Err("only http, https, and mailto links can be opened".to_owned());
    }
    if url.chars().any(char::is_control) {
        return Err("this link cannot be opened".to_owned());
    }

    // `cmd /C start` re-parses its command line, and a URL legitimately contains
    // `&` and `?`, so Windows goes through a launcher that takes the URL as a
    // plain argument instead.
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("rundll32.exe");
        command.args(["url.dll,FileProtocolHandler"]);
        command
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = Command::new("xdg-open");

    command
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("could not open {url}: {error}"))?;
    Ok(())
}

/// `cmd.exe` parses its own command line, so `&`, `|`, and friends inside an
/// argument run as commands. Rust's argument quoting does not escape them, so
/// anything routed through `cmd` is rejected rather than escaped.
#[cfg(windows)]
fn reject_cmd_metacharacters(value: &str) -> Result<(), String> {
    const UNSAFE: &[char] = &['&', '|', '^', '<', '>', '(', ')', '"', '%', '!', '\n', '\r'];
    if value.chars().any(|character| UNSAFE.contains(&character)) {
        return Err("this path cannot be opened safely on Windows".to_owned());
    }
    Ok(())
}

/// Binary, configuration, and credential locations for onboarding/settings.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryStatus {
    pub found: bool,
    pub path: Option<String>,
    pub source: Option<String>,
    pub version: Option<String>,
    pub config_path: String,
    pub config_exists: bool,
    pub auth_path: String,
    pub auth_exists: bool,
}

/// Inspects the CLI binary and the default config/auth paths.
#[tauri::command]
pub async fn binary_status(app: AppHandle) -> Result<BinaryStatus, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("could not resolve the home directory: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || inspect_binary(&home))
        .await
        .map_err(|error| format!("binary inspection failed: {error}"))
}

fn inspect_binary(home: &Path) -> BinaryStatus {
    let data_dir = std::env::var_os("CODIE_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share").join("codie"));
    let config_path = config_path(home);
    let auth_path = data_dir.join("auth.json");

    match bridge::resolve_binary_source() {
        Ok((path, source)) => {
            let mut command = Command::new(&path);
            command.arg("--version");
            let version = run_bounded(command)
                .ok()
                .filter(|output| output.success)
                .and_then(|output| String::from_utf8(output.stdout).ok())
                .map(|text| text.trim().to_owned())
                .filter(|text| !text.is_empty());
            BinaryStatus {
                found: true,
                path: Some(path.display().to_string()),
                source: Some(source.to_owned()),
                version,
                config_exists: config_path.is_file(),
                auth_exists: auth_path.is_file(),
                config_path: config_path.display().to_string(),
                auth_path: auth_path.display().to_string(),
            }
        }
        Err(_) => BinaryStatus {
            found: false,
            path: None,
            source: None,
            version: None,
            config_exists: config_path.is_file(),
            auth_exists: auth_path.is_file(),
            config_path: config_path.display().to_string(),
            auth_path: auth_path.display().to_string(),
        },
    }
}

/// One extension manifest found on disk (read-only).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
    pub name: String,
    pub version: String,
    pub description: String,
    pub path: String,
    /// `user` for the config directory, `project` for the workspace.
    pub source: String,
}

#[derive(Debug, Deserialize)]
struct ExtensionManifest {
    name: String,
    version: String,
    #[serde(default)]
    description: String,
}

/// Lists extension manifests for the user and project directories.
#[tauri::command]
pub async fn list_extensions(
    app: AppHandle,
    workspace: String,
) -> Result<Vec<ExtensionInfo>, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("could not resolve the home directory: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || scan_extensions(&home, Path::new(&workspace)))
        .await
        .map_err(|error| format!("extension scan failed: {error}"))
}

fn scan_extensions(home: &Path, workspace: &Path) -> Vec<ExtensionInfo> {
    let config_dir = std::env::var_os("CODIE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config").join("codie"));
    let mut found = Vec::new();
    scan_extension_root(&config_dir.join("extensions"), "user", &mut found);
    scan_extension_root(
        &workspace.join(".codie").join("extensions"),
        "project",
        &mut found,
    );
    found.sort_by(|left, right| left.name.cmp(&right.name));
    found
}

fn scan_extension_root(root: &Path, source: &str, found: &mut Vec<ExtensionInfo>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut paths = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    paths.sort();
    for path in paths {
        let manifest = if path.is_dir() {
            path.join("codie.toml")
        } else if path.file_name().and_then(|name| name.to_str()) == Some("codie.toml") {
            path
        } else {
            continue;
        };
        let Ok(contents) = fs::read_to_string(&manifest) else {
            continue;
        };
        let Ok(parsed) = toml::from_str::<ExtensionManifest>(&contents) else {
            continue;
        };
        found.push(ExtensionInfo {
            name: parsed.name,
            version: parsed.version,
            description: parsed.description,
            path: manifest.display().to_string(),
            source: source.to_owned(),
        });
    }
}

/// The `config.toml` the CLI reads, resolved from the environment or the home
/// directory rather than from a webview-supplied path.
fn config_path(home: &Path) -> PathBuf {
    std::env::var_os("CODIE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config").join("codie"))
        .join("config.toml")
}

/// Opens `config.toml` in the default editor.
#[tauri::command]
pub async fn open_config_file(app: AppHandle) -> Result<(), String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("could not resolve the home directory: {error}"))?;
    let path = config_path(&home)
        .canonicalize()
        .map_err(|error| format!("config.toml is not accessible: {error}"))?;
    if !path.is_file() {
        return Err(format!("{} does not exist", path.display()));
    }

    #[cfg(windows)]
    reject_cmd_metacharacters(&path.to_string_lossy())?;

    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("cmd");
        command.args(["/C", "start", ""]);
        command
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = Command::new("xdg-open");

    command
        .arg(&path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("could not open {}: {error}", path.display()))?;
    Ok(())
}

/// One entry from `codie models --json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelEntry {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub api: String,
    pub context_window: u64,
    pub max_output_tokens: u64,
    pub reasoning: bool,
    pub cost: ModelCost,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelCost {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

/// Lists the full bundled model catalog for the settings picker.
#[tauri::command]
pub async fn list_models() -> Result<Vec<ModelEntry>, String> {
    tauri::async_runtime::spawn_blocking(list_models_blocking)
        .await
        .map_err(|error| format!("model listing failed: {error}"))?
}

fn list_models_blocking() -> Result<Vec<ModelEntry>, String> {
    let binary = resolve_cli()?;
    let mut command = Command::new(&binary);
    command.args(["models", "--json"]);
    let output = run_bounded(command)
        .map_err(|error| format!("could not run {}: {error}", binary.display()))?;
    if !output.success {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("codie models failed: {}", stderr.trim()));
    }
    serde_json::from_slice::<Vec<ModelEntry>>(&output.stdout)
        .map_err(|error| format!("invalid model catalog: {error}"))
}

/// The persisted values that only change after a sidecar restart.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredConfig {
    pub exists: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub extensions_disabled: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct StoredConfigFile {
    default_provider: Option<String>,
    default_model: Option<String>,
    base_url: Option<String>,
    #[serde(default)]
    extensions: Option<StoredExtensions>,
}

#[derive(Debug, Deserialize)]
struct StoredExtensions {
    #[serde(default)]
    disabled: Option<Vec<String>>,
}

/// Reads the persisted provider/model/base-url values from `config.toml`.
///
/// `get_config` reports the running sidecar's values; these four keys only
/// change after a restart, so settings reads them from disk instead. The path is
/// resolved here so the webview cannot point this at another file.
#[tauri::command]
pub async fn read_stored_config(app: AppHandle) -> Result<StoredConfig, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("could not resolve the home directory: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || read_stored_config_file(&config_path(&home)))
        .await
        .map_err(|error| format!("reading config.toml failed: {error}"))?
}

fn read_stored_config_file(path: &Path) -> Result<StoredConfig, String> {
    if path.file_name().and_then(|name| name.to_str()) != Some("config.toml") {
        return Err("only config.toml can be read from settings".to_owned());
    }
    if !path.is_file() {
        return Ok(StoredConfig::default());
    }
    let contents = fs::read_to_string(path)
        .map_err(|error| format!("could not read {}: {error}", path.display()))?;
    let parsed: StoredConfigFile = toml::from_str(&contents)
        .map_err(|error| format!("invalid {}: {error}", path.display()))?;
    Ok(StoredConfig {
        exists: true,
        provider: parsed.default_provider,
        model: parsed.default_model,
        base_url: parsed.base_url,
        extensions_disabled: parsed.extensions.and_then(|extensions| extensions.disabled),
    })
}

/// One session reported by `codie sessions list --json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    /// Session identifier.
    pub id: String,
    /// User-provided name, when one was set.
    pub name: Option<String>,
    /// Recorded working directory.
    pub cwd: String,
    /// Session file path.
    pub path: String,
    /// Creation timestamp from the session header.
    #[serde(alias = "created_at")]
    pub created_at: String,
    /// Last modification time of the session file, milliseconds since the Unix
    /// epoch. Older payloads omit it, so it defaults to zero.
    #[serde(default, alias = "updated_at")]
    pub updated_at: u64,
    /// Number of persisted messages.
    pub messages: u64,
    /// Parent session for forks and clones.
    #[serde(alias = "parent_session")]
    pub parent_session: Option<String>,
    /// First user prompt, used as a display title when unnamed.
    #[serde(default, alias = "first_user")]
    pub first_user: Option<String>,
    /// Most recent user prompt.
    #[serde(default, alias = "last_user")]
    pub last_user: Option<String>,
}

/// Lists sessions for the given workspaces, newest first.
#[tauri::command]
pub async fn list_sessions(workspaces: Vec<String>) -> Result<Vec<SessionSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || list_sessions_blocking(&workspaces))
        .await
        .map_err(|error| format!("session listing failed: {error}"))?
}

fn list_sessions_blocking(workspaces: &[String]) -> Result<Vec<SessionSummary>, String> {
    let targets = if workspaces.is_empty() {
        vec![std::env::current_dir()
            .map_err(|error| format!("could not resolve the current directory: {error}"))?
            .display()
            .to_string()]
    } else {
        workspaces.to_vec()
    };

    let mut summaries = Vec::new();
    let mut seen = HashSet::new();
    let mut failure = None;
    for workspace in targets {
        match read_session_summaries(&workspace) {
            Ok(found) => {
                for summary in found {
                    if seen.insert(summary.id.clone()) {
                        summaries.push(summary);
                    }
                }
            }
            Err(error) => failure = Some(error),
        }
    }

    if summaries.is_empty() {
        if let Some(error) = failure {
            return Err(error);
        }
    }
    summaries.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| right.created_at.cmp(&left.created_at))
    });
    tracing::info!(
        sessions = summaries.len(),
        "listed sessions for the desktop sidebar"
    );
    Ok(summaries)
}

/// Resolves the CLI used for model listing. The sidecar override may point at a
/// fixture, so session inspection gets its own override and otherwise falls
/// back to the sidecar resolver.
fn resolve_cli() -> Result<PathBuf, String> {
    if let Some(value) = std::env::var_os("CODIE_DESKTOP_CLI") {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "CODIE_DESKTOP_CLI points at {}, which is not a file",
            path.display()
        ));
    }
    bridge::resolve_binary()
}

/// Reads session summaries straight from the session store.
///
/// This used to spawn `codie sessions list --json` once per workspace, which
/// paid a process start and a full rescan every time the sidebar refreshed. The
/// bridge already links `codie-session`, so it reads the same index the CLI and
/// TUI use.
fn read_session_summaries(workspace: &str) -> Result<Vec<SessionSummary>, String> {
    let cwd = normalize_workspace(Path::new(workspace));
    let session_dir = session_dir_for(&cwd);
    let found = codie_session::Session::list_for_cwd(&cwd, &session_dir)
        .map_err(|error| format!("could not list sessions in {}: {error}", cwd.display()))?;

    Ok(found
        .into_iter()
        // Starting a session writes the system prompt before the first user
        // prompt; those abandoned files have nothing to resume and used to
        // clutter the sidebar.
        .filter(|summary| summary.message_count > 1 || summary.first_user.is_some())
        .map(|summary| SessionSummary {
            id: summary.id,
            name: summary.name,
            cwd: summary.cwd,
            path: summary.path.display().to_string(),
            created_at: summary.created_at,
            updated_at: u64::try_from(
                summary
                    .updated_at
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_millis())
                    .unwrap_or(0),
            )
            .unwrap_or(u64::MAX),
            messages: u64::try_from(summary.message_count).unwrap_or(u64::MAX),
            parent_session: summary.parent_session,
            first_user: summary.first_user,
            last_user: summary.last_user,
        })
        .collect())
}

/// Canonicalizes a workspace and strips the Windows verbatim prefix, matching
/// the CLI before it derives a session directory key.
fn normalize_workspace(workspace: &Path) -> PathBuf {
    let canonical = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let text = canonical.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        canonical
    }
}

/// Returns the directory holding the sessions for one workspace.
fn session_dir_for(cwd: &Path) -> PathBuf {
    let key = codie_session::session_dir_key(&cwd.to_string_lossy());
    session_root().join(format!("--{key}--"))
}

/// Root of the session tree: `$CODIE_SESSION_DIR`, then `$CODIE_DATA_DIR`, then
/// the CLI default under the home directory.
fn session_root() -> PathBuf {
    if let Some(value) = std::env::var_os("CODIE_SESSION_DIR") {
        return PathBuf::from(value);
    }
    let data_dir = std::env::var_os("CODIE_DATA_DIR").map_or_else(default_data_dir, PathBuf::from);
    data_dir.join("sessions")
}

fn default_data_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(
            || PathBuf::from("."),
            |home| {
                PathBuf::from(home)
                    .join(".local")
                    .join("share")
                    .join("codie")
            },
        )
}

/// Renames a session by appending a `session_info` entry to its file.
#[tauri::command]
pub async fn rename_session(path: String, name: String) -> Result<(), String> {
    let name = name.trim().to_owned();
    if name.is_empty() {
        return Err("session name is empty".to_owned());
    }
    if name.chars().count() > 100 {
        return Err("session name is longer than 100 characters".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || {
        rename_session_file(Path::new(&path), &name, &session_root())
    })
    .await
    .map_err(|error| format!("renaming failed: {error}"))?
}

fn rename_session_file(path: &Path, name: &str, session_root: &Path) -> Result<(), String> {
    let path = resolve_session_file_in(path, session_root)?;
    let mut session = codie_session::Session::open(&path)
        .map_err(|error| format!("could not open {}: {error}", path.display()))?;
    session
        .set_name(name)
        .map_err(|error| format!("could not rename {}: {error}", path.display()))
}

/// Asks the user where to export a session and writes the HTML transcript there.
///
/// The destination comes from the native save dialog and the source must live in
/// the session store, so neither end of this command is an arbitrary path.
#[tauri::command]
pub async fn export_session(
    app: AppHandle,
    path: String,
    file_name: String,
) -> Result<Option<String>, String> {
    let Some(output) = pick_save_path(
        &app,
        "Export session",
        &file_name,
        Some(("HTML", &["html"])),
    )
    .await?
    else {
        return Ok(None);
    };
    let destination = output.clone();
    tauri::async_runtime::spawn_blocking(move || {
        export_session_file(Path::new(&path), &destination, &session_root())
    })
    .await
    .map_err(|error| format!("export failed: {error}"))??;
    Ok(Some(output.display().to_string()))
}

fn export_session_file(path: &Path, output: &Path, session_root: &Path) -> Result<(), String> {
    let path = resolve_session_file_in(path, session_root)?;
    let session = codie_session::Session::open(&path)
        .map_err(|error| format!("could not open {}: {error}", path.display()))?;
    let file = fs::File::create(output)
        .map_err(|error| format!("could not create {}: {error}", output.display()))?;
    let mut writer = BufWriter::new(file);
    session
        .export_html(&mut writer)
        .map_err(|error| format!("could not export {}: {error}", path.display()))?;
    writer
        .flush()
        .map_err(|error| format!("could not write {}: {error}", output.display()))
}

/// Deletes one session file.
///
/// The path must be a JSONL session inside `.../sessions/<--key-->/` so the
/// webview cannot turn this command into arbitrary file deletion.
#[tauri::command]
pub async fn delete_session(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_session_file(Path::new(&path), &session_root())
    })
    .await
    .map_err(|error| format!("deleting failed: {error}"))?
}

fn delete_session_file(path: &Path, session_root: &Path) -> Result<(), String> {
    let canonical = resolve_session_file_in(path, session_root)?;
    // Opening validates the file really is a session before it is removed.
    codie_session::Session::open(&canonical)
        .map_err(|error| format!("could not open {}: {error}", canonical.display()))?;
    fs::remove_file(&canonical)
        .map_err(|error| format!("could not delete {}: {error}", canonical.display()))
}

/// Resolves a session file inside the codie session store.
///
/// Rename, export, and delete all take their path from the webview, so they
/// share one check that keeps them from reaching arbitrary `.jsonl` files.
fn resolve_session_file_in(path: &Path, session_root: &Path) -> Result<PathBuf, String> {
    ensure_session_file(path)?;
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("could not resolve {}: {error}", path.display()))?;
    let root = fs::canonicalize(session_root)
        .map_err(|error| format!("could not resolve {}: {error}", session_root.display()))?;
    let directory = canonical
        .parent()
        .ok_or_else(|| format!("{} has no parent directory", canonical.display()))?;
    let directory_name = directory
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    if directory.parent() != Some(root.as_path())
        || !(directory_name.starts_with("--") && directory_name.ends_with("--"))
    {
        return Err(format!(
            "refusing to touch {} outside the codie session store",
            canonical.display()
        ));
    }
    Ok(canonical)
}

fn ensure_session_file(path: &Path) -> Result<(), String> {
    if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
        return Err(format!("{} is not a session file", path.display()));
    }
    if !path.is_file() {
        return Err(format!("{} does not exist", path.display()));
    }
    Ok(())
}

/// In development the process starts in `desktop-app` or `src-tauri`; prefer
/// the repository root so the first run points at something meaningful.
fn default_workspace(home: &Path) -> PathBuf {
    if let Some(value) = std::env::var_os("CODIE_DESKTOP_WORKSPACE") {
        let path = PathBuf::from(value);
        if path.is_dir() {
            return path;
        }
    }

    let cwd = std::env::current_dir().unwrap_or_else(|_| home.to_path_buf());
    // LaunchServices starts packaged apps with `/` as the working directory.
    // The filesystem root is never a useful workspace, so fall back to home.
    if cwd.parent().is_none() {
        return home.to_path_buf();
    }
    let inside_desktop = cwd
        .components()
        .any(|component| component.as_os_str() == "desktop-app");
    if inside_desktop {
        for ancestor in cwd.ancestors() {
            if ancestor.join(".git").exists() {
                return ancestor.to_path_buf();
            }
        }
    }
    cwd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_appends_a_session_info_entry() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path().join("sessions");
        let (_, path) = session_store_fixture(directory.path(), "--Users-me-project--");

        rename_session_file(&path, "after rename", &root).expect("rename");
        let reopened = codie_session::Session::open(&path).expect("reopen");
        assert_eq!(reopened.name(), Some("after rename"));
    }

    #[test]
    fn export_writes_a_standalone_html_file() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path().join("sessions");
        let (_, path) = session_store_fixture(directory.path(), "--Users-me-project--");
        let output = directory.path().join("session.html");

        export_session_file(&path, &output, &root).expect("export");
        let html = std::fs::read_to_string(&output).expect("read html");
        assert!(html.contains("<!doctype html>"), "{html}");
        assert!(html.contains("hello"), "{html}");
    }

    #[test]
    fn refuses_to_rename_or_export_outside_the_session_store() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path().join("sessions");
        let (_, path) = session_store_fixture(directory.path(), "--Users-me-project--");
        std::fs::create_dir_all(directory.path().join("moved")).expect("dir");
        let moved = directory
            .path()
            .join("moved")
            .join(path.file_name().expect("file name"));
        std::fs::rename(&path, &moved).expect("move");

        assert!(rename_session_file(&moved, "nope", &root).is_err());
        assert!(
            export_session_file(&moved, &directory.path().join("out.html"), &root).is_err(),
            "export must not read a session outside the store"
        );
        assert!(moved.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_hung_helper_process_is_killed_at_the_deadline() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 30"]);
        let error = run_bounded_with(
            command,
            Duration::from_millis(300),
            MAX_PROCESS_OUTPUT_BYTES,
        )
        .expect_err("a hung process must not block forever");
        assert!(error.contains("did not finish"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn runaway_helper_output_is_refused() {
        let mut command = Command::new("sh");
        command.args(["-c", "yes codie"]);
        let error = run_bounded_with(command, Duration::from_secs(10), 64 * 1024)
            .expect_err("unbounded output must not be buffered");
        assert!(error.contains("produced more than"), "{error}");
    }

    #[test]
    fn a_finished_helper_process_reports_its_output() {
        let mut command = Command::new("git");
        command.arg("--version");
        let output = run_bounded_with(command, Duration::from_secs(10), MAX_PROCESS_OUTPUT_BYTES)
            .expect("git runs");
        assert!(output.success);
        assert!(
            String::from_utf8_lossy(&output.stdout).contains("git version"),
            "{:?}",
            String::from_utf8_lossy(&output.stdout)
        );
    }

    #[test]
    fn rejects_paths_that_are_not_session_files() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("session.json");
        std::fs::write(&path, "{}").expect("write");
        assert!(rename_session_file(&path, "nope", &directory.path().join("sessions")).is_err());
    }

    fn session_store_fixture(directory: &Path, key: &str) -> (PathBuf, PathBuf) {
        let session_dir = directory.join("sessions").join(key);
        std::fs::create_dir_all(&session_dir).expect("session dir");
        let mut session =
            codie_session::Session::create(directory, &session_dir).expect("create session");
        session
            .append_message(&codie_core::Message::user("hello"))
            .expect("append a message");
        (session_dir, session.path().to_path_buf())
    }

    #[test]
    fn deletes_a_session_inside_the_session_store() {
        let directory = tempfile::tempdir().expect("temp dir");
        let (_, path) = session_store_fixture(directory.path(), "--Users-me-project--");

        delete_session_file(&path, &directory.path().join("sessions")).expect("delete");
        assert!(!path.exists());
    }

    #[test]
    fn refuses_to_delete_outside_the_session_store() {
        let directory = tempfile::tempdir().expect("temp dir");
        let (_, path) = session_store_fixture(directory.path(), "--Users-me-project--");
        std::fs::create_dir_all(directory.path().join("moved")).expect("dir");
        let moved = directory
            .path()
            .join("moved")
            .join(path.file_name().expect("file name"));
        std::fs::rename(&path, &moved).expect("move");
        assert!(delete_session_file(&moved, &directory.path().join("sessions")).is_err());
        assert!(moved.exists());
    }

    #[test]
    fn refuses_to_delete_a_directory_key_that_is_not_a_session_key() {
        let directory = tempfile::tempdir().expect("temp dir");
        let (_, path) = session_store_fixture(directory.path(), "Users-me-project");
        assert!(delete_session_file(&path, &directory.path().join("sessions")).is_err());
        assert!(path.exists());
    }

    #[test]
    fn refuses_to_delete_a_json_file_that_is_not_a_session() {
        let directory = tempfile::tempdir().expect("temp dir");
        let session_dir = directory
            .path()
            .join("sessions")
            .join("--Users-me-project--");
        std::fs::create_dir_all(&session_dir).expect("session dir");
        let path = session_dir.join("not-a-session.jsonl");
        std::fs::write(&path, "{}").expect("write");
        assert!(delete_session_file(&path, &directory.path().join("sessions")).is_err());
        assert!(path.exists());
    }

    #[test]
    fn session_summaries_accept_the_cli_shape_and_serialize_camel_case() {
        let line = r#"{"id":"abc","name":null,"cwd":"/tmp/work","path":"/tmp/work/abc.jsonl","created_at":"2026-11-21T12:00:00Z","updated_at":1763726400000,"messages":7,"parent_session":null}"#;
        let summary: SessionSummary = serde_json::from_str(line).expect("parse summary");
        assert_eq!(summary.id, "abc");
        assert_eq!(summary.messages, 7);
        assert_eq!(summary.created_at, "2026-11-21T12:00:00Z");
        assert_eq!(summary.updated_at, 1_763_726_400_000);

        let json = serde_json::to_value(&summary).expect("serialize summary");
        assert_eq!(json["createdAt"], "2026-11-21T12:00:00Z");
        assert_eq!(json["updatedAt"], 1_763_726_400_000u64);
        assert_eq!(json["parentSession"], serde_json::Value::Null);
    }

    #[test]
    fn reads_the_persisted_provider_and_model() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("config.toml");
        std::fs::write(
            &path,
            "default_provider = \"openrouter\"\ndefault_model = \"example/model\"\nbase_url = \"http://localhost:8080\"\n[extensions]\ndisabled = [\"noisy\"]\n",
        )
        .expect("write config");

        let stored = read_stored_config_file(&path).expect("read config");
        assert!(stored.exists);
        assert_eq!(stored.provider.as_deref(), Some("openrouter"));
        assert_eq!(stored.model.as_deref(), Some("example/model"));
        assert_eq!(stored.base_url.as_deref(), Some("http://localhost:8080"));
        assert_eq!(
            stored.extensions_disabled.as_deref(),
            Some(["noisy".to_owned()].as_slice())
        );
    }

    #[test]
    fn missing_config_reports_no_stored_values() {
        let directory = tempfile::tempdir().expect("temp dir");
        let stored = read_stored_config_file(&directory.path().join("config.toml")).expect("read");
        assert!(!stored.exists);
        assert!(stored.provider.is_none());
    }

    #[test]
    fn supervisors_are_scoped_to_windows_and_tabs() {
        let state = AppState::default();
        let main = state.supervisor("main", None);
        let second = state.supervisor("codie-2", None);
        let tab = state.supervisor("main", Some("tab-2"));

        assert!(Arc::ptr_eq(&main, &state.supervisor("main", None)));
        assert!(!Arc::ptr_eq(&main, &second));
        assert!(!Arc::ptr_eq(&main, &tab));
        assert!(!Arc::ptr_eq(&second, &tab));
    }

    #[test]
    fn maps_path_and_image_attachments() {
        let directory = tempfile::tempdir().expect("temp dir");
        std::fs::write(directory.path().join("note.txt"), "hello").expect("write note");
        let workspace = directory.path().display().to_string();
        let grants = AttachmentGrants::default();

        let mapped = map_attachments(
            &workspace,
            vec![
                AttachmentInput::Path {
                    path: "note.txt".to_owned(),
                },
                AttachmentInput::Image {
                    data: "aGVsbG8=".to_owned(),
                    mime_type: "image/png".to_owned(),
                    name: Some("clip.png".to_owned()),
                },
            ],
            &grants,
        )
        .expect("map attachments");

        assert_eq!(mapped.len(), 2);
        assert!(matches!(&mapped[0], RpcAttachment::Path { path } if path.ends_with("note.txt")));
        assert!(
            matches!(&mapped[1], RpcAttachment::Image { mime_type, .. } if mime_type == "image/png")
        );
    }

    #[test]
    fn allows_attachment_paths_the_user_chosen_outside_the_workspace() {
        let directory = tempfile::tempdir().expect("temp dir");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(outside.path().join("logo.svg"), "<svg></svg>").expect("write logo");
        let workspace = directory.path().display().to_string();
        let target = outside.path().join("logo.svg").display().to_string();

        let grants = AttachmentGrants::default();
        grants.grant(&fs::canonicalize(outside.path().join("logo.svg")).expect("canonical"));

        let mapped = map_attachments(
            &workspace,
            vec![AttachmentInput::Path { path: target }],
            &grants,
        )
        .expect("attach an explicitly chosen file");
        assert!(matches!(&mapped[0], RpcAttachment::Path { path } if path.ends_with("logo.svg")));
    }

    #[test]
    fn rejects_attachments_outside_the_workspace_that_were_not_chosen() {
        let directory = tempfile::tempdir().expect("temp dir");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(outside.path().join("id_rsa"), "secret").expect("write key");
        let workspace = directory.path().display().to_string();
        let target = outside.path().join("id_rsa").display().to_string();

        let error = map_attachments(
            &workspace,
            vec![AttachmentInput::Path { path: target }],
            &AttachmentGrants::default(),
        )
        .expect_err("an unchosen path outside the workspace must fail");
        assert!(error.contains("outside the workspace"), "{error}");
    }

    #[test]
    fn rejects_missing_attachment_paths() {
        let directory = tempfile::tempdir().expect("temp dir");
        let workspace = directory.path().display().to_string();

        let error = map_attachments(
            &workspace,
            vec![AttachmentInput::Path {
                path: "missing.txt".to_owned(),
            }],
            &AttachmentGrants::default(),
        )
        .expect_err("missing files must fail");
        assert!(error.contains("not accessible"), "{error}");
    }

    #[test]
    fn grants_expire_oldest_first() {
        let directory = tempfile::tempdir().expect("temp dir");
        let grants = AttachmentGrants::default();
        let first = directory.path().join("first.txt");
        for index in 0..=MAX_ATTACHMENT_GRANTS {
            grants.grant(&directory.path().join(format!("file-{index}.txt")));
        }
        grants.grant(&first);

        assert!(grants.allows(&first));
        assert!(!grants.allows(&directory.path().join("file-0.txt")));
    }

    #[test]
    fn reads_png_and_svg_images_as_data_urls() {
        let directory = tempfile::tempdir().expect("temp dir");
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend_from_slice(b"not-a-real-png");
        std::fs::write(directory.path().join("chart.png"), &png).expect("write png");
        std::fs::write(
            directory.path().join("chart.svg"),
            "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
        )
        .expect("write svg");
        let workspace = directory.path().display().to_string();

        let png = read_workspace_image_blocking(&workspace, "chart.png").expect("read png");
        assert_eq!(png.mime_type, "image/png");
        assert!(png.data_url.starts_with("data:image/png;base64,"));

        let svg = read_workspace_image_blocking(&workspace, "chart.svg").expect("read svg");
        assert_eq!(svg.mime_type, "image/svg+xml");
        assert!(svg.data_url.starts_with("data:image/svg+xml;base64,"));
    }

    #[test]
    fn rejects_an_image_with_a_mismatched_extension() {
        let directory = tempfile::tempdir().expect("temp dir");
        std::fs::write(directory.path().join("chart.png"), "<svg></svg>").expect("write fake");
        let workspace = directory.path().display().to_string();

        let error =
            read_workspace_image_blocking(&workspace, "chart.png").expect_err("mismatch must fail");
        assert!(error.contains("does not look like"), "{error}");
    }

    #[test]
    fn lists_workspace_files_without_ignored_directories() {
        let directory = tempfile::tempdir().expect("temp dir");
        std::fs::create_dir_all(directory.path().join("src")).expect("src");
        std::fs::create_dir_all(directory.path().join("node_modules").join("pkg"))
            .expect("modules");
        std::fs::write(directory.path().join("src").join("main.rs"), "fn main() {}").expect("main");
        std::fs::write(
            directory
                .path()
                .join("node_modules")
                .join("pkg")
                .join("index.js"),
            "",
        )
        .expect("dep");
        let workspace = directory.path().display().to_string();

        let files = list_workspace_files_blocking(&workspace).expect("scan");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "src/main.rs");
        assert_eq!(files[0].dir, "src");
    }

    #[test]
    fn lists_workspace_directories_without_build_noise() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path();
        std::fs::create_dir_all(root.join("src")).expect("src");
        std::fs::create_dir_all(root.join("node_modules/pkg")).expect("modules");
        std::fs::create_dir_all(root.join(".git")).expect("git");
        std::fs::write(root.join("src/main.rs"), "fn main() {}").expect("main");
        std::fs::write(root.join(".env"), "TOKEN=1").expect("env");
        std::fs::write(root.join("README.md"), "# hi").expect("readme");
        std::fs::write(root.join("node_modules/pkg/index.js"), "").expect("dep");
        std::fs::write(root.join(".DS_Store"), "").expect("ds store");
        let workspace = root.display().to_string();

        let entries = list_workspace_dir_blocking(&workspace, "", false).expect("list root");
        let names = entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names.first().copied(), Some("src"), "{names:?}");
        assert!(names.contains(&".env"), "{names:?}");
        assert!(names.contains(&"README.md"), "{names:?}");
        assert!(!names.contains(&"node_modules"), "{names:?}");
        assert!(!names.contains(&".git"), "{names:?}");
        assert!(!names.contains(&".DS_Store"), "{names:?}");

        let nested = list_workspace_dir_blocking(&workspace, "src", false).expect("list src");
        assert_eq!(nested.len(), 1);
        assert_eq!(nested[0].path, "src/main.rs");
        assert_eq!(nested[0].kind, "file");
        assert_eq!(nested[0].size, 12);
    }

    #[test]
    fn honors_gitignore_and_can_show_ignored_entries() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path();
        std::fs::create_dir_all(root.join("kept")).expect("kept");
        std::fs::create_dir_all(root.join("ignored")).expect("ignored");
        std::fs::write(root.join("kept/a.txt"), "a").expect("kept file");
        std::fs::write(root.join("ignored/b.txt"), "b").expect("ignored file");
        std::fs::write(root.join(".gitignore"), "ignored/\n").expect("gitignore");
        let workspace = root.display().to_string();

        let entries = list_workspace_dir_blocking(&workspace, "", false).expect("list");
        let names = entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>();
        assert!(names.contains(&"kept"), "{names:?}");
        assert!(!names.contains(&"ignored"), "{names:?}");

        let entries = list_workspace_dir_blocking(&workspace, "", true).expect("list all");
        let names = entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>();
        assert!(names.contains(&"ignored"), "{names:?}");
    }

    #[test]
    fn writes_workspace_text_without_leaving_temp_files() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path();
        std::fs::write(root.join("note.md"), "before").expect("write");
        let workspace = root.display().to_string();

        let written =
            write_workspace_text_blocking(&workspace, "note.md", "after".to_owned()).expect("save");
        assert_eq!(written.content, "after");
        assert_eq!(
            std::fs::read_to_string(root.join("note.md")).unwrap(),
            "after"
        );

        let entries = std::fs::read_dir(root)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect::<Vec<_>>();
        assert_eq!(entries, vec!["note.md".to_owned()]);
    }

    #[test]
    fn builds_vscode_goto_arguments() {
        let target = Path::new("src/main.rs");
        let arguments = vscode_arguments(target, Some(42));
        assert_eq!(arguments[0], "--reuse-window");
        assert_eq!(arguments[1], "-g");
        assert!(arguments[2].to_string_lossy().ends_with("src/main.rs:42"));

        let arguments = vscode_arguments(target, None);
        assert_eq!(arguments.len(), 2);
        assert_eq!(arguments[1], target.as_os_str());
    }

    #[test]
    fn reads_head_text_and_skips_untracked_files() {
        let Some(repo) = git_fixture() else {
            return;
        };
        let workspace = repo.path().display().to_string();
        std::fs::write(repo.path().join("file.txt"), "changed\n").expect("modify");
        std::fs::write(repo.path().join("new.txt"), "new\n").expect("create");

        assert_eq!(
            workspace_head_text_blocking(&workspace, "file.txt").expect("head"),
            Some("initial".to_owned())
        );
        assert_eq!(
            workspace_head_text_blocking(&workspace, "new.txt").expect("head"),
            None
        );
        assert!(workspace_head_text_blocking(&workspace, "../escape.txt").is_err());
    }

    #[test]
    fn reads_writes_and_stats_workspace_text() {
        let directory = tempfile::tempdir().expect("temp dir");
        std::fs::write(directory.path().join("note.md"), "hello").expect("write");
        let workspace = directory.path().display().to_string();

        let read = read_workspace_text_blocking(&workspace, "note.md").expect("read");
        assert_eq!(read.content, "hello");
        assert_eq!(read.bytes, 5);

        let written =
            write_workspace_text_blocking(&workspace, "note.md", "bye".to_owned()).expect("write");
        assert_eq!(written.content, "bye");
        assert_eq!(written.bytes, 3);

        let stat = workspace_file_stat_blocking(&workspace, "note.md").expect("stat");
        assert_eq!(stat.bytes, 3);
        assert!(stat.modified_ms > 0);
    }

    #[test]
    fn resolves_files_and_directories_inside_the_workspace() {
        let directory = tempfile::tempdir().expect("temp dir");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::create_dir_all(directory.path().join("src")).expect("dir");
        std::fs::write(directory.path().join("src/main.rs"), "fn main() {}").expect("file");
        let workspace = directory.path().display().to_string();

        let file = resolve_workspace_entry(&workspace, "src/main.rs").expect("file");
        assert!(file.is_file());
        let folder = resolve_workspace_entry(&workspace, "src").expect("folder");
        assert!(folder.is_dir());

        let escape = resolve_workspace_entry(&workspace, &outside.path().display().to_string())
            .expect_err("outside path must fail");
        assert!(escape.contains("outside"), "{escape}");
    }

    #[test]
    fn rejects_binary_oversized_and_escaping_text_files() {
        let directory = tempfile::tempdir().expect("temp dir");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(directory.path().join("binary.bin"), [0u8, 1, 2]).expect("binary");
        std::fs::write(
            directory.path().join("big.txt"),
            vec![b'a'; 2 * 1024 * 1024 + 1],
        )
        .expect("big");
        std::fs::write(outside.path().join("secret.txt"), "secret").expect("secret");
        let workspace = directory.path().display().to_string();

        let binary = read_workspace_text_blocking(&workspace, "binary.bin").expect_err("binary");
        assert!(binary.contains("binary"), "{binary}");

        let big = read_workspace_text_blocking(&workspace, "big.txt").expect_err("big");
        assert!(big.contains("larger"), "{big}");

        let escape = read_workspace_text_blocking(&workspace, "../secret.txt").expect_err("escape");
        assert!(
            escape.contains("outside") || escape.contains("not accessible"),
            "{escape}"
        );
    }

    #[test]
    fn lists_staged_and_unstaged_changes_with_stats() {
        let Some(repo) = git_fixture() else {
            return;
        };
        std::fs::write(repo.path().join("file.txt"), "initial\nchanged\n").expect("modify");
        std::fs::write(repo.path().join("new.txt"), "one\ntwo\n").expect("untracked");

        let unstaged = read_workspace_changes(repo.path(), false).expect("unstaged");
        let modified = unstaged
            .iter()
            .find(|file| file.path == "file.txt")
            .expect("modified file");
        assert_eq!(modified.status, "M");
        assert_eq!((modified.additions, modified.deletions), (2, 1));
        let untracked = unstaged
            .iter()
            .find(|file| file.path == "new.txt")
            .expect("untracked file");
        assert_eq!(untracked.status, "?");
        assert_eq!(untracked.additions, 2);

        assert!(read_workspace_changes(repo.path(), true)
            .expect("empty index")
            .is_empty());

        git_result(repo.path(), &["add", "file.txt"]).expect("stage");
        let staged = read_workspace_changes(repo.path(), true).expect("staged");
        assert!(staged
            .iter()
            .any(|file| file.path == "file.txt" && file.status == "M" && file.additions == 2));
        assert!(!staged.iter().any(|file| file.path == "new.txt"));
    }

    #[test]
    fn returns_worktree_and_untracked_diffs() {
        let Some(repo) = git_fixture() else {
            return;
        };
        std::fs::write(repo.path().join("file.txt"), "initial\nchanged\n").expect("modify");
        std::fs::write(repo.path().join("new.txt"), "one\ntwo\n").expect("untracked");

        let patch = read_workspace_diff(repo.path(), "file.txt", false).expect("diff");
        assert!(patch.contains("+changed"), "{patch}");

        let untracked = read_workspace_diff(repo.path(), "new.txt", false).expect("new diff");
        assert!(untracked.contains("+++ b/new.txt"), "{untracked}");
        assert!(untracked.contains("+one"), "{untracked}");
    }

    #[test]
    fn parses_nul_separated_status_with_renames() {
        let entries = parse_status("RM new.txt\0old.txt\0?? untracked.txt\0");
        assert_eq!(
            entries,
            vec![
                ('R', 'M', "new.txt".to_owned()),
                ('?', '?', "untracked.txt".to_owned()),
            ]
        );
    }

    /// Creates a repository with one commit, or returns `None` when git is absent.
    fn git_fixture() -> Option<tempfile::TempDir> {
        let available = Command::new("git")
            .arg("--version")
            .output()
            .is_ok_and(|output| output.status.success());
        if !available {
            return None;
        }
        let directory = tempfile::tempdir().expect("temp dir");
        let repo = directory.path();
        git_result(repo, &["init", "-q"]).expect("init");
        git_result(repo, &["config", "user.email", "test@example.com"]).expect("email");
        git_result(repo, &["config", "user.name", "Codie Test"]).expect("name");
        std::fs::write(repo.join("file.txt"), "initial").expect("write file");
        git_result(repo, &["add", "."]).expect("add");
        git_result(repo, &["commit", "-qm", "initial"]).expect("commit");
        Some(directory)
    }

    #[test]
    fn lists_local_branches_and_marks_the_current_one() {
        let Some(repo) = git_fixture() else {
            return;
        };
        let base = read_project_info(repo.path()).branch.expect("base branch");
        git_result(repo.path(), &["branch", "feature"]).expect("branch");

        let branches = read_branches(repo.path());
        assert_eq!(branches.len(), 2, "{branches:?}");
        assert_eq!(branches.iter().filter(|branch| branch.current).count(), 1);
        assert!(branches
            .iter()
            .any(|branch| branch.name == base && branch.current));
        assert!(branches
            .iter()
            .any(|branch| branch.name == "feature" && !branch.current));
    }

    #[test]
    fn creates_and_switches_local_branches() {
        let Some(repo) = git_fixture() else {
            return;
        };
        let base = read_project_info(repo.path()).branch.expect("base branch");

        let created = checkout_branch_blocking(repo.path(), "feature", true).expect("create");
        assert_eq!(created.branch.as_deref(), Some("feature"));

        let switched = checkout_branch_blocking(repo.path(), &base, false).expect("switch");
        assert_eq!(switched.branch.as_deref(), Some(base.as_str()));
    }

    #[test]
    fn surfaces_git_errors_when_a_switch_would_overwrite_changes() {
        let Some(repo) = git_fixture() else {
            return;
        };
        let base = read_project_info(repo.path()).branch.expect("base branch");
        checkout_branch_blocking(repo.path(), "feature", true).expect("create");
        std::fs::write(repo.path().join("file.txt"), "feature").expect("write feature");
        git_result(repo.path(), &["commit", "-qam", "feature change"]).expect("commit");

        std::fs::write(repo.path().join("file.txt"), "dirty").expect("write dirty");
        let error = checkout_branch_blocking(repo.path(), &base, false)
            .expect_err("a conflicting switch must fail");
        assert!(error.contains("overwritten"), "{error}");
    }
}
