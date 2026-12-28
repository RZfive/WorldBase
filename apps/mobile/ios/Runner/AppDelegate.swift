import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    // The embedded store must never save a new provider key to a directory
    // that iOS would include in a backup. Check this before starting Flutter.
    setenv("WORLDBASE_IOS_CONNECT_EXCLUDED", prepareConnectStorage() ? "1" : "0", 1)
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  // Match getApplicationSupportDirectory() and the embedded Rust group
  // store. Device credentials must be enrolled again on a replacement phone.
  private func prepareConnectStorage() -> Bool {
    do {
      let files = FileManager.default
      let support = try files.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                  appropriateFor: nil, create: true)
      var folder = support.appendingPathComponent("online-groups/connect", isDirectory: true)
      try files.createDirectory(at: folder, withIntermediateDirectories: true,
                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
      let properties = try folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
      guard properties.isDirectory == true, properties.isSymbolicLink != true else { return false }
      try files.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
                               .posixPermissions: 0o700], ofItemAtPath: folder.path)
      var policy = URLResourceValues()
      policy.isExcludedFromBackup = true
      try folder.setResourceValues(policy)
      folder.removeAllCachedResourceValues()
      return try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true
    } catch {
      NSLog("WorldBase could not prepare device-only Connect storage")
      return false
    }
  }

  private var vaultVisible = false
  private var privacyCovers = [UIView]()

  @objc private func shieldVault() {
    guard vaultVisible, privacyCovers.isEmpty else { return }
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
      for window in scene.windows where window.isKeyWindow {
        let cover = UIView(frame: window.bounds)
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.backgroundColor = .systemBackground
        window.addSubview(cover)
        privacyCovers.append(cover)
      }
    }
  }

  @objc private func unshieldVault() {
    privacyCovers.forEach { $0.removeFromSuperview() }
    privacyCovers.removeAll()
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    NotificationCenter.default.addObserver(self, selector: #selector(shieldVault),
        name: UIApplication.willResignActiveNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(unshieldVault),
        name: UIApplication.didBecomeActiveNotification, object: nil)
    let privacy = FlutterMethodChannel(name: "worldbase/vault-privacy",
        binaryMessenger: engineBridge.applicationRegistrar.messenger())
    privacy.setMethodCallHandler { [weak self] call, result in
      switch call.method {
      case "visible":
        self?.vaultVisible = call.arguments as? Bool == true
        result(nil)
      case "copy":
        guard let code = call.arguments as? String,
              code.range(of: "^WBPQ1-[A-Za-z0-9_-]{86}$", options: .regularExpression) != nil else {
          result(FlutterError(code: "invalid", message: "Invalid recovery code", details: nil))
          return
        }
        UIPasteboard.general.setItems([["public.utf8-plain-text": code]], options: [
          .localOnly: true, .expirationDate: Date().addingTimeInterval(90)
        ])
        result(nil)
      default: result(FlutterMethodNotImplemented)
      }
    }
  }
}
