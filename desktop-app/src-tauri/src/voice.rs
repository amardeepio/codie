//! Voice prompts: capture the microphone, then transcribe it with OpenRouter.
//!
//! Capture is native (`cpal`) rather than a webview `MediaRecorder`, so the
//! webview never needs microphone access and the audio never passes through the
//! page. The recorder runs on its own thread; commands only start, stop, and
//! read the level. While recording it pushes normalized `voice://level` frames
//! (~40 Hz) so the composer's meter can follow speech intensity. `voice_stop`
//! resamples to 16 kHz mono, trims silence, wraps the samples in a WAV
//! container, and posts them to OpenRouter.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::Engine as _;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter};

/// The model selected for dictation. MAI-Transcribe 2.5 was chosen for its
/// accuracy and clean punctuation; it is served by Azure through OpenRouter.
const MODEL: &str = "microsoft/mai-transcribe-2.5";
const ENDPOINT: &str = "https://openrouter.ai/api/v1/audio/transcriptions";
/// Whisper-style recognizers want 16 kHz mono; the API accepts exactly this WAV.
const TARGET_RATE: u32 = 16_000;
/// Hard cap so a forgotten recording cannot grow without bound. The composer
/// stops itself at the same point.
const MAX_SECONDS: u32 = 60;
/// Windows shorter than this are treated as silence when trimming.
const SILENCE_WINDOW_MS: u32 = 20;
/// Below this RMS the microphone is probably not delivering audio at all.
const DEAD_MIC_RMS: f32 = 0.0005;
/// Below this RMS a window is silence for trimming purposes.
const TRIM_RMS: f32 = 0.005;
/// Envelope follower: a fast attack makes syllables register immediately, a
/// slower release lets the meter fall away instead of flickering.
const LEVEL_ATTACK_SECONDS: f32 = 0.012;
const LEVEL_RELEASE_SECONDS: f32 = 0.130;
/// The meter maps this decibel range onto 0..1. Normal speech sits in the
/// middle; the old `sqrt(rms) * 4` mapping pinned everything at 1.0.
const LEVEL_FLOOR_DB: f32 = -55.0;
const LEVEL_CEIL_DB: f32 = -8.0;
/// Raw RMS below this is treated as silence (about −56 dBFS).
const LEVEL_GATE_RMS: f32 = 0.0015;
/// Event name and cadence for the live input-level frames.
const LEVEL_EVENT: &str = "voice://level";
const LEVEL_INTERVAL_MS: u64 = 25;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    /// Whether this build can record at all (it can everywhere the app runs).
    pub available: bool,
    /// Whether an OpenRouter key was found for transcription.
    pub configured: bool,
    pub model: &'static str,
    pub max_seconds: u32,
    /// The default input device, when the system reports one.
    pub input: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscript {
    pub text: String,
    pub elapsed_ms: u64,
    pub cost_usd: Option<f64>,
}

struct Session {
    stop: Arc<AtomicBool>,
    buffer: Arc<Mutex<Vec<f32>>>,
    level: Arc<AtomicU32>,
    rate: u32,
    started: Instant,
    language: Option<String>,
    thread: Option<JoinHandle<()>>,
}

impl Session {
    /// Stops capture and returns the trimmed 16 kHz mono samples.
    fn finish(self) -> Result<Vec<f32>, String> {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread {
            let _ = thread.join();
        }

        let raw = self
            .buffer
            .lock()
            .map_err(|_| "the recording buffer is unavailable".to_owned())?
            .clone();
        if raw.is_empty() {
            return Err("No audio was captured. Check the microphone.".to_owned());
        }

        let rms = (raw.iter().map(|sample| sample * sample).sum::<f32>() / raw.len() as f32).sqrt();
        if rms < DEAD_MIC_RMS {
            return Err(
                "The microphone is not capturing audio. Allow Codie in System Settings → \
                 Privacy & Security → Microphone."
                    .to_owned(),
            );
        }

        let mono = resample(&raw, self.rate, TARGET_RATE);
        let trimmed = trim_silence(&mono, TARGET_RATE);
        if trimmed.is_empty() {
            return Err("No speech was detected.".to_owned());
        }
        Ok(trimmed.to_vec())
    }
}

