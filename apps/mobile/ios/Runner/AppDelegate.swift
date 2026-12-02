import AVFoundation
import AudioToolbox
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
  private let chatSounds = ChatSounds()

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
    chatSounds.register(with: engineBridge.applicationRegistrar.messenger())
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
    let frameQueue = DispatchQueue(label: "blackhole.gallery-first-frame", qos: .utility)
    channel.setMethodCallHandler { call, result in
      guard ["firstFrame", "galleryFirstFrame", "imageThumbnail"].contains(call.method),
            let path = call.arguments as? String else {
        result(FlutterMethodNotImplemented)
        return
      }
      let gallery = call.method == "galleryFirstFrame"
      let video = gallery || call.method == "firstFrame"
      let queue = gallery ? frameQueue : DispatchQueue.global(qos: .userInitiated)
      queue.async {
        let jpeg = video ? Self.firstFrame(path: path, gallery: gallery) : Self.imageThumbnail(path: path)
        DispatchQueue.main.async {
          result(jpeg.map { FlutterStandardTypedData(bytes: $0) })
        }
      }
    }
  }

  private static func firstFrame(path: String, gallery: Bool) -> Data? {
    let url: URL
    if gallery {
      guard let source = URL(string: path), source.query == nil, source.fragment == nil,
            source.user == nil, source.password == nil,
            (source.isFileURL && (source.host ?? "").isEmpty) ||
            (source.scheme == "http" && source.host == "127.0.0.1" &&
             source.port != nil && source.lastPathComponent == "first-frame") else { return nil }
      url = source
    } else {
      url = URL(fileURLWithPath: path)
    }
    let asset = AVURLAsset(url: url)
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    let edge: CGFloat = gallery ? 1280 : 160
    generator.maximumSize = CGSize(width: edge, height: edge)
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = .zero
    var frame = try? generator.copyCGImage(at: .zero, actualTime: nil)
    // An edit list can place the first video sample after the asset's zero.
    if frame == nil, let start = asset.tracks(withMediaType: .video).first?.timeRange.start,
       CMTimeCompare(start, .zero) > 0 {
      frame = try? generator.copyCGImage(at: start, actualTime: nil)
    }
    guard let frame = frame else { return nil }
    return jpegThumbnail(frame, gallery: gallery)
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

  private static func jpegThumbnail(_ frame: CGImage, gallery: Bool = false) -> Data? {
    let image = UIImage(cgImage: frame)
    let qualities: [CGFloat] = gallery ? [0.84, 0.7, 0.56] : [0.63, 0.45, 0.25, 0.12]
    let maxBytes = gallery ? 1024 * 1024 : 1800
    for quality in qualities {
      if let jpeg = image.jpegData(compressionQuality: quality), jpeg.count <= maxBytes {
        return jpeg
      }
    }
    return nil
  }
}

private final class ChatSounds: NSObject {
  private var owner: Int?
  private var sound: SystemSoundID?
  private var generation = 0

  override init() {
    super.init()
    NotificationCenter.default.addObserver(self, selector: #selector(interrupted(_:)),
      name: UIApplication.willResignActiveNotification, object: nil)
  }

  @objc private func interrupted(_ notification: Notification) { stop() }

  func register(with messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(name: "blackhole/alerts", binaryMessenger: messenger)
    channel.setMethodCallHandler { [weak self] call, result in
      guard let self, let args = call.arguments as? [String: Any], let requested = args["owner"] as? Int
      else { result(FlutterMethodNotImplemented); return }
      switch call.method {
      case "stop":
        if self.owner == requested { self.stop() }
      case "play":
        guard let tone = args["tone"] as? String, ["message", "voice-call", "video-call"].contains(tone)
        else { result(FlutterMethodNotImplemented); return }
        self.play(tone, owner: requested)
      default:
        result(FlutterMethodNotImplemented)
        return
      }
      result(nil)
    }
  }

  private func play(_ tone: String, owner: Int) {
    stop()
    self.owner = owner
    let request = generation
    if tone == "message" {
      UNUserNotificationCenter.current().getNotificationSettings { settings in
        guard settings.authorizationStatus == .notDetermined || settings.soundSetting == .enabled else { return }
        DispatchQueue.main.async { [weak self] in self?.playIfCurrent(tone, request: request) }
      }
    } else {
      playIfCurrent(tone, request: request)
    }
  }

  private func playIfCurrent(_ tone: String, request: Int) {
    guard generation == request, UIApplication.shared.applicationState == .active,
          let url = Bundle.main.url(forResource: tone, withExtension: "wav") else { return }
    var id: SystemSoundID = 0
    guard AudioServicesCreateSystemSoundID(url as CFURL, &id) == kAudioServicesNoError else { return }
    sound = id
    // System UI sounds leave the shared AVAudioSession used by LiveKit alone.
    AudioServicesPlaySystemSoundWithCompletion(id) { [weak self] in
      DispatchQueue.main.async {
        if let self, self.generation == request { self.stop() }
      }
    }
  }

  private func stop() {
    generation += 1
    owner = nil
    if let id = sound { AudioServicesDisposeSystemSoundID(id) }
    sound = nil
  }
}
