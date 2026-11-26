import AVFoundation
import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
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
      guard call.method == "firstFrame", let path = call.arguments as? String else {
        result(FlutterMethodNotImplemented)
        return
      }
      DispatchQueue.global(qos: .userInitiated).async {
        let jpeg = Self.firstFrame(path: path)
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
    let image = UIImage(cgImage: frame)
    for quality in [CGFloat(0.63), 0.45, 0.25, 0.12] {
      if let jpeg = image.jpegData(compressionQuality: quality), jpeg.count <= 1800 {
        return jpeg
      }
    }
    return nil
  }
}