fn slot() -> &'static Mutex<Option<Session>> {
    static SLOT: OnceLock<Mutex<Option<Session>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

static STARTING: AtomicBool = AtomicBool::new(false);
/// Set when the UI cancels while the microphone is still starting, so the
/// capture thread can shut down instead of leaving the microphone open.
static CANCEL_REQUESTED: AtomicBool = AtomicBool::new(false);

/// Reports the recorder and the transcription credential.
#[tauri::command]
pub fn voice_status() -> VoiceStatus {
    let input = cpal::default_host()
        .default_input_device()
        .and_then(|device| device.description().ok())
        .map(|description| description.name().to_owned());
    VoiceStatus {
        available: true,
        configured: openrouter_key().is_some(),
        model: MODEL,
        max_seconds: MAX_SECONDS,
        input,
    }
}

/// Starts recording. Resolves once the input stream is running; that can be
/// delayed by the macOS microphone permission prompt on first use.
#[tauri::command]
pub async fn voice_start(app: AppHandle, language: Option<String>) -> Result<(), String> {
    let language = language
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    tauri::async_runtime::spawn_blocking(move || start_capture(language, app))
        .await
        .map_err(|error| format!("could not start the recorder: {error}"))?
}

fn start_capture(language: Option<String>, app: AppHandle) -> Result<(), String> {
    if STARTING.swap(true, Ordering::SeqCst) {
        return Err("A dictation is already starting.".to_owned());
    }
    let result = start_capture_inner(language, app);
    STARTING.store(false, Ordering::SeqCst);
    result
}

fn start_capture_inner(language: Option<String>, app: AppHandle) -> Result<(), String> {
    CANCEL_REQUESTED.store(false, Ordering::SeqCst);
    {
        let mut active = slot()
            .lock()
            .map_err(|_| "the recorder is unavailable".to_owned())?;
        if active.is_some() {
            return Err("A dictation is already running in another tab.".to_owned());
        }
        // Reserve the slot so a second start cannot race this one.
        *active = Some(Session {
            stop: Arc::new(AtomicBool::new(false)),
            buffer: Arc::new(Mutex::new(Vec::new())),
            level: Arc::new(AtomicU32::new(0.0f32.to_bits())),
            rate: TARGET_RATE,
            started: Instant::now(),
            language: None,
            thread: None,
        });
    }

    let stop = Arc::new(AtomicBool::new(false));
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let level = Arc::new(AtomicU32::new(0.0f32.to_bits()));
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(u32, u16), String>>();
    let started = Instant::now();

    let thread_stop = stop.clone();
    let thread_buffer = buffer.clone();
    let thread_level = level.clone();
    let handle = thread::Builder::new()
        .name("codie-voice-capture".to_owned())
        .spawn(move || {
            capture_loop(thread_stop, thread_buffer, thread_level, app, ready_tx);
        })
        .map_err(|error| format!("could not spawn the recorder: {error}"))?;

    match ready_rx.recv_timeout(Duration::from_secs(30)) {
        Ok(Ok((rate, _channels))) => {
            if CANCEL_REQUESTED.swap(false, Ordering::SeqCst) {
                stop.store(true, Ordering::Relaxed);
                let _ = handle.join();
                clear_slot();
                return Err("Dictation was cancelled.".to_owned());
            }
            let mut active = slot()
                .lock()
                .map_err(|_| "the recorder is unavailable".to_owned())?;
            *active = Some(Session {
                stop,
                buffer,
                level,
                rate,
                started,
                language,
                thread: Some(handle),
            });
            Ok(())
        }
        Ok(Err(message)) => {
            let _ = handle.join();
            clear_slot();
            Err(message)
        }
        Err(_) => {
            stop.store(true, Ordering::Relaxed);
            let _ = handle.join();
            clear_slot();
            Err(
                "The microphone did not start. Check System Settings → Privacy & Security → \
                 Microphone."
                    .to_owned(),
            )
        }
    }
}

