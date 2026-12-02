part of 'attachment_message.dart';

/// Display-sized opening frames for this gallery only. The message poster is
/// sized for the conversation grid and must never be stretched to fullscreen.
class _GalleryVideoCovers {
  final _frames = <int, Uint8List>{};
  final _pending = <int, Future<Uint8List?>>{};
  int _bytes = 0;

  bool contains(int index) => _frames.containsKey(index);

  Uint8List? find(int index) {
    final frame = _frames.remove(index);
    if (frame != null) _frames[index] = frame;
    return frame;
  }

  Future<Uint8List?> load(int index, Future<Uint8List?> Function() extract) {
    final cached = find(index);
    if (cached != null) return Future.value(cached);
    final pending = _pending[index];
    if (pending != null) return pending;
    late final Future<Uint8List?> request;
    request = Future.sync(extract)
        .then((frame) {
          if (!identical(_pending[index], request) || frame == null)
            return null;
          _frames[index] = frame;
          _bytes += frame.length;
          while (_frames.length > 8 || _bytes > 4 * 1024 * 1024) {
            remove(_frames.keys.first);
          }
          return frame;
        }, onError: (Object _) => null)
        .whenComplete(() {
          if (identical(_pending[index], request)) _pending.remove(index);
        });
    return _pending[index] = request;
  }

  void cancel(int index) {
    _pending.remove(index);
  }

  void remove(int index) {
    cancel(index);
    final frame = _frames.remove(index);
    if (frame != null) {
      _bytes -= frame.length;
      unawaited(MemoryImage(frame).evict());
    }
  }

  void clear() {
    _pending.clear();
    for (final index in _frames.keys.toList()) {
      remove(index);
    }
  }
}
