import Cocoa
import FlutterMacOS

@main
class AppDelegate: FlutterAppDelegate, NSWindowDelegate {
  private var minimizeAfterFullScreen = false

  private func minimizeWindow(_ window: NSWindow) {
    // A visible, inactive window can stall before AppKit starts the Dock animation.
    window.orderOut(nil)
    window.miniaturize(nil)
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    guard !minimizeAfterFullScreen else { return false }
    if sender.styleMask.contains(.fullScreen) {
      // AppKit can only minimize the window after it leaves its full-screen Space.
      minimizeAfterFullScreen = true
      sender.toggleFullScreen(nil)
    } else {
      minimizeWindow(sender)
    }
    return false
  }

  func windowDidExitFullScreen(_ notification: Notification) {
    guard minimizeAfterFullScreen else { return }
    minimizeAfterFullScreen = false
    if let window = mainFlutterWindow { minimizeWindow(window) }
  }

  func windowDidFailToExitFullScreen(_ window: NSWindow) {
    guard minimizeAfterFullScreen else { return }
    minimizeAfterFullScreen = false
    NSApp.hide(nil)
  }

  override func applicationShouldHandleReopen(
    _ sender: NSApplication, hasVisibleWindows: Bool
  ) -> Bool {
    minimizeAfterFullScreen = false
    guard let window = mainFlutterWindow, window.isMiniaturized || !hasVisibleWindows else { return true }
    window.deminiaturize(nil)
    window.makeKeyAndOrderFront(nil)
    return false
  }

  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return false
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }
}