fn clear_slot() {
    if let Ok(mut active) = slot().lock() {
        *active = None;
    }
}

/// Maps a smoothed RMS level onto a perceptual 0..1 meter value.
///
/// A dBFS curve keeps quiet and loud speech distinct; the previous amplitude
/// transform saturated as soon as anyone spoke, so the UI could not react.
fn normalize_level(rms: f32) -> f32 {
    if !rms.is_finite() || rms <= LEVEL_GATE_RMS {
        return 0.0;
    }
    let decibels = 20.0 * rms.log10();
    let position = ((decibels - LEVEL_FLOOR_DB) / (LEVEL_CEIL_DB - LEVEL_FLOOR_DB)).clamp(0.0, 1.0);
    position.powf(0.65)
}

/// Advances an envelope follower one audio buffer toward `rms`.
fn smooth_level(current: f32, rms: f32, seconds: f32) -> f32 {
    if !rms.is_finite() {
        return current;
    }
    let time = if rms > current {
        LEVEL_ATTACK_SECONDS
    } else {
        LEVEL_RELEASE_SECONDS
    };
    let coefficient = 1.0 - (-seconds.max(0.0) / time).exp();
    current + (rms - current) * coefficient
}

fn capture_loop(
    stop: Arc<AtomicBool>,
    buffer: Arc<Mutex<Vec<f32>>>,
    level: Arc<AtomicU32>,
    app: AppHandle,
    ready: mpsc::Sender<Result<(u32, u16), String>>,
) {
    let host = cpal::default_host();
    let Some(device) = host.default_input_device() else {
        let _ = ready.send(Err("No microphone was found.".to_owned()));
        return;
    };
    let supported = match device.default_input_config() {
        Ok(config) => config,
        Err(error) => {
            let _ = ready.send(Err(format!("The microphone is unavailable: {error}")));
            return;
        }
    };
    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.config();
    let channels = config.channels as usize;
    let rate = config.sample_rate;
    let max_samples = (MAX_SECONDS * rate) as usize;

    let err_fn = |error: cpal::Error| eprintln!("audio input error: {error}");
    let stream = match sample_format {
        cpal::SampleFormat::F32 => build_stream::<f32>(
            &device,
            config,
            channels,
            max_samples,
            buffer.clone(),
            level.clone(),
            |sample| sample,
            err_fn,
        ),
        cpal::SampleFormat::I16 => build_stream::<i16>(
            &device,
            config,
            channels,
            max_samples,
            buffer.clone(),
            level.clone(),
            |sample| sample as f32 / 32_768.0,
            err_fn,
        ),
        cpal::SampleFormat::U16 => build_stream::<u16>(
            &device,
            config,
            channels,
            max_samples,
            buffer.clone(),
            level.clone(),
            |sample| (sample as f32 - 32_768.0) / 32_768.0,
            err_fn,
        ),
        other => {
            let _ = ready.send(Err(format!(
                "Unsupported microphone sample format: {other}"
            )));
            return;
        }
    };

    let stream = match stream {
        Ok(stream) => stream,
        Err(error) => {
            let hint = if error.kind() == cpal::ErrorKind::PermissionDenied {
                " Allow Codie in System Settings → Privacy & Security → Microphone."
            } else {
                ""
            };
            let _ = ready.send(Err(format!(
                "The microphone could not be opened: {error}.{hint}"
            )));
            return;
        }
    };
    if let Err(error) = stream.play() {
        let _ = ready.send(Err(format!("The microphone could not start: {error}")));
        return;
    }

    let _ = ready.send(Ok((rate, channels as u16)));
    while !stop.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(LEVEL_INTERVAL_MS));
        let envelope = f32::from_bits(level.load(Ordering::Relaxed));
        let _ = app.emit(LEVEL_EVENT, normalize_level(envelope));
    }
    let _ = app.emit(LEVEL_EVENT, 0.0f32);
    drop(stream);
}

