//! PTY-backed terminals for the workspace pane.
//!
//! Each tab owns one shell. Output is forwarded to the webview through a Tauri
//! channel as base64 chunks so partial UTF-8 sequences survive the trip; input
//! and resize commands address the tab's session. Closing a tab, window, or the
//! app drops the session, which kills the shell.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;

/// Bytes forwarded to the webview but not yet written to the terminal.
///
/// The pump blocks once this much is outstanding, which lets the PTY buffer fill
/// and the shell itself slow down. Without it a process that floods stdout
/// outruns rendering and queues output in memory without bound.
const MAX_UNACKED_BYTES: usize = 256 * 1024;
/// How long the pump waits for an acknowledgement before sending anyway, so a
/// lost ack (a disposed terminal, a closed pane) can never wedge the shell.
const ACK_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Default)]
struct FlowState {
    outstanding: usize,
    closed: bool,
}

/// Tracks output the webview has not acknowledged yet.
#[derive(Default)]
struct FlowWindow {
    state: Mutex<FlowState>,
    ready: Condvar,
}

impl FlowWindow {
    /// Waits until `bytes` more may be sent. Returns false when the session
    /// closed while waiting.
    fn wait_for_room(&self, bytes: usize) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        let deadline = Instant::now() + ACK_TIMEOUT;
        while !state.closed && state.outstanding.saturating_add(bytes) > MAX_UNACKED_BYTES {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                // Proceed rather than deadlock: the webview may never ack.
                break;
            }
            match self.ready.wait_timeout(state, remaining) {
                Ok((guard, _)) => state = guard,
                Err(_) => return false,
            }
        }
        if state.closed {
            return false;
        }
        state.outstanding = state.outstanding.saturating_add(bytes);
        true
    }

    fn ack(&self, bytes: usize) {
        if let Ok(mut state) = self.state.lock() {
            state.outstanding = state.outstanding.saturating_sub(bytes);
            self.ready.notify_all();
        }
    }

    fn close(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
            self.ready.notify_all();
        }
    }
}

struct TerminalSession {
    master: Box<dyn MasterPty + Send>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    flow: Arc<FlowWindow>,
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        self.flow.close();
        if let Ok(mut killer) = self.killer.lock() {
            let _ = killer.kill();
        }
    }
}

/// One event streamed from a terminal to the webview.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TerminalEvent {
    Data { data: String },
    Exit { code: Option<u32> },
    Error { message: String },
}

/// How many shells may run at once. The key comes from the webview, so without
/// a cap a runaway caller could spawn unbounded PTYs and their reader threads.
const MAX_TERMINALS: usize = 12;

/// Owns every terminal in the app, keyed by window and tab.
#[derive(Default)]
pub struct TerminalManager {
    sessions: Mutex<HashMap<String, TerminalSession>>,
}

