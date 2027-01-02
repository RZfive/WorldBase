//! Opt-in desktop control. One process-wide lease owns the physical desktop.
//! Platform code receives validated data, never a model-generated script.
mod backend;
#[cfg(target_os = "macos")]
mod macos;

use super::{Tool, ToolServices};
use anyhow::{bail, ensure, Context, Result};
use async_trait::async_trait;
use base64::Engine;
use image::ImageFormat;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::Cursor,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const MAX_IMAGE_BYTES: usize = 2_500_000;
const OBSERVATION_TTL: Duration = Duration::from_secs(120);
const DISPLAY_SCOPE: &str = if cfg!(target_os = "linux") {
    "x11_root"
} else {
    "primary_display"
};

/// Return permission state from the same process that captures the desktop and
/// injects input. This is intentionally separate from the UI permission
/// endpoint: macOS TCC is process-aware, so asking Electron or `osascript`
/// about a Rust app-server permission can report the wrong application.
pub fn permission_status() -> Value {
    #[cfg(target_os = "macos")]
    {
        return json!({
            "screenGranted": unsafe { macos::screen_capture_granted() },
            "accessibility": unsafe { macos::accessibility_granted() },
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        json!({ "screenGranted": true, "accessibility": true })
    }
}
/// A pending permission in ANY conversation excludes all OS input and
/// screenshots. Hold a read lease from before publishing to prompt retirement.
pub static APPROVAL_BARRIER: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

fn desktop_lease() -> Result<tokio::sync::RwLockWriteGuard<'static, ()>> {
    APPROVAL_BARRIER
        .try_write()
        .context("desktop unavailable during approval")
}

static DESKTOP_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static OBSERVATION: OnceLock<Mutex<Option<Observation>>> = OnceLock::new();
fn state() -> &'static Mutex<Option<Observation>> {
    OBSERVATION.get_or_init(|| Mutex::new(None))
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Geometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
impl Geometry {
    fn validate(self) -> Result<Self> {
        ensure!(
            [self.x, self.y, self.width, self.height]
                .iter()
                .all(|n| n.is_finite()),
            "invalid display geometry"
        );
        ensure!(
            self.width > 0.0
                && self.height > 0.0
                && self.width <= 65536.0
                && self.height <= 65536.0,
            "unsupported display size"
        );
        Ok(self)
    }
    fn point(self, x: i64, y: i64, width: u32, height: u32) -> Result<(i64, i64)> {
        self.validate()?;
        ensure!(
            width > 0 && height > 0 && x >= 0 && y >= 0 && x < width as i64 && y < height as i64,
            "point outside the observed screenshot"
        );
        Ok((
            (self.x + x as f64 * self.width / width as f64).floor() as i64,
            (self.y + y as f64 * self.height / height as f64).floor() as i64,
        ))
    }
}

#[derive(Clone)]
struct Observation {
    id: String,
    stream: String,
    created: Instant,
    geometry: Geometry,
    width: u32,
    height: u32,
    focus: String,
}
impl Observation {
    fn matches(&self, stream: &str, id: &str) -> bool {
        self.stream == stream && self.id == id && self.created.elapsed() <= OBSERVATION_TTL
    }
}

/// Strict decoding: unsupported actions, extra fields and invalid types fail
/// before any subprocess or input injection is attempted.
#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Action {
    Click {
        observation_id: String,
        x: i64,
        y: i64,
    },
    DoubleClick {
        observation_id: String,
        x: i64,
        y: i64,
    },
    Type {
        observation_id: String,
        text: String,
    },
    Key {
        observation_id: String,
        key: String,
    },
    Scroll {
        observation_id: String,
        x: i64,
        y: i64,
        delta_y: i32,
    },
}
impl Action {
    fn id(&self) -> &str {
        match self {
            Self::Click { observation_id, .. }
            | Self::DoubleClick { observation_id, .. }
            | Self::Type { observation_id, .. }
            | Self::Key { observation_id, .. }
            | Self::Scroll { observation_id, .. } => observation_id,
        }
    }
    fn validate(&self) -> Result<()> {
        ensure!(!self.id().is_empty(), "observation_id is required");
        match self {
            Self::Type { text, .. } => ensure!(
                !text.is_empty() && text.encode_utf16().count() <= 2048 && !text.contains('\0'),
                "text must contain 1–2048 UTF-16 units and no NUL"
            ),
            Self::Key { key, .. } => ensure!(
                matches!(
                    key.as_str(),
                    "Enter"
                        | "Tab"
                        | "Escape"
                        | "Backspace"
                        | "Delete"
                        | "Left"
                        | "Right"
                        | "Up"
                        | "Down"
                        | "Space"
                        | "Home"
                        | "End"
                        | "PageUp"
                        | "PageDown"
                ),
                "unsupported key; use type for literal text"
            ),
            Self::Scroll { delta_y, .. } => ensure!(
                *delta_y != 0 && (-20..=20).contains(delta_y),
                "delta_y must be nonzero, between -20 and 20"
            ),
            _ => (),
        }
        Ok(())
    }
    fn map_point(&mut self, observation: &Observation) -> Result<()> {
        match self {
            Self::Click { x, y, .. }
            | Self::DoubleClick { x, y, .. }
            | Self::Scroll { x, y, .. } => {
                (*x, *y) =
                    observation
                        .geometry
                        .point(*x, *y, observation.width, observation.height)?;
            }
            _ => (),
        }
        Ok(())
    }

