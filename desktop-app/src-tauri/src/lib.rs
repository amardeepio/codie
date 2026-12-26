//! Codie desktop application entry point.

pub mod bridge;
mod commands;
mod speech;
mod terminal;
mod voice;

use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Emitter, Manager, RunEvent};
use tracing_subscriber::EnvFilter;

use commands::AppState;

pub fn run() {
    init_tracing();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            install_menu(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Each window owns a sidecar; stop it as soon as the window dies so
            // closing a workspace window does not leave a process behind.
            tauri::WindowEvent::Destroyed => {
                let app = window.app_handle().clone();
                let label = window.label().to_owned();
                tauri::async_runtime::spawn(async move {
                    if let Some(state) = app.try_state::<AppState>() {
                        state.stop_window(&label).await;
                    }
                });
            }
            // Dropped paths come from the operating system, so this is the
            // consent step that lets a file outside the workspace be attached.
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                if let Some(state) = window.app_handle().try_state::<AppState>() {
                    for path in paths {
                        if let Ok(canonical) = std::fs::canonicalize(path) {
                            state.attachment_grants.grant(&canonical);
                        }
                    }
                }
            }
            // Closing is held back so the webview can warn about an active run,
            // a pending approval, or unsaved editor buffers. It calls
            // `close_window` once the user confirms.
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.emit("window://close-requested", ());
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::initial_workspace,
            commands::runtime_info,
            commands::workspace_suggestions,
            commands::start_session,
            commands::send_prompt,
            commands::steer_run,
            commands::follow_up,
            commands::request_messages,
            commands::request_entries,
            commands::request_stats,
            commands::compact_context,
            commands::set_leaf,
            commands::fork_session,
            commands::clone_session,
            commands::set_permission_mode,
            commands::set_plan_mode,
            commands::respond_permission,
            commands::abort_run,
            commands::refresh_state,
            commands::request_themes,
            commands::new_session,
            commands::request_config,
            commands::request_catalog,
            commands::request_subagents,
            commands::set_subagents,
            commands::cancel_subagent,
            commands::request_auth_status,
            commands::set_auth_key,
            commands::logout_provider,
            commands::set_config_value,
            commands::set_model,
            commands::binary_status,
            commands::list_extensions,
            commands::open_config_file,
            commands::read_stored_config,
            commands::list_models,
            commands::project_info,
            commands::list_branches,
            commands::switch_branch,
            commands::create_branch,
            commands::stop_session,
            commands::stop_tab,
            commands::terminal_open,
            commands::terminal_write,
            commands::terminal_resize,
            commands::terminal_close,
            commands::terminal_ack,
            commands::reveal_path,
            commands::editor_status,
            commands::open_in_editor,
            commands::open_path,
            commands::read_workspace_image,
            commands::list_workspace_files,
            commands::list_workspace_dir,
            commands::read_workspace_text,
            commands::write_workspace_text,
            commands::workspace_file_stat,
            commands::workspace_head_text,
            commands::workspace_changes,
            commands::workspace_diff,
            commands::open_external,
            commands::save_text_report,
            commands::print_window,
            commands::pick_attachments,
            voice::voice_status,
            voice::voice_start,
            voice::voice_stop,
            voice::voice_cancel,
            voice::voice_level,
            voice::open_microphone_settings,
            speech::speak_text,
            speech::stop_speaking,
            speech::speech_active,
            commands::list_sessions,
            commands::rename_session,
            commands::export_session,
            commands::delete_session,
            commands::close_window,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build the Codie desktop app")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } = event {
                speech::stop_speaking();
                if let Some(state) = app.try_state::<AppState>() {
                    tauri::async_runtime::block_on(state.stop_all());
                }
            }
        });
}

/// Builds the native macOS menu bar. Actions are forwarded to the webview as
/// `menu://action` events so the UI owns the behavior.
fn install_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    let palette = MenuItemBuilder::with_id("command-palette", "Command Palette")
        .accelerator("CmdOrCtrl+K")
        .build(app)?;
    let details = MenuItemBuilder::with_id("toggle-details", "Toggle Inspector")
        .accelerator("CmdOrCtrl+I")
        .build(app)?;
    let new_window = MenuItemBuilder::with_id("new-window", "New Window")
        .accelerator("CmdOrCtrl+Shift+N")
        .build(app)?;
    let new_tab = MenuItemBuilder::with_id("new-tab", "New Tab")
        .accelerator("CmdOrCtrl+T")
        .build(app)?;
    let close_tab = MenuItemBuilder::with_id("close-tab", "Close Tab")
        .accelerator("CmdOrCtrl+W")
        .build(app)?;
    let close_window = MenuItemBuilder::with_id("close-window", "Close Window")
        .accelerator("CmdOrCtrl+Shift+W")
        .build(app)?;
    let new_session = MenuItemBuilder::with_id("new-session", "New Session")
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let open_workspace = MenuItemBuilder::with_id("open-workspace", "Open Workspace…")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;

    let app_menu = SubmenuBuilder::new(app, "Codie")
        .item(&PredefinedMenuItem::about(app, Some("About Codie"), None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, None)?)
        .build()?;
    let file_menu = SubmenuBuilder::new(app, "File")
        .items(&[&new_window, &new_tab, &new_session, &open_workspace])
        .separator()
        .items(&[&close_tab, &close_window])
        .separator()
        .item(&settings)
        .build()?;
    // macOS routes the standard clipboard shortcuts through the Edit menu.
    // Without it, Cmd+V/C/X/A never reach the webview's text fields.
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .items(&[&palette, &details])
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        // Menu actions belong to the focused window, not every open window.
        let id = event.id().0.clone();
        let focused = app
            .webview_windows()
            .into_values()
            .find(|window| window.is_focused().unwrap_or(false));
        if let Some(window) = focused {
            let _ = window.emit("menu://action", id);
        } else {
            let _ = app.emit("menu://action", id);
        }
    });
    Ok(())
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}