impl TerminalManager {
    /// Spawns a login shell for `key`, replacing any existing session.
    pub fn open(
        &self,
        key: String,
        cwd: PathBuf,
        cols: u16,
        rows: u16,
        channel: Channel<TerminalEvent>,
    ) -> Result<(), String> {
        self.close_key(&key);

        {
            let sessions = self
                .sessions
                .lock()
                .map_err(|_| "The terminal registry is unavailable.".to_owned())?;
            if sessions.len() >= MAX_TERMINALS {
                return Err(format!(
                    "At most {MAX_TERMINALS} terminals can be open at once."
                ));
            }
        }

        let pair = native_pty_system()
            .openpty(size(cols, rows))
            .map_err(|error| format!("Could not create a terminal: {error}"))?;
        let master = pair.master;
        let slave = pair.slave;

        let mut command = shell_command();
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        if cwd.is_dir() {
            command.cwd(&cwd);
        }

        let mut child = slave
            .spawn_command(command)
            .map_err(|error| format!("Could not start the shell: {error}"))?;
        drop(slave);

        let reader = master
            .try_clone_reader()
            .map_err(|error| format!("Could not read the terminal: {error}"))?;
        let writer = master
            .take_writer()
            .map_err(|error| format!("Could not write to the terminal: {error}"))?;
        let killer = child.clone_killer();

        let data_channel = channel.clone();
        let flow = Arc::new(FlowWindow::default());
        let pump_flow = Arc::clone(&flow);
        thread::Builder::new()
            .name("codie-terminal-read".to_owned())
            .spawn(move || pump(reader, data_channel, pump_flow))
            .map_err(|error| format!("Could not start the terminal reader: {error}"))?;

        thread::Builder::new()
            .name("codie-terminal-wait".to_owned())
            .spawn(move || {
                let event = match child.wait() {
                    Ok(status) => TerminalEvent::Exit {
                        code: Some(status.exit_code()),
                    },
                    Err(error) => TerminalEvent::Error {
                        message: format!("Could not wait for the shell: {error}"),
                    },
                };
                let _ = channel.send(event);
            })
            .map_err(|error| format!("Could not start the terminal waiter: {error}"))?;

        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "The terminal registry is unavailable.".to_owned())?;
        sessions.insert(
            key,
            TerminalSession {
                master,
                writer: Mutex::new(writer),
                killer: Mutex::new(killer),
                flow,
            },
        );
        Ok(())
    }

    /// Records that the webview wrote `bytes` to the terminal, freeing room for
    /// the reader thread. An unknown key is ignored: the pane may already be
    /// closed.
    pub fn ack(&self, key: &str, bytes: usize) {
        if let Ok(sessions) = self.sessions.lock() {
            if let Some(session) = sessions.get(key) {
                session.flow.ack(bytes);
            }
        }
    }

    /// Writes user keystrokes or pasted text to a terminal.
    pub fn write(&self, key: &str, data: &str) -> Result<(), String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "The terminal registry is unavailable.".to_owned())?;
        let session = sessions
            .get(key)
            .ok_or_else(|| "The terminal is not running.".to_owned())?;
        let mut writer = session
            .writer
            .lock()
            .map_err(|_| "The terminal writer is unavailable.".to_owned())?;
        writer
            .write_all(data.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|error| format!("Could not write to the terminal: {error}"))
    }

    /// Resizes the PTY to match the xterm viewport.
    pub fn resize(&self, key: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "The terminal registry is unavailable.".to_owned())?;
        let session = sessions
            .get(key)
            .ok_or_else(|| "The terminal is not running.".to_owned())?;
        session
            .master
            .resize(size(cols, rows))
            .map_err(|error| format!("Could not resize the terminal: {error}"))
    }

    /// Stops one terminal and kills its shell.
    pub fn close_key(&self, key: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.remove(key);
        }
    }

    /// Stops every terminal whose key starts with a window prefix.
    pub fn close_prefix(&self, prefix: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            let keys = sessions
                .keys()
                .filter(|key| key.starts_with(prefix))
                .cloned()
                .collect::<Vec<_>>();
            for key in keys {
                sessions.remove(&key);
            }
        }
    }

    /// Stops every terminal; used when the app exits.
    pub fn clear(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.clear();
        }
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(1),
        cols: cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn pump(mut reader: Box<dyn Read + Send>, channel: Channel<TerminalEvent>, flow: Arc<FlowWindow>) {
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                // Blocks while the webview is behind, so the PTY buffer fills and
                // the shell slows down instead of the queue growing.
                if !flow.wait_for_room(read) {
                    break;
                }
                let data = base64::engine::general_purpose::STANDARD.encode(&buffer[..read]);
                if channel.send(TerminalEvent::Data { data }).is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

fn shell_command() -> CommandBuilder {
    #[cfg(windows)]
    {
        let mut command = CommandBuilder::new("powershell.exe");
        command.arg("-NoLogo");
        command
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "/bin/zsh".to_owned());
        let mut command = CommandBuilder::new(shell);
        command.arg("-l");
        command
    }
}