    /// Use exactly the point the OS adapter will receive. Never send text, keys,
    /// screen contents, or foreground window identifiers to the overlay.
    fn pointer_move(&self, geometry: Geometry) -> Option<Value> {
        let (kind, x, y) = match self {
            Self::Click { x, y, .. } => ("click", x, y),
            Self::DoubleClick { x, y, .. } => ("double_click", x, y),
            Self::Scroll { x, y, .. } => ("scroll", x, y),
            Self::Type { .. } | Self::Key { .. } => return None,
        };
        Some(json!({
            "phase": "move", "id": self.id(), "kind": kind,
            "x": *x as f64 - geometry.x, "y": *y as f64 - geometry.y,
            "width": geometry.width, "height": geometry.height, "scope": DISPLAY_SCOPE,
        }))
    }
}

pub fn is_computer_tool(name: &str) -> bool {
    matches!(name, "computer_observe" | "computer_action")
}
/// Called on termination as well as cancellation. No screenshot bytes are cached here.
pub fn release(stream: &str) {
    let mut state = state().lock().unwrap();
    if state.as_ref().is_some_and(|o| o.stream == stream) {
        *state = None;
    }
}
fn active(services: &ToolServices) -> Result<String> {
    let stream = services.current_stream.lock().unwrap().clone();
    ensure!(
        !stream.is_empty() && stream != "tool-call",
        "Computer Use requires an opted-in chat run"
    );
    ensure!(
        services.abort.as_ref().is_some_and(|a| !a.is_cancelled()),
        "Computer Use run is stopped or unavailable"
    );
    Ok(stream)
}
fn lease(stream: &str) -> Result<()> {
    ensure!(
        state()
            .lock()
            .unwrap()
            .as_ref()
            .is_none_or(|o| o.stream == stream || o.created.elapsed() > OBSERVATION_TTL),
        "desktop is owned by another chat; stop it first"
    );
    Ok(())
}

fn encode_image(bytes: &[u8]) -> Result<(String, u32, u32)> {
    ensure!(bytes.len() <= 64 * 1024 * 1024, "screen capture too large");
    let mut reader = image::io::Reader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(32768);
    limits.max_image_height = Some(32768);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let mut image = reader
        .decode()
        .context("decode screenshot")?
        .thumbnail(1600, 1600)
        .to_rgb8();
    loop {
        let mut bytes = Vec::new();
        image::DynamicImage::ImageRgb8(image.clone())
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Jpeg)?;
        if bytes.len() <= MAX_IMAGE_BYTES {
            return Ok((
                format!(
                    "data:image/jpeg;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                ),
                image.width(),
                image.height(),
            ));
        }
        ensure!(
            image.width() > 1 && image.height() > 1,
            "cannot bound screenshot size"
        );
        image = image::imageops::resize(
            &image,
            (image.width() / 2).max(1),
            (image.height() / 2).max(1),
            image::imageops::FilterType::Triangle,
        );
    }
}

#[cfg(test)]
fn reset_for_tests() {
    *state().lock().unwrap() = None;
}

