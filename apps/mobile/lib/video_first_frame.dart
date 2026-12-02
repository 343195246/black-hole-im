import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/services.dart' show MethodChannel;

import 'api/fixture_video_source.dart';

const _posterChannel = MethodChannel('blackhole/video-poster');
const maxFirstFrameBytes = 1024 * 1024;

/// Extracts the opening frame from an already-authorized playback source.
/// The JPEG is kept in memory and is independent of the small message poster.
Future<Uint8List?> loadVideoFirstFrame(Uri playbackSource) async {
  if (playbackSource.hasQuery ||
      playbackSource.hasFragment ||
      playbackSource.userInfo.isNotEmpty) {
    return null;
  }
  var source = playbackSource;
  if (source.scheme == 'http' &&
      source.host == '127.0.0.1' &&
      source.hasPort &&
      source.port > 0 &&
      source.pathSegments.length == 1 &&
      source.pathSegments.single.isNotEmpty) {
    source = firstFrameProbeUri(source);
  } else if (source.scheme != 'file' ||
      source.host.isNotEmpty ||
      !source.hasAbsolutePath ||
      source.pathSegments.isEmpty) {
    return null;
  }
  try {
    final jpeg = await _posterChannel
        .invokeMethod<Uint8List>('galleryFirstFrame', source.toString())
        .timeout(const Duration(seconds: 6));
    if (jpeg == null ||
        jpeg.length < 4 ||
        jpeg.length > maxFirstFrameBytes ||
        jpeg[0] != 0xff ||
        jpeg[1] != 0xd8 ||
        jpeg[jpeg.length - 2] != 0xff ||
        jpeg.last != 0xd9) {
      return null;
    }
    return jpeg;
  } on Exception {
    // The gallery can wait for the player's first frame when extraction fails.
    return null;
  }
}
