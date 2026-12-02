import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

import 'api/fixture_attachment.dart';
import 'api/im_api.dart';

typedef TileVisibility = ({double fraction, double distance, int pixels});
const hiddenMediaTile = (fraction: 0.0, distance: 0.0, pixels: 0);

class _Tile {
  _Tile(this.canPlay, this.measure, this.update);
  final bool Function() canPlay;
  TileVisibility Function() measure;
  final void Function(int pixels, bool play, bool mayLoad) update;
  int pixels = 0;
  bool playing = false;
  bool loading = true;

  void apply(int target, bool play, {bool mayLoad = true}) {
    if (pixels == target && playing == play && loading == mayLoad) return;
    pixels = target;
    playing = play;
    loading = mayLoad;
    update(target, play, mayLoad);
  }
}

/// The conversation owns its playback slots, pending previews and decoded pixels.
class InlineVideoPlayback {
  final _tiles = <Object, _Tile>{};
  final thumbnails = TimelineThumbnails();
  final _releasing = <Future<void>>{};
  ScrollPosition? _scroll;
  bool _foreground = true;
  Object? _viewer;
  bool _scheduled = false;
  bool _disposed = false;
  bool get enabled => !_disposed && _foreground && _viewer == null;
  bool get _moving => _scroll?.isScrollingNotifier.value == true;

  Future<void>? get releasingPlayers =>
      _releasing.isEmpty ? null : Future.wait(_releasing.toList()).then((_) {});

  void retire(Future<void> future) {
    final settled = future.then<void>((_) {}, onError: (Object _) {});
    _releasing.add(settled);
    settled.then((_) => _releasing.remove(settled));
  }

  void track(
    Object token,
    ScrollPosition? position, {
    required bool Function() canPlay,
    required TileVisibility Function() measure,
    required void Function(int, bool, bool) update,
  }) {
    if (_disposed) return;
    _tiles.putIfAbsent(token, () => _Tile(canPlay, measure, update)).measure =
        measure;
    if (!identical(position, _scroll)) {
      _detachScroll();
      _scroll = position;
      position?.addListener(viewportChanged);
      position?.isScrollingNotifier.addListener(viewportChanged);
    }
    viewportChanged();
  }

  void forget(Object token) {
    _tiles.remove(token);
    if (_tiles.isEmpty) _detachScroll();
    viewportChanged();
  }

  void _detachScroll() {
    _scroll?.removeListener(viewportChanged);
    _scroll?.isScrollingNotifier.removeListener(viewportChanged);
    _scroll = null;
  }

  void setForeground(bool value) {
    if (_foreground == value || _disposed) return;
    _foreground = value;
    if (!value) thumbnails.clear();
    if (!value &&
        WidgetsBinding.instance.schedulerPhase !=
            SchedulerPhase.persistentCallbacks) {
      for (final tile in _tiles.values) {
        tile.apply(0, false, mayLoad: false);
      }
    }
    viewportChanged();
  }

  bool openViewer(Object token) {
    if (_viewer != null || _disposed) return false;
    _viewer = token;
    for (final tile in _tiles.values) {
      tile.apply(tile.pixels, false, mayLoad: false);
    }
    return true;
  }

  void closeViewer(Object token) {
    if (_viewer != token) return;
    _viewer = null;
    viewportChanged();
  }

  void viewportChanged() {
    if (_scheduled || _disposed) return;
    _scheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _scheduled = false;
      if (_disposed) return;
      if (!_foreground || _viewer != null || _moving) {
        for (final tile in _tiles.values) {
          tile.apply(_foreground ? tile.pixels : 0, false, mayLoad: false);
        }
        return;
      }
      final visible = <_Tile, TileVisibility>{};
      for (final tile in _tiles.values) {
        final extent = tile.measure();
        if (extent.fraction > 0) visible[tile] = extent;
      }
      final videos = visible.keys.where((tile) => tile.canPlay()).toList()
        ..sort((a, b) {
          final visibleArea = visible[b]!.fraction.compareTo(
            visible[a]!.fraction,
          );
          return visibleArea != 0
              ? visibleArea
              : visible[a]!.distance.compareTo(visible[b]!.distance);
        });
      final playing = videos.take(2).toSet();
      // Release former players before granting newly visible ones a slot.
      for (final tile in _tiles.values.where(
        (tile) => !playing.contains(tile),
      )) {
        tile.apply(visible[tile]?.pixels ?? 0, false);
      }
      for (final tile in playing) {
        tile.apply(visible[tile]!.pixels, true);
      }
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  void dispose() {
    _disposed = true;
    _detachScroll();
    _tiles.clear();
    thumbnails.dispose();
  }
}

typedef _ThumbKey = (ImApi, String, String, String, int);

class _PreviewJob {
  _PreviewJob(this.api, this.session, this.item, this.pixels);
  final ImApi api;
  final Session session;
  final FixtureAttachment item;
  final int pixels;
  final result = Completer<ui.Image?>();
  HttpClient? client;
  bool cancelled = false;
  void cancel() {
    cancelled = true;
    client?.close(force: true);
    if (!result.isCompleted) result.complete(null);
  }
}

/// At most two original photo transfers, with an oversized photo running alone.
class TimelineThumbnails {
  static const _budget = 16 * 1024 * 1024;
  final _images = LinkedHashMap<_ThumbKey, ui.Image>();
  final _pending = LinkedHashMap<Object, _PreviewJob>();
  final _active = <Object, _PreviewJob>{};
  int _retained = 0;
  bool _disposed = false;
  int get retainedBytes => _retained;