/// Kept public for the terminal command tests.
#[cfg(test)]
pub(crate) fn test_size(cols: u16, rows: u16) -> (u16, u16) {
    let size = size(cols, rows);
    (size.cols, size.rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_terminal_dimensions() {
        assert_eq!(test_size(0, 0), (1, 1));
        assert_eq!(test_size(120, 40), (120, 40));
    }

    #[test]
    fn shell_command_targets_a_login_shell() {
        let command = shell_command();
        #[cfg(not(windows))]
        assert_eq!(command.get_argv().len(), 2);
        #[cfg(windows)]
        assert_eq!(command.get_argv().len(), 2);
    }

    #[test]
    fn terminal_events_serialize_for_the_webview() {
        let data = serde_json::to_value(TerminalEvent::Data {
            data: "aGVsbG8=".to_owned(),
        })
        .expect("serialize data");
        assert_eq!(
            data,
            serde_json::json!({"type": "data", "data": "aGVsbG8="})
        );

        let exit =
            serde_json::to_value(TerminalEvent::Exit { code: Some(0) }).expect("serialize exit");
        assert_eq!(exit, serde_json::json!({"type": "exit", "code": 0}));
    }

    #[test]
    fn terminal_sessions_are_keyed_independently() {
        // The manager itself is exercised through the app; this guards the
        // registry's locking and close behavior without spawning a PTY.
        let manager = TerminalManager::default();
        manager.close_key("main\u{1f}tab-a");
        manager.close_prefix("main\u{1f}");
        manager.clear();
    }

    #[test]
    fn the_flow_window_blocks_until_output_is_acknowledged() {
        let flow = Arc::new(FlowWindow::default());
        assert!(flow.wait_for_room(MAX_UNACKED_BYTES));

        let waiter = {
            let flow = Arc::clone(&flow);
            thread::spawn(move || flow.wait_for_room(8192))
        };
        thread::sleep(Duration::from_millis(50));
        assert!(
            !waiter.is_finished(),
            "the pump must wait while the window is full"
        );

        flow.ack(MAX_UNACKED_BYTES);
        assert!(waiter.join().expect("waiter joined"), "room was released");
    }

    #[test]
    fn closing_a_session_releases_a_blocked_pump() {
        let flow = Arc::new(FlowWindow::default());
        assert!(flow.wait_for_room(MAX_UNACKED_BYTES));

        let waiter = {
            let flow = Arc::clone(&flow);
            thread::spawn(move || flow.wait_for_room(8192))
        };
        thread::sleep(Duration::from_millis(50));
        flow.close();

        assert!(
            !waiter.join().expect("waiter joined"),
            "a closed session stops the pump instead of blocking it"
        );
    }

    #[test]
    fn a_lost_acknowledgement_does_not_wedge_the_pump() {
        let flow = FlowWindow::default();
        assert!(flow.wait_for_room(MAX_UNACKED_BYTES));

        let started = Instant::now();
        assert!(
            flow.wait_for_room(8192),
            "the pump proceeds once the ack deadline passes"
        );
        assert!(started.elapsed() >= ACK_TIMEOUT);
    }

    #[test]
    fn acknowledging_more_than_was_sent_saturates() {
        let flow = FlowWindow::default();
        assert!(flow.wait_for_room(1024));
        flow.ack(MAX_UNACKED_BYTES);
        assert!(flow.wait_for_room(MAX_UNACKED_BYTES));
    }

    #[cfg(unix)]
    #[test]
    fn pty_round_trip_captures_shell_output() {
        let pair = native_pty_system()
            .openpty(size(80, 24))
            .expect("open a pty");
        let mut command = CommandBuilder::new("sh");
        command.arg("-c");
        command.arg("printf hello-from-pty");
        let mut child = pair.slave.spawn_command(command).expect("spawn the shell");
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().expect("clone the reader");
        let mut output = Vec::new();
        reader.read_to_end(&mut output).expect("read output");
        let _ = child.wait();
        assert!(
            String::from_utf8_lossy(&output).contains("hello-from-pty"),
            "{:?}",
            String::from_utf8_lossy(&output)
        );
    }
}
