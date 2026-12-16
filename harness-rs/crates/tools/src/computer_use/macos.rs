//! CoreGraphics and Accessibility FFI. No Apple Events or System Events access.
use super::{Action, Geometry};
use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use std::{ffi::c_void, ptr};
use tokio_util::sync::CancellationToken;
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Point {
    x: f64,
    y: f64,
}
#[repr(C)]
#[derive(Default)]
struct Size {
    width: f64,
    height: f64,
}
#[repr(C)]
#[derive(Default)]
struct Rect {
    origin: Point,
    size: Size,
}
type Event = *mut c_void;
type CFRef = *const c_void;
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> Rect;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGPreflightPostEventAccess() -> bool;
    fn CGRequestPostEventAccess() -> bool;
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateSystemWide() -> CFRef;
    fn AXUIElementCopyAttributeValue(element: CFRef, name: CFRef, value: *mut CFRef) -> i32;
    fn AXUIElementGetPid(element: CFRef, pid: *mut i32) -> i32;
    fn CGWindowListCopyWindowInfo(options: u32, relative_to: u32) -> CFRef;
    static kCGWindowNumber: CFRef;
    static kCGWindowLayer: CFRef;
    static kCGWindowOwnerPID: CFRef;
    static kCGWindowBounds: CFRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFRef, rect: *mut Rect) -> bool;
    fn CGRectIntersectsRect(a: Rect, b: Rect) -> bool;
    fn CFStringCreateWithCString(allocator: CFRef, text: *const i8, encoding: u32) -> CFRef;
    fn CFArrayGetCount(array: CFRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CFRef, index: isize) -> CFRef;
    fn CFDictionaryGetValue(dict: CFRef, key: CFRef) -> CFRef;
    fn CFNumberGetValue(number: CFRef, kind: isize, value: *mut i32) -> u8;
    fn CGEventCreateMouseEvent(
        source: *const c_void,
        kind: u32,
        point: Point,
        button: u32,
    ) -> Event;
    fn CGEventCreateKeyboardEvent(source: *const c_void, key: u16, down: bool) -> Event;
    fn CGEventCreateScrollWheelEvent2(
        source: *const c_void,
        units: u32,
        count: u32,
        w1: i32,
        w2: i32,
        w3: i32,
    ) -> Event;
    fn CGEventKeyboardSetUnicodeString(event: Event, len: usize, text: *const u16);
    fn CGEventSetIntegerValueField(event: Event, field: u32, value: i64);
    fn CGEventSetLocation(event: Event, location: Point);
    fn CGEventPost(location: u32, event: Event);
    fn CFRelease(object: *const c_void);
}
pub(super) unsafe fn screen_capture_granted() -> bool {
    CGPreflightScreenCaptureAccess()
}

pub(super) unsafe fn accessibility_granted() -> bool {
    AXIsProcessTrusted() && CGPreflightPostEventAccess()
}