#[allow(clippy::too_many_arguments)]
fn build_stream<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    channels: usize,
    max_samples: usize,
    buffer: Arc<Mutex<Vec<f32>>>,
    level: Arc<AtomicU32>,
    convert: fn(T) -> f32,
    err_fn: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error>
where
    T: cpal::SizedSample + Copy + Send + 'static,
{
    let channels = channels.max(1);
    let rate = config.sample_rate.max(1) as f32;
    let mut envelope = 0.0f32;
    device.build_input_stream(
        config,
        move |data: &[T], _| {
            let frames = data.len() / channels;
            if frames == 0 {
                return;
            }
            let mut sum = 0.0f32;
            if let Ok(mut samples) = buffer.lock() {
                for frame in data.chunks_exact(channels) {
                    let mono =
                        frame.iter().map(|sample| convert(*sample)).sum::<f32>() / channels as f32;
                    sum += mono * mono;
                    if samples.len() < max_samples {
                        samples.push(mono);
                    }
                }
            }
            let rms = (sum / frames as f32).sqrt();
            envelope = smooth_level(envelope, rms, frames as f32 / rate);
            level.store(envelope.to_bits(), Ordering::Relaxed);
        },
        err_fn,
        None,
    )
}

/// Stops recording and transcribes what was heard.
#[tauri::command]
pub async fn voice_stop() -> Result<VoiceTranscript, String> {
    let session = {
        slot()
            .lock()
            .map_err(|_| "the recorder is unavailable".to_owned())?
            .take()
    };
    let Some(session) = session else {
        return Err("No dictation is running.".to_owned());
    };
    let started = session.started;
    let language = session.language.clone();

    let samples = tauri::async_runtime::spawn_blocking(move || session.finish())
        .await
        .map_err(|error| format!("the recorder stopped unexpectedly: {error}"))??;

    transcribe(samples, started.elapsed(), language).await
}

/// Stops recording and throws the audio away.
#[tauri::command]
pub fn voice_cancel() {
    CANCEL_REQUESTED.store(true, Ordering::SeqCst);
    let session = slot().lock().ok().and_then(|mut active| active.take());
    if let Some(session) = session {
        session.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = session.thread {
            let _ = thread.join();
        }
    }
}

/// Returns the current input level, 0..1, for the recording indicator.
#[tauri::command]
pub fn voice_level() -> f32 {
    let Ok(active) = slot().lock() else {
        return 0.0;
    };
    let Some(session) = active.as_ref() else {
        return 0.0;
    };
    normalize_level(f32::from_bits(session.level.load(Ordering::Relaxed)))
}

/// Opens the Microphone pane in System Settings so access can be granted.
#[tauri::command]
pub fn open_microphone_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
            .spawn()
            .map_err(|error| format!("could not open System Settings: {error}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Microphone settings are only available on macOS.".to_owned())
    }
}

