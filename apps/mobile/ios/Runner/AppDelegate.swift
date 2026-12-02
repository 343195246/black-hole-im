import AVFoundation
import Flutter
import ImageIO
import UIKit
import UserNotifications

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  private var pushChannel: FlutterMethodChannel?
  private var pushToken: String?
  private var waitingForToken = [FlutterResult]()
  private var registrationAttempt = 0

  private func obtainToken(_ result: @escaping FlutterResult) {
    if let token = pushToken {
      result(["state": "ready", "token": token])
      // APNs can rotate a token while the app is installed.
      UIApplication.shared.registerForRemoteNotifications()
      return
    }
    waitingForToken.append(result)
    if waitingForToken.count > 1 { return }
    registrationAttempt += 1
    let attempt = registrationAttempt
    UIApplication.shared.registerForRemoteNotifications()
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
      if let self, self.registrationAttempt == attempt { self.finishPush(["state": "unavailable"]) }
    }
  }

  private func finishPush(_ reply: [String: String]) {
    let callbacks = waitingForToken
    waitingForToken.removeAll()
    for callback in callbacks { callback(reply) }
  }

  override func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    super.application(application, didRegisterForRemoteNotificationsWithDeviceToken: deviceToken)
    let value = deviceToken.map { String(format: "%02x", $0) }.joined()
    let previous = pushToken
    pushToken = value
    finishPush(["state": "ready", "token": value])
    if previous != value { pushChannel?.invokeMethod("tokenChanged", arguments: nil) }
  }

  override func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    super.application(application, didFailToRegisterForRemoteNotificationsWithError: error)
    pushToken = nil
    finishPush(["state": "unavailable"])
  }

  private func readPushToken(prompt: Bool, result: @escaping FlutterResult) {
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
      if settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional || settings.authorizationStatus == .ephemeral {
        DispatchQueue.main.async { self.obtainToken(result) }
      } else if prompt && settings.authorizationStatus == .notDetermined {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
          DispatchQueue.main.async {
            if granted { self.obtainToken(result) } else { result(["state": "denied"]) }
          }
        }
      } else {
        DispatchQueue.main.async { result(["state": "denied"]) }
      }
    }
  }

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    let push = FlutterMethodChannel(name: "blackhole/push", binaryMessenger: engineBridge.applicationRegistrar.messenger())
    pushChannel = push
    push.setMethodCallHandler { [weak self] call, result in
      guard call.method == "token" else { result(FlutterMethodNotImplemented); return }
      guard let self else { result(["state": "unavailable"]); return }
      self.readPushToken(prompt: call.arguments as? Bool == true, result: result)
    }
    let localState = FlutterMethodChannel(
      name: "blackhole/local-state",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    localState.setMethodCallHandler { call, result in
      guard call.method == "directory" else {
        result(FlutterMethodNotImplemented)
        return
      }
      do {
        let manager = FileManager.default
        var directory = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                        appropriateFor: nil, create: true)
          .appendingPathComponent("BlackHoleLocalState", isDirectory: true)
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try directory.setResourceValues(attributes)
        result(directory.path)
      } catch {
        result(FlutterError(code: "LOCAL_STATE_UNAVAILABLE", message: nil, details: nil))
      }
    }
    let channel = FlutterMethodChannel(
      name: "blackhole/video-poster",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    )
    channel.setMethodCallHandler { call, result in
      guard ["firstFrame", "imageThumbnail"].contains(call.method), let path = call.arguments as? String else {
        result(FlutterMethodNotImplemented)
        return
      }
      let video = call.method == "firstFrame"
      DispatchQueue.global(qos: .userInitiated).async {
        let jpeg = video ? Self.firstFrame(path: path) : Self.imageThumbnail(path: path)
        DispatchQueue.main.async {
          result(jpeg.map { FlutterStandardTypedData(bytes: $0) })
        }
      }
    }
  }

  private static func firstFrame(path: String) -> Data? {
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 160, height: 160)
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 5)
    guard let frame = try? generator.copyCGImage(at: .zero, actualTime: nil) else {
      return nil
    }
    return jpegThumbnail(frame)
  }

  private static func imageThumbnail(path: String) -> Data? {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 96
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    return jpegThumbnail(image)
  }

  private static func jpegThumbnail(_ frame: CGImage) -> Data? {
    let image = UIImage(cgImage: frame)
    for quality in [CGFloat(0.63), 0.45, 0.25, 0.12] {
      if let jpeg = image.jpegData(compressionQuality: quality), jpeg.count <= 1800 {
        return jpeg
      }
    }
    return nil
  }
}
