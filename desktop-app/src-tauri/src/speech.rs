//! Read transcript messages aloud with the system speech synthesiser.
//!
//! macOS ships `say`, which handles long text, punctuation, and the user's
//! selected voice without any model download. One child runs at a time; the UI
//! polls [`speech_active`] to reset its button when the message ends.

use std::io::Write;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};

fn slot() -> &'static Mutex<Option<Child>> {
    static SLOT: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// Starts reading `text` aloud, replacing anything already being read.
#[tauri::command]
pub fn speak_text(text: String) -> Result<(), String> {
    let text = text.trim().to_owned();
    if text.is_empty() {
        return Err("There is nothing to read aloud.".to_owned());
    }
    if !cfg!(target_os = "macos") {
        return Err("Reading messages aloud is only available on macOS.".to_owned());
    }

    stop_speaking();

    let mut child = Command::new("/usr/bin/say")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("could not start the speech synthesiser: {error}"))?;

    // `say` reads stdin until EOF, then speaks. Writing on a thread keeps the
    // command responsive for long messages that exceed the pipe buffer.
    if let Some(mut stdin) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }

    let mut active = slot()
        .lock()
        .map_err(|_| "the speech synthesiser is unavailable".to_owned())?;
    *active = Some(child);
    Ok(())
}

/// Stops the current reading, if any.
#[tauri::command]
pub fn stop_speaking() {
    let child = slot().lock().ok().and_then(|mut active| active.take());
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Whether a message is still being read. Clears finished children so the
/// final `true` is not sticky.
#[tauri::command]
pub fn speech_active() -> bool {
    let Ok(mut active) = slot().lock() else {
        return false;
    };
    let Some(child) = active.as_mut() else {
        return false;
    };
    match child.try_wait() {
        Ok(Some(_)) => {
            *active = None;
            false
        }
        Ok(None) => true,
        Err(_) => {
            *active = None;
            false
        }
    }
}