async fn transcribe(
    samples: Vec<f32>,
    elapsed: Duration,
    language: Option<String>,
) -> Result<VoiceTranscript, String> {
    let key = openrouter_key()
        .ok_or_else(|| "No OpenRouter key was found for voice prompts. Run `codie auth login openrouter` or set OPENROUTER_API_KEY.".to_owned())?;

    let wav = wav_bytes(&samples, TARGET_RATE);
    let audio = base64::engine::general_purpose::STANDARD.encode(&wav);
    let mut body = json!({
        "model": MODEL,
        "input_audio": { "data": audio, "format": "wav" },
    });
    if let Some(language) = language {
        body["language"] = json!(language);
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|error| format!("could not prepare the transcription request: {error}"))?;
    let response = client
        .post(ENDPOINT)
        .bearer_auth(key)
        .header("HTTP-Referer", "https://codie.app")
        .header("X-Title", "Codie Desktop")
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("could not reach OpenRouter: {error}"))?;

    let status = response.status();
    let payload: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("OpenRouter returned an unreadable response: {error}"))?;

    if !status.is_success() {
        return Err(match status.as_u16() {
            401 | 403 => {
                "OpenRouter rejected the key. Run `codie auth login openrouter` to update it."
                    .to_owned()
            }
            402 => "OpenRouter credits are exhausted. Add credits to transcribe voice prompts."
                .to_owned(),
            429 => "OpenRouter is rate limiting voice prompts. Try again in a moment.".to_owned(),
            _ => {
                let message = payload
                    .get("error")
                    .and_then(|error| error.get("message"))
                    .and_then(|message| message.as_str())
                    .unwrap_or("the transcription failed");
                format!("OpenRouter could not transcribe the recording: {message}")
            }
        });
    }

    let text = payload
        .get("text")
        .and_then(|text| text.as_str())
        .unwrap_or_default()
        .trim()
        .to_owned();
    if text.is_empty() {
        return Err("No speech was detected.".to_owned());
    }

    Ok(VoiceTranscript {
        text,
        elapsed_ms: elapsed.as_millis() as u64,
        cost_usd: payload
            .get("usage")
            .and_then(|usage| usage.get("cost"))
            .and_then(|cost| cost.as_f64()),
    })
}

/// Finds the OpenRouter key. The desktop app reuses the CLI's auth store so a
/// single `codie auth login openrouter` configures both.
fn openrouter_key() -> Option<String> {
    for variable in ["CODIE_DESKTOP_STT_KEY", "OPENROUTER_API_KEY"] {
        if let Ok(key) = std::env::var(variable) {
            let key = key.trim().to_owned();
            if !key.is_empty() {
                return Some(key);
            }
        }
    }

    let auth = codie_data_dir().join("auth.json");
    let contents = fs::read_to_string(auth).ok()?;
    let value: serde_json::Value = serde_json::from_str(&contents).ok()?;
    value
        .get("providers")?
        .get("openrouter")?
        .get("api_key")?
        .as_str()
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
}

fn codie_data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CODIE_DATA_DIR") {
        return dir.into();
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".local").join("share").join("codie")
}

/// Downsamples to the recognizer rate with a box filter, or interpolates when
/// the device runs slower than 16 kHz.
fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if input.is_empty() || from == 0 || from == to {
        return input.to_vec();
    }
    if from > to {
        let step = from as f32 / to as f32;
        let output_len = (input.len() as f32 / step).floor() as usize;
        let mut output = Vec::with_capacity(output_len);
        for index in 0..output_len {
            let start = (index as f32 * step) as usize;
            let end = (((index + 1) as f32 * step) as usize).clamp(start + 1, input.len());
            let window = &input[start..end];
            output.push(window.iter().sum::<f32>() / window.len() as f32);
        }
        output
    } else {
        let step = from as f32 / to as f32;
        let output_len = (input.len() as f32 / step).floor() as usize;
        (0..output_len)
            .map(|index| {
                let position = index as f32 * step;
                let left = (position.floor() as usize).min(input.len() - 1);
                let right = (left + 1).min(input.len() - 1);
                let fraction = position - left as f32;
                input[left] * (1.0 - fraction) + input[right] * fraction
            })
            .collect()
    }
}

/// Drops leading and trailing silence, keeping a short pad on each side so the
/// recognizer does not clip the first or last phoneme.
fn trim_silence(samples: &[f32], rate: u32) -> &[f32] {
    let window = ((rate as usize * SILENCE_WINDOW_MS as usize) / 1000).max(1);
    let mut first: Option<usize> = None;
    let mut last = 0usize;
    for (index, chunk) in samples.chunks(window).enumerate() {
        let rms =
            (chunk.iter().map(|sample| sample * sample).sum::<f32>() / chunk.len() as f32).sqrt();
        if rms > TRIM_RMS {
            if first.is_none() {
                first = Some(index);
            }
            last = index;
        }
    }

    let Some(first) = first else {
        return &[];
    };
    let pad = ((rate as usize * 150) / 1000).max(1);
    let start = (first * window).saturating_sub(pad);
    let end = (((last + 1) * window) + pad).min(samples.len());
    &samples[start..end]
}