// +1 Core Foundation objects only. Window dictionaries and numbers are borrowed.
struct OwnedCF(CFRef);
impl OwnedCF {
    unsafe fn take(value: CFRef) -> Option<Self> {
        (!value.is_null()).then(|| Self(value))
    }
}
impl Drop for OwnedCF {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Focus {
    display: u32,
    // Missing when no foreground window can be confirmed on the captured screen.
    keyboard: Option<(i32, i32)>,
}

impl Focus {
    fn check(&self, action: &Action, current: &Self) -> Result<()> {
        ensure!(
            self.display == current.display,
            "primary display changed; observe again"
        );
        if matches!(action, Action::Type { .. } | Action::Key { .. }) {
            ensure!(
                self.keyboard.is_some() && self.keyboard == current.keyboard,
                "foreground window changed or unavailable; focus the target on the primary display and observe again"
            );
        }
        Ok(())
    }
}

pub(super) fn focus() -> Focus {
    let display = unsafe { CGMainDisplayID() };
    Focus {
        display,
        keyboard: keyboard_target(display),
    }
}

// Ask Accessibility for the active app, then identify that app's frontmost
// normal window. Do not retain window titles or assume a PID identifies a window.
// A failed lookup still permits observation and pointing, never blind typing.
fn keyboard_target(display: u32) -> Option<(i32, i32)> {
    unsafe fn number(dict: CFRef, key: CFRef) -> Option<i32> {
        let value = CFDictionaryGetValue(dict, key);
        let mut n = 0;
        // kCFNumberSInt32Type
        (!value.is_null() && CFNumberGetValue(value, 3, &mut n) != 0).then_some(n)
    }

    // SAFETY: AXFocusedApplication returns an AXUIElement. The window list owns
    // all dictionaries for the duration of the loop. CoreGraphics specifies
    // signed 32-bit numbers for owner PID, layer and window number.
    unsafe {
        if !AXIsProcessTrusted() {
            return None;
        }
        let system = OwnedCF::take(AXUIElementCreateSystemWide())?;
        let attr = OwnedCF::take(CFStringCreateWithCString(
            ptr::null(),
            c"AXFocusedApplication".as_ptr(),
            0x0800_0100,
        ))?;
        let mut app = ptr::null();
        if AXUIElementCopyAttributeValue(system.0, attr.0, &mut app) != 0 {
            return None;
        }
        let app = OwnedCF::take(app)?;
        let mut pid = 0;
        if AXUIElementGetPid(app.0, &mut pid) != 0 || pid <= 0 {
            return None;
        }
        // OnScreenOnly | ExcludeDesktopElements, ordered front to back.
        let windows = OwnedCF::take(CGWindowListCopyWindowInfo(1 | 16, 0))?;
        for index in 0..CFArrayGetCount(windows.0) {
            let window = CFArrayGetValueAtIndex(windows.0, index);
            if number(window, kCGWindowOwnerPID) != Some(pid)
                || number(window, kCGWindowLayer) != Some(0)
            {
                continue;
            }
            let bounds = CFDictionaryGetValue(window, kCGWindowBounds);
            let mut rect = Rect::default();
            if bounds.is_null()
                || !CGRectMakeWithDictionaryRepresentation(bounds, &mut rect)
                || !CGRectIntersectsRect(rect, CGDisplayBounds(display))
            {
                // Never fall through to a background window on the primary display.
                return None;
            }
            return Some((pid, number(window, kCGWindowNumber)?));
        }
        None
    }
}

pub(super) fn geometry() -> Result<Geometry> {
    // SAFETY: no pointers or ownership are passed to these value-returning APIs.
    let rect = unsafe { CGDisplayBounds(CGMainDisplayID()) };
    Geometry {
        x: rect.origin.x,
        y: rect.origin.y,
        width: rect.size.width,
        height: rect.size.height,
    }
    .validate()
}
pub(super) fn check_capture() -> Result<()> {
    // Preflight never prompts; request so a "not-determined" app gets the
    // consent dialog, then re-check (the request returns the pre-grant state).
    if unsafe { !CGPreflightScreenCaptureAccess() } {
        unsafe { CGRequestScreenCaptureAccess() };
        ensure!(
            unsafe { CGPreflightScreenCaptureAccess() },
            "Screen Recording permission is required for WorldBase/app-server; grant it in System Settings and restart the app"
        );
    }
    Ok(())
}
fn post(event: Event) -> Result<()> {
    ensure!(!event.is_null(), "could not create native input event");
    // SAFETY: caller passes a +1 CGEventRef; post doesn't consume ownership.
    unsafe {
        CGEventPost(0, event);
        CFRelease(event)
    };
    Ok(())
}
fn mouse(kind: u32, x: i64, y: i64, click: i64) -> Result<()> {
    let event = unsafe {
        CGEventCreateMouseEvent(
            ptr::null(),
            kind,
            Point {
                x: x as f64,
                y: y as f64,
            },
            0,
        )
    };
    ensure!(!event.is_null(), "could not create mouse event");
    unsafe { CGEventSetIntegerValueField(event, 1, click) };
    post(event)
}
fn scroll_event(x: i64, y: i64, delta_y: i32) -> Result<Event> {
    let event = unsafe { CGEventCreateScrollWheelEvent2(ptr::null(), 1, 1, delta_y, 0, 0) };
    ensure!(!event.is_null(), "could not create scroll event");
    // Posting the move does not synchronously update the cursor location.
    unsafe {
        CGEventSetLocation(
            event,
            Point {
                x: x as f64,
                y: y as f64,
            },
        )
    };
    Ok(event)
}
pub(super) fn perform(action: &Action, observed: &Focus, abort: &CancellationToken) -> Result<()> {
    ensure!(!abort.is_cancelled(), "desktop control cancelled");
    if unsafe { !accessibility_granted() } {
        // Never move the mouse to trigger a prompt. The prompt itself can
        // invalidate the observation, even if permission is granted immediately.
        unsafe { CGRequestPostEventAccess() };
        bail!("Accessibility permission is required for WorldBase/app-server; grant it in System Settings and observe again");
    }
    observed.check(action, &focus())?;
    ensure!(!abort.is_cancelled(), "desktop control cancelled");
    match action {
        Action::Click { x, y, .. } | Action::DoubleClick { x, y, .. } => {
            let n = if matches!(action, Action::DoubleClick { .. }) {
                2
            } else {
                1
            };
            for count in 1..=n {
                ensure!(!abort.is_cancelled(), "cancelled");
                mouse(1, *x, *y, count)?;
                mouse(2, *x, *y, count)?;
            }
        }
        Action::Scroll { x, y, delta_y, .. } => {
            mouse(5, *x, *y, 0)?;
            post(scroll_event(*x, *y, *delta_y)?)?;
        }
        Action::Type { text, .. } => {
            // Per Unicode scalar so a surrogate pair is never split. Bound by
            // the protocol's 2048 UTF-16-unit limit; cancellation between pairs.
            for c in text.chars() {
                ensure!(!abort.is_cancelled(), "cancelled");
                let mut buf = [0u16; 2];
                let units = c.encode_utf16(&mut buf);
                for down in [true, false] {
                    let event = unsafe { CGEventCreateKeyboardEvent(ptr::null(), 0, down) };
                    ensure!(!event.is_null(), "could not create keyboard event");
                    unsafe { CGEventKeyboardSetUnicodeString(event, units.len(), units.as_ptr()) };
                    post(event)?;
                }
            }
        }
        Action::Key { key, .. } => {
            let code = match key.as_str() {
                "Enter" => 36,
                "Tab" => 48,
                "Escape" => 53,
                "Backspace" => 51,
                "Delete" => 117,
                "Left" => 123,
                "Right" => 124,
                "Up" => 126,
                "Down" => 125,
                "Space" => 49,
                "Home" => 115,
                "End" => 119,
                "PageUp" => 116,
                "PageDown" => 121,
                _ => anyhow::bail!("unsupported key"),
            };
            post(unsafe { CGEventCreateKeyboardEvent(ptr::null(), code, true) })?;
            post(unsafe { CGEventCreateKeyboardEvent(ptr::null(), code, false) })?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typing_requires_the_same_identifiable_window_not_just_the_same_pid() {
        let observed = Focus {
            display: 1,
            keyboard: Some((42, 10)),
        };
        let changed = Focus {
            display: 1,
            keyboard: Some((42, 11)),
        };
        let unknown = Focus {
            display: 1,
            keyboard: None,
        };
        let saved = serde_json::to_string(&observed).unwrap();
        for action in [
            Action::Key {
                observation_id: "obs".into(),
                key: "Enter".into(),
            },
            Action::Type {
                observation_id: "obs".into(),
                text: "输入".into(),
            },
        ] {
            assert!(observed
                .check(&action, &serde_json::from_str(&saved).unwrap())
                .is_ok());
            assert!(observed.check(&action, &changed).is_err());
            assert!(observed.check(&action, &unknown).is_err());
            assert!(unknown.check(&action, &unknown).is_err());
        }
    }

    #[test]
    fn pointing_can_change_focus_but_not_target_a_replaced_primary_display() {
        let action = Action::Click {
            observation_id: "obs".into(),
            x: 400,
            y: 200,
        };
        let observed = Focus {
            display: 1,
            keyboard: None,
        };
        let mut current = Focus {
            display: 1,
            keyboard: Some((42, 10)),
        };
        assert!(observed.check(&action, &current).is_ok());
        current.display = 2;
        assert!(observed.check(&action, &current).is_err());
    }

    #[test]
    fn unposted_scroll_event_has_explicit_coordinates_and_signed_lines() {
        extern "C" {
            fn CGEventGetLocation(event: Event) -> Point;
            fn CGEventGetIntegerValueField(event: Event, field: u32) -> i64;
        }
        // Inspect only the in-memory event. Never post it or request permissions.
        for lines in [4, -3] {
            let event = scroll_event(515, 342, lines).unwrap();
            unsafe {
                let location = CGEventGetLocation(event);
                let delta = CGEventGetIntegerValueField(event, 11);
                CFRelease(event);
                assert_eq!((location.x, location.y), (515.0, 342.0));
                assert_eq!(delta, i64::from(lines));
            }
        }
    }
}