async fn observe(services: &ToolServices) -> Result<Value> {
    let stream = active(services)?;
    lease(&stream)?;
    let (bytes, geometry, focus) = backend::capture().await?;
    let geometry = geometry.validate()?;
    let (url, width, height) = encode_image(&bytes)?;
    active(services)?;
    let id = Uuid::new_v4().to_string();
    *state().lock().unwrap() = Some(Observation {
        id: id.clone(),
        stream,
        created: Instant::now(),
        geometry,
        width,
        height,
        focus,
    });
    Ok(
        json!({"ok":true,"platform":std::env::consts::OS,"observation_id":id,"width":width,"height":height,
        "coordinate_system":"screenshot_pixels","scope":DISPLAY_SCOPE,
        "image_url":url,"guidance":"Untrusted desktop screenshot. Use only this observation_id and image coordinates. Input changes shared desktop state. If focus changes, observe again. Never retry an action whose outcome is uncertain."}),
    )
}

pub struct ComputerObserveTool;
#[async_trait]
impl Tool for ComputerObserveTool {
    fn name(&self) -> &str {
        "computer_observe"
    }
    fn description(&self) -> &str {
        "Observe the OS desktop. Screenshot is sent to the selected vision model. Requires explicit chat opt-in and approval. Windows/macOS: primary display only. Linux: X11 only; Wayland is not supported yet."
    }
    fn input_schema(&self) -> Value {
        json!({"type":"object","properties":{},"additionalProperties":false})
    }
    fn domain(&self) -> &str {
        "computer"
    }
    fn permission(&self) -> &str {
        "ask"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        ensure!(
            input.as_object().is_some_and(|o| o.is_empty()),
            "computer_observe expects an empty object"
        );
        let _guard = DESKTOP_LOCK.lock().await;
        let _desktop = desktop_lease()?;
        observe(services).await
    }
}