/// Wraps mono f32 samples in a 16-bit PCM WAV container.
fn wav_bytes(samples: &[f32], rate: u32) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut bytes = Vec::with_capacity(44 + data_len as usize);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes()); // PCM
    bytes.extend_from_slice(&1u16.to_le_bytes()); // mono
    bytes.extend_from_slice(&rate.to_le_bytes());
    bytes.extend_from_slice(&(rate * 2).to_le_bytes());
    bytes.extend_from_slice(&2u16.to_le_bytes());
    bytes.extend_from_slice(&16u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    for sample in samples {
        let value = (sample.clamp(-1.0, 1.0) * 32_767.0).round() as i16;
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_level_gates_silence_and_tracks_speech() {
        assert_eq!(normalize_level(0.0), 0.0);
        assert_eq!(normalize_level(0.0001), 0.0);
        assert_eq!(normalize_level(f32::NAN), 0.0);

        let quiet = normalize_level(0.01); // about −40 dBFS
        let normal = normalize_level(0.03); // about −30 dBFS
        let loud = normalize_level(0.5); // about −6 dBFS
        assert!(quiet > 0.2 && quiet < normal);
        assert!(normal > quiet && normal < loud);
        assert!(loud >= 0.99);
        assert!(normalize_level(2.0) <= 1.0);
    }

    #[test]
    fn smooth_level_attacks_faster_than_it_releases() {
        let rise = smooth_level(0.0, 1.0, 0.01);
        let fall = 1.0 - smooth_level(1.0, 0.0, 0.01);
        assert!(rise > fall, "attack {rise} should outpace release {fall}");
        assert!((0.0..=1.0).contains(&rise));

        let settled = (0..200).fold(0.0f32, |value, _| smooth_level(value, 0.8, 0.01));
        assert!((settled - 0.8).abs() < 1e-3);
    }

    #[test]
    fn wav_header_matches_the_sample_count() {
        let bytes = wav_bytes(&[0.0, 0.5, -0.5], 16_000);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        assert_eq!(&bytes[36..40], b"data");
        assert_eq!(bytes.len(), 44 + 6);
        let data_len = u32::from_le_bytes(bytes[40..44].try_into().unwrap());
        assert_eq!(data_len, 6);
    }

    #[test]
    fn resample_downsamples_to_the_target_rate() {
        let input = vec![0.25f32; 48_000];
        let output = resample(&input, 48_000, 16_000);
        assert_eq!(output.len(), 16_000);
        assert!((output[0] - 0.25).abs() < 1e-6);
    }

    #[test]
    fn resample_keeps_same_rate_samples() {
        let input = vec![0.1f32, 0.2, 0.3];
        assert_eq!(resample(&input, 16_000, 16_000), input);
    }

    #[test]
    fn trim_silence_keeps_the_middle_and_pads_it() {
        let rate = 16_000;
        let mut samples = vec![0.0f32; rate as usize];
        let middle = rate as usize / 2..rate as usize / 2 + rate as usize / 4;
        for sample in &mut samples[middle] {
            *sample = 0.2;
        }
        let trimmed = trim_silence(&samples, rate);
        assert!(!trimmed.is_empty());
        assert!(trimmed.len() < samples.len());
        assert!(trimmed.iter().any(|sample| *sample > 0.1));
    }

    #[test]
    fn trim_silence_drops_an_entirely_quiet_clip() {
        let silence = vec![0.0f32; 16_000];
        assert!(trim_silence(&silence, 16_000).is_empty());
    }
}