  Future<ui.Image?> load(
    Object token,
    ImApi api,
    Session session,
    FixtureAttachment item,
    int pixels,
  ) {
    if (_disposed) return Future.value();
    cancel(token);
    final job = _PreviewJob(api, session, item, pixels);
    _pending[token] = job;
    _drain();
    return job.result.future;
  }

  void cancel(Object token) {
    _pending.remove(token)?.cancel();
    _active[token]?.cancel();
  }

  void _drain() {
    if (_disposed) return;
    while (_active.length < 2 && _pending.isNotEmpty) {
      final token = _pending.keys.first;
      final job = _pending[token]!;
      if (_active.containsKey(token) ||
          (_active.isNotEmpty &&
              _active.values.fold(job.item.size, (n, j) => n + j.item.size) >
                  _budget))
        return;
      _pending.remove(token);
      _active[token] = job;
      unawaited(_run(token, job));
    }
  }

  Future<void> _run(Object token, _PreviewJob job) async {
    final key = (
      job.api,
      job.session.accessToken,
      job.item.id,
      base64Encode([...job.item.key, ...job.item.nonce]),
      job.pixels,
    );
    ui.Image? decoded;
    try {
      if (_images.containsKey(key)) {
        try {
          await job.api.authorizeAttachmentPreview(job.session, job.item);
          if (job.cancelled) return;
          final cached = _images.remove(key);
          if (cached != null) {
            _images[key] = cached;
            job.result.complete(cached.clone());
            return;
          }
        } on ImApiError catch (error) {
          if (error.code != 'NETWORK' || job.cancelled) rethrow;
          // The regular preview path checks the encrypted offline cache for
          // this account and device when the node cannot be reached.
        }
      }
      final client = job.client = HttpClient();
      final bytes = await job.api.downloadFixtureAttachment(
        job.session,
        job.item,
        transport: client,
      );
      if (job.cancelled) return;
      final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
      try {
        final descriptor = await ui.ImageDescriptor.encoded(buffer);
        try {
          final w = descriptor.width, h = descriptor.height;
          final scale = math.min(
            1.0,
            math.min(job.pixels / math.min(w, h), 1536 / math.max(w, h)),
          );
          final codec = await descriptor.instantiateCodec(
            targetWidth: math.max(1, (w * scale).round()),
            targetHeight: math.max(1, (h * scale).round()),
          );
          try {
            decoded = (await codec.getNextFrame()).image;
          } finally {
            codec.dispose();
          }
        } finally {
          descriptor.dispose();
        }
      } finally {
        buffer.dispose();
      }
      if (job.cancelled) return;
      _evict(key);
      final image = decoded;
      _images[key] = image;
      decoded = null;
      _retained += image.width * image.height * 4;
      job.result.complete(image.clone());
      while (_retained > _budget) {
        _evict(_images.keys.first);
      }
    } on ImApiError catch (error) {
      if (error.status == 403 || error.status == 404) {
        for (final entry in [..._pending.entries, ..._active.entries]) {
          final other = entry.value;
          if (!identical(job, other) &&
              other.api == job.api &&
              other.session.accessToken == job.session.accessToken &&
              other.item.id == job.item.id) {
            cancel(entry.key);
          }
        }
        for (final entry
            in _images.keys
                .where(
                  (k) => k.$1 == key.$1 && k.$2 == key.$2 && k.$3 == key.$3,
                )
                .toList()) {
          _evict(entry);
        }
      }
    } on Exception {
      // The small embedded poster stays visible. A tap can retry the original.
    } finally {
      decoded?.dispose();
      job.client?.close(force: true);
      if (!job.result.isCompleted) job.result.complete(null);
      _active.remove(token);
      _drain();
    }
  }

  void _evict(_ThumbKey key) {
    final image = _images.remove(key);
    if (image == null) return;
    _retained -= image.width * image.height * 4;
    image.dispose();
  }

  void forgetAttachments(Iterable<String> ids) {
    final removed = ids.toSet();
    for (final entry in [..._pending.entries, ..._active.entries]) {
      if (removed.contains(entry.value.item.id)) cancel(entry.key);
    }
    for (final key
        in _images.keys.where((key) => removed.contains(key.$3)).toList()) {
      _evict(key);
    }
  }

  void clear() {
    for (final job in [..._pending.values, ..._active.values]) {
      job.cancel();
    }
    _pending.clear();
    for (final key in _images.keys.toList()) {
      _evict(key);
    }
  }

  void dispose() {
    _disposed = true;
    clear();
  }
}