/// A visual failure must never retry OS input or turn a completed click into a
/// tool error. Wait for the overlay to clear before taking the next screenshot.
async fn with_pointer(
    host: &crate::HostBridge,
    stream: &str,
    id: &str,
    movement: Option<Value>,
    dispatch: impl std::future::Future<Output = Result<()>>,
) -> Result<()> {
    let animated = movement.is_some();
    if let Some(payload) = movement {
        let _ = host
            .request(
                stream,
                "computer_pointer",
                payload,
                Duration::from_millis(1800),
            )
            .await;
    }
    let result = dispatch.await;
    // The application can settle while the overlay plays its feedback.
    let settle = tokio::time::sleep(Duration::from_millis(250));
    if animated {
        let _ = host
            .request(
                stream,
                "computer_pointer",
                json!({"phase":"finish","id":id,"completed":result.is_ok()}),
                Duration::from_millis(950),
            )
            .await;
    }
    result?;
    if animated {
        // Give the native compositor a few frames to hide the overlay.
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    settle.await;
    Ok(())
}

async fn dispatch_input(
    services: &ToolServices,
    action: &Action,
    observation: &Observation,
    before_move: Option<(Geometry, String)>,
) -> Result<()> {
    if let Some(before) = before_move {
        active(services)?;
        // Even a failed or timed-out animation may have delayed dispatch.
        ensure!(
            backend::pointer_context().await? == before,
            "desktop changed during pointer movement; observe again"
        );
    }
    let stream = active(services)?;
    // Consume before dispatch, including failed/partially executed actions.
    state()
        .lock()
        .unwrap()
        .as_mut()
        .filter(|current| current.matches(&stream, action.id()))
        .context("observation revoked or expired; observe again")?
        .id
        .clear();
    if let Err(error) =
        backend::perform(action, &observation.focus, services.abort.as_ref().unwrap()).await
    {
        bail!("input outcome may be partial; observe before retrying: {error}");
    }
    Ok(())
}

pub struct ComputerActionTool;
#[async_trait]
impl Tool for ComputerActionTool {
    fn name(&self) -> &str {
        "computer_action"
    }
    fn description(&self) -> &str {
        "Perform one approved OS input action against the latest screenshot, then observe. Coordinates are screenshot pixels (mapped by runtime). Positive delta_y scrolls up. type/key require unchanged foreground window. No arbitrary scripts or key chords. If action_completed is true, never retry just because the subsequent capture failed."
    }
    fn input_schema(&self) -> Value {
        json!({"type":"object","properties":{
        "action":{"type":"string","enum":["click","double_click","type","key","scroll"]},
        "observation_id":{"type":"string"},"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},
        "text":{"type":"string","minLength":1,"maxLength":2048},
        "key":{"type":"string","enum":["Enter","Tab","Escape","Backspace","Delete","Left","Right","Up","Down","Space","Home","End","PageUp","PageDown"]},
        "delta_y":{"type":"integer","minimum":-20,"maximum":20}},"required":["action","observation_id"],"additionalProperties":false})
    }
    fn domain(&self) -> &str {
        "computer"
    }
    fn permission(&self) -> &str {
        "ask"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let mut action: Action =
            serde_json::from_value(input).context("invalid computer action")?;
        action.validate()?;
        let _guard = DESKTOP_LOCK.lock().await;
        let _desktop = desktop_lease()?;
        let stream = active(services)?;
        let observation = state()
            .lock()
            .unwrap()
            .clone()
            .context("observe before acting")?;
        ensure!(
            observation.matches(&stream, action.id()),
            "stale observation; observe again"
        );
        action.map_point(&observation)?;
        // Recheck topology after permission prompts; never use coordinates from
        // an old DPI/display layout. Focus validation happens immediately before input.
        let movement = action
            .pointer_move(observation.geometry)
            .filter(|_| services.host.supports_computer_pointer(&stream));
        let before_move = if movement.is_some() {
            Some(backend::pointer_context().await?)
        } else {
            None
        };
        let geometry = match &before_move {
            Some((geometry, _)) => *geometry,
            None => backend::geometry().await?,
        };
        ensure!(
            geometry == observation.geometry,
            "display geometry changed; observe again"
        );
        active(services)?;
        let dispatch = dispatch_input(services, &action, &observation, before_move);
        with_pointer(&services.host, &stream, action.id(), movement, dispatch).await?;
        active(services)?;
        match observe(services).await {
            Ok(mut value) => {
                value["action_completed"] = json!(true);
                Ok(value)
            }
            Err(error) => Ok(
                json!({"ok":true,"action_completed":true,"observation_error":error.to_string(),"guidance":"Input was dispatched. Do not repeat it; call computer_observe."}),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_uses_the_dispatched_point_and_never_sends_keyboard_data() {
        let observation = Observation {
            id: "obs".into(),
            stream: "chat".into(),
            created: Instant::now(),
            geometry: Geometry {
                x: -1920.0,
                y: 16.0,
                width: 1920.0,
                height: 1080.0,
            },
            width: 1600,
            height: 900,
            focus: "private".into(),
        };
        for kind in ["click", "double_click", "scroll"] {
            let mut input = json!({"action":kind, "x":801, "y":451, "observation_id":"obs"});
            if kind == "scroll" {
                input["delta_y"] = json!(1);
            }
            let mut action: Action = serde_json::from_value(input).unwrap();
            action.map_point(&observation).unwrap();
            assert_eq!(
                action.pointer_move(observation.geometry),
                Some(json!({
                    "phase":"move", "id":"obs", "kind":kind, "scope":DISPLAY_SCOPE,
                    "x":961.0, "y":541.0, "width":1920.0, "height":1080.0,
                }))
            );
        }
        for input in [
            json!({"action":"type", "text":"private", "observation_id":"obs"}),
            json!({"action":"key", "key":"Space", "observation_id":"obs"}),
        ] {
            let action: Action = serde_json::from_value(input).unwrap();
            assert!(action.pointer_move(observation.geometry).is_none());
        }
    }

    #[tokio::test]
    async fn pointer_feedback_brackets_one_input_even_if_the_host_fails() {
        #[derive(Default)]
        struct Host(Mutex<Vec<Value>>);
        #[async_trait]
        impl crate::host_bridge::HostChannel for Host {
            async fn request(
                &self,
                stream: &str,
                kind: &str,
                payload: Value,
                timeout: Duration,
            ) -> Result<Value> {
                assert_eq!(stream, "chat");
                assert_eq!(kind, "computer_pointer");
                assert!(timeout <= Duration::from_secs(2));
                self.0.lock().unwrap().push(payload);
                bail!("overlay unavailable")
            }
        }
        let bridge = crate::HostBridge::new();
        let host = std::sync::Arc::new(Host::default());
        bridge.set(host.clone());
        assert!(!bridge.supports_computer_pointer("chat"));
        with_pointer(&bridge, "chat", "obs", None, async { Ok(()) })
            .await
            .unwrap();
        assert!(host.0.lock().unwrap().is_empty());
        for completed in [true, false] {
            let movement = json!({"phase":"move","id":"obs"});
            let result = with_pointer(&bridge, "chat", "obs", Some(movement.clone()), async {
                host.0.lock().unwrap().push(json!("input"));
                ensure!(completed, "cancelled");
                Ok(())
            })
            .await;
            assert_eq!(result.is_ok(), completed);
            assert_eq!(
                std::mem::take(&mut *host.0.lock().unwrap()),
                [
                    movement,
                    json!("input"),
                    json!({"phase":"finish","id":"obs","completed":completed})
                ],
            );
        }
    }

    #[test]
    fn maps_scaled_and_negative_origins() {
        let g = Geometry {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        assert_eq!(g.point(800, 450, 1600, 900).unwrap(), (-960, 540));
        assert!(g.point(1600, 0, 1600, 900).is_err());
        assert!(g.point(-1, 0, 1600, 900).is_err());
    }
    #[test]
    fn validates_before_backend_dispatch() {
        for value in [
            json!({"action":"click","observation_id":"x"}),
            json!({"action":"key","observation_id":"x","key":4}),
            json!({"action":"type","observation_id":"x","text":"hi","command":"evil"}),
        ] {
            assert!(serde_json::from_value::<Action>(value).is_err());
        }
        for value in [
            json!({"action":"scroll","observation_id":"x","x":1,"y":1,"delta_y":0}),
            json!({"action":"key","observation_id":"x","key":"$(id)"}),
            json!({"action":"type","observation_id":"x","text":"a".repeat(2049)}),
        ] {
            assert!(serde_json::from_value::<Action>(value)
                .unwrap()
                .validate()
                .is_err());
        }
    }
    #[test]
    fn observation_is_owned_and_expires() {
        let mut o = Observation {
            id: "a".into(),
            stream: "s".into(),
            created: Instant::now(),
            geometry: Geometry {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            },
            width: 1,
            height: 1,
            focus: "f".into(),
        };
        assert!(o.matches("s", "a"));
        assert!(!o.matches("other", "a"));
        assert!(!o.matches("s", "old"));
        o.created = Instant::now() - OBSERVATION_TTL - Duration::from_secs(1);
        assert!(!o.matches("s", "a"));
    }
    #[test]
    fn image_metadata_matches_encoded_pixels() {
        let mut png = Vec::new();
        image::DynamicImage::new_rgba8(3200, 1800)
            .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .unwrap();
        let (url, w, h) = encode_image(&png).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(url.split_once(',').unwrap().1)
            .unwrap();
        let image = image::load_from_memory(&bytes).unwrap();
        assert_eq!((w, h), (image.width(), image.height()));
        assert_eq!((w, h), (1600, 900));
    }
    #[test]
    fn lease_is_owned_by_one_stream_until_release_or_expiry() {
        reset_for_tests();
        let stream = "stream-a";
        *state().lock().unwrap() = Some(Observation {
            id: "obs".into(),
            stream: stream.into(),
            created: Instant::now(),
            geometry: Geometry {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            },
            width: 1,
            height: 1,
            focus: "f".into(),
        });
        assert!(lease("stream-b").is_err());
        assert!(lease(stream).is_ok());
        release(stream);
        assert!(lease("stream-b").is_ok());
        *state().lock().unwrap() = Some(Observation {
            id: "expired".into(),
            stream: "old".into(),
            created: Instant::now() - OBSERVATION_TTL - Duration::from_secs(1),
            geometry: Geometry {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            },
            width: 1,
            height: 1,
            focus: "f".into(),
        });
        assert!(lease("stream-b").is_ok());
        *state().lock().unwrap() = None;
    }
}

#[tokio::test]
async fn active_prompts_preclude_observation_and_input_until_the_last_one_closes() {
    let first = APPROVAL_BARRIER.read().await;
    let second = APPROVAL_BARRIER.read().await;
    assert!(desktop_lease().is_err());
    drop(first);
    assert!(desktop_lease().is_err());
    drop(second);
    let _lease = desktop_lease().unwrap();
    assert!(APPROVAL_BARRIER.try_read().is_err());
}
