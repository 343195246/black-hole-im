part of 'attachment_message.dart';

final _decodedGalleryPhotos = Expando<ImageStreamCompleter>();

ImageProvider _galleryPhoto(Uint8List bytes) => _GalleryPhotoProvider(bytes);

class _GalleryPhotoProvider extends ResizeImage {
  _GalleryPhotoProvider(this.bytes)
    : super(
        MemoryImage(bytes),
        width: 2400,
        height: 2400,
        policy: ResizeImagePolicy.fit,
      );
  final Uint8List bytes;

  @override
  void resolveStreamForKey(
    ImageConfiguration configuration,
    ImageStream stream,
    ResizeImageKey key,
    ImageErrorListener handleError,
  ) {
    final pinned = _decodedGalleryPhotos[bytes];
    if (pinned == null) {
      super.resolveStreamForKey(configuration, stream, key, handleError);
    } else {
      // The framework LRU may have evicted this key while the route still
      // owns a decoder. Reinstall that stream without decoding a second time.
      final reused = PaintingBinding.instance.imageCache.putIfAbsent(
        key,
        () => pinned,
        onError: handleError,
      );
      if (reused != null) stream.setCompleter(reused);
    }
  }
}

class _ViewedPhoto {
  _ViewedPhoto(this.bytes) : cost = bytes.length + 2400 * 2400 * 4;
  final Uint8List bytes;
  int cost;
  ImageStream? stream;
  ImageStreamListener? listener;
  ImageStreamCompleterHandle? handle;

  void detach() {
    if (listener case final subscription?) stream?.removeListener(subscription);
    listener = null;
    stream = null;
  }

  void dispose() {
    detach();
    _decodedGalleryPhotos[bytes] = null;
    handle?.dispose();
    handle = null;
    unawaited(_galleryPhoto(bytes).evict());
  }
}

/// Per-route original bytes and decoded streams. Stop listening after the first
/// frame so parked GIF/WebP codecs do not keep animating offscreen.
class _ViewedPhotos {
  static const budget = 48 * 1024 * 1024;
  final _entries = <int, _ViewedPhoto>{};
  bool contains(int index) => _entries.containsKey(index);
  Uint8List? use(int index) {
    final entry = _entries.remove(index);
    if (entry == null) return null;
    _entries[index] = entry;
    return entry.bytes;
  }

  void record(int index, Uint8List bytes) {
    if (identical(_entries[index]?.bytes, bytes)) return;
    remove(index);
    final entry = _ViewedPhoto(bytes);
    if (bytes.length >= budget) return;
    entry.cost = math.min(entry.cost, budget);
    _entries[index] = entry;
    _trim();
    final stream = entry.stream = _galleryPhoto(bytes)
        .resolve(ImageConfiguration.empty);
    final listener = ImageStreamListener(
      (info, _) {
        entry.cost = bytes.length + info.sizeBytes;
        info.dispose();
        entry.handle = stream.completer?.keepAlive();
        _decodedGalleryPhotos[bytes] = stream.completer;
        entry.detach();
        _trim();
      },
      onError: (Object error, StackTrace? stack) {
        entry.detach();
        if (identical(_entries[index], entry)) remove(index);
      },
    );
    entry.listener = listener;
    stream.addListener(listener);
  }

  void _trim() {
    var size = _entries.values.fold(0, (total, entry) => total + entry.cost);
    while (_entries.length > 8 || size > budget) {
      final index = _entries.keys.first;
      size -= _entries[index]!.cost;
      remove(index);
    }
  }

  void remove(int index) => _entries.remove(index)?.dispose();
  void clear() {
    for (final entry in _entries.values) {
      entry.dispose();
    }
    _entries.clear();
  }
}

class _ViewedVideo {
  _ViewedVideo(this.player, this.directory, this.source);
  final VideoPlayerController player;
  final Directory? directory;
  final FixtureVideoSource? source;
  Uri get uri => source?.url ?? Uri.parse(player.dataSource);
  Future<void> pause() async {
    await player.pause();
    await player.setVolume(0);
  }

  Future<void> release() => _disposeVideo(player, directory, source);
}

Future<void> _disposeVideo(
  VideoPlayerController? video,
  Directory? directory, [
  FixtureVideoSource? source,
]) async {
  try {
    await video?.dispose();
  } finally {
    await source?.close();
    if (directory != null) {
      try {
        for (final file in await directory.list().toList()) {
          await file.delete();
        }
        await directory.delete();
      } on FileSystemException {
        // The OS can reclaim temporary files after the application exits.
      }
    }
  }
}
