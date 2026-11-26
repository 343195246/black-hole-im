import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/rendering.dart' show RenderAbstractViewport, RenderBox;
import 'package:material_ui/material_ui.dart';
import 'package:video_player/video_player.dart';

import 'api/fixture_attachment.dart';
import 'api/fixture_video_source.dart';
import 'api/im_api.dart';

String formatAttachmentSize(int bytes) {
  if (bytes < 1000) return '$bytes B';
  if (bytes < 1000000) return '${(bytes / 1000).toStringAsFixed(1)} KB';
  return '${(bytes / 1000000).toStringAsFixed(1)} MB';
}

class InlineVideoPlayback extends ValueNotifier<Object?> {
  InlineVideoPlayback() : super(null);

  final _visible = <Object, double>{};
  bool _foreground = true;
  Object? _viewer;
  bool _loading = false;
  bool _disposed = false;

  void setForeground(bool foreground) {
    _foreground = foreground;
    _select();
  }

  bool openViewer(Object tile) {
    if (_viewer != null || _disposed) return false;
    _viewer = tile;
    _select();
    return true;
  }

  void closeViewer(Object tile) {
    if (_viewer != tile) return;
    _viewer = null;
    _select();
  }

  void viewportChanged() {
    if (!_disposed) notifyListeners();
  }

  void update(Object tile, double fraction) {
    if (_disposed) return;
    if (fraction >= 0.5) {
      _visible[tile] = fraction;
    } else {
      _visible.remove(tile);
    }
    _select();
  }

  void _select() {
    if (_disposed) return;
    Object? selected;
    var best = 0.0;
    if (_foreground && _viewer == null) {
      for (final candidate in _visible.entries) {
        if (candidate.value > best ||
            (candidate.value == best && candidate.key == value)) {
          selected = candidate.key;
          best = candidate.value;
        }
      }
    }
    value = selected;
  }

  void preload(Object tile, Future<void> Function() load) {
    if (_loading || value != tile) return;
    _loading = true;
    unawaited(
      load().whenComplete(() {
        _loading = false;
        if (!_disposed) notifyListeners();
      }),
    );
  }

  @override
  void dispose() {
    _disposed = true;
    _visible.clear();
    super.dispose();
  }
}

class AttachmentMessage extends StatefulWidget {
  const AttachmentMessage({
    super.key,
    required this.attachment,
    required this.api,
    required this.session,
    this.inlinePlayback,
  });

  final FixtureAttachment attachment;
  final ImApi api;
  final Session session;
  final InlineVideoPlayback? inlinePlayback;

  @override
  State<AttachmentMessage> createState() => _AttachmentMessageState();
}

class _AttachmentMessageState extends State<AttachmentMessage> {
  static const _thumbnailLimit = 512000;
  bool _busy = false;
  int? _percent;
  Uint8List? _image;
  Future<Uint8List>? _thumbnail;
  VideoPlayerController? _video;
  Directory? _videoDirectory;
  FixtureVideoSource? _videoSource;
  final _coverKey = GlobalKey();
  final _videoTile = Object();
  ScrollPosition? _scrollPosition;
  Future<void>? _preparingVideo;
  Completer<void>? _cancelVideoLoad;
  HttpClient? _videoDownload;
  bool _visibilityScheduled = false;
  bool _viewing = false;
  bool _inlineFailed = false;
  bool _playingInline = false;

  FixtureAttachment get _item => widget.attachment;
  bool get _media => _item.isImage || _item.isVideo;
  bool get _autoplay => _item.isVideo && widget.inlinePlayback != null;

  String get _extension => _item.name.contains('.')
      ? _item.name.split('.').last.toUpperCase()
      : 'FILE';

  String get _kind => _item.isVideo
      ? '视频'
      : _item.isImage
      ? '图片'
      : '文件';

  IconData get _icon {
    return switch (_extension) {
      'PDF' => Icons.picture_as_pdf_outlined,
      'ZIP' || 'RAR' || '7Z' || 'TAR' => Icons.folder_zip_outlined,
      'CSV' || 'XLS' || 'XLSX' => Icons.table_chart_outlined,
      'DOC' || 'DOCX' || 'TXT' || 'MD' => Icons.description_outlined,
      'MP3' || 'WAV' || 'FLAC' => Icons.music_note_outlined,
      _ => Icons.insert_drive_file_outlined,
    };
  }

  @override
  void initState() {
    super.initState();
    if (_autoplay) widget.inlinePlayback!.addListener(_syncInlineVideo);
    if (_item.isImage && _item.size <= _thumbnailLimit) {
      final thumbnail = widget.api.downloadFixtureAttachment(
        widget.session,
        _item,
      );
      _thumbnail = thumbnail;
      unawaited(
        thumbnail.then(
          (bytes) {
            if (mounted) setState(() => _image = bytes);
          },
          onError: (Object error) {
            _thumbnail = null;
          },
        ),
      );
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_autoplay) return;
    final position = Scrollable.maybeOf(context)?.position;
    if (position != _scrollPosition) {
      _scrollPosition?.removeListener(_scheduleVisibility);
      _scrollPosition = position;
      position?.addListener(_scheduleVisibility);
    }
    _scheduleVisibility();
  }

  void _scheduleVisibility() {
    if (_visibilityScheduled) return;
    _visibilityScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _visibilityScheduled = false;
      if (!mounted) return;
      final box = _coverKey.currentContext?.findRenderObject();
      if (box is! RenderBox || !box.hasSize || box.size.isEmpty) return;
      final viewport = RenderAbstractViewport.maybeOf(box);
      if (viewport == null) return;
      final visible =
          (box.localToGlobal(Offset.zero, ancestor: viewport) & box.size)
              .intersect(viewport.paintBounds);
      final height = viewport.paintBounds.height;
      final fraction = visible.isEmpty
          ? 0.0
          : visible.height / box.size.height.clamp(0, height);
      if (fraction < 0.5) _inlineFailed = false;
      widget.inlinePlayback!.update(_videoTile, _inlineFailed ? 0 : fraction);
    });
  }

  void _syncInlineVideo() {
    _scheduleVisibility();
    if (_viewing || _inlineFailed) return;
    final playback = widget.inlinePlayback!;
    final active = playback.value == _videoTile;
    final video = _video;
    if (!active) _interruptVideoLoad();
    if (!active && _item.chunkedVideo && _videoSource != null) {
      final source = _videoSource;
      setState(() {
        _playingInline = false;
        _video = null;
        _videoSource = null;
      });
      unawaited(_disposeVideo(video, null, source));
      return;
    }
    if (video != null) {
      if (_playingInline != active) {
        _playingInline = active;
        unawaited(_setInlinePlaying(video, active));
      }
    } else if (active) {
      playback.preload(_videoTile, () async {
        try {
          await _prepareVideo();
        } on Exception {
          if (mounted && playback.value == _videoTile && !_viewing) {
            setState(() => _inlineFailed = true);
            playback.update(_videoTile, 0);
          }
        }
      });
    }
  }

  Future<void> _setInlinePlaying(VideoPlayerController video, bool play) async {
    try {
      if (play) {
        if (video.value.isCompleted) await video.seekTo(Duration.zero);
        if (_playingInline && !_viewing) await video.play();
      } else {
        await video.pause();
      }
    } on Exception {
      if (!mounted) return;
      _inlineFailed = true;
      widget.inlinePlayback!.update(_videoTile, 0);
    }
  }

  void _notice(String message) {
    if (mounted)
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));
  }

  void _interruptVideoLoad() {
    final pending = _cancelVideoLoad;
    if (pending != null && !pending.isCompleted) pending.complete();
    _videoDownload?.close(force: true);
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

  @override
  void dispose() {
    _scrollPosition?.removeListener(_scheduleVisibility);
    _interruptVideoLoad();
    if (_autoplay) {
      final playback = widget.inlinePlayback!;
      playback.removeListener(_syncInlineVideo);
      // Removing a visible child during sliver layout can select a new player.
      scheduleMicrotask(() => playback.update(_videoTile, 0));
    }
    unawaited(_disposeVideo(_video, _videoDirectory, _videoSource));
    super.dispose();
  }

  Future<void> _prepareVideo({bool userInitiated = false}) {
    if (_video != null) return Future.value();
    if (_preparingVideo case final pending?) return pending;
    final cancel = Completer<void>();
    _cancelVideoLoad = cancel;
    final pending = _loadVideo(userInitiated, cancel).whenComplete(() {
      _cancelVideoLoad = null;
      if (mounted) setState(() => _preparingVideo = null);
    });
    setState(() {
      _preparingVideo = pending;
    });
    return pending;
  }

  void _reportProgress(int loaded, int total) {
    final percent = loaded * 100 ~/ total;
    if (mounted && _percent != percent) setState(() => _percent = percent);
  }

  Future<void> _loadVideo(bool userInitiated, Completer<void> cancel) async {
    if (_item.chunkedVideo) {
      await _loadStreamedVideo(cancel);
      return;
    }
    final client = HttpClient();
    _videoDownload = client;
    Uint8List? bytes;
    try {
      bytes = await Future.any<Uint8List?>([
        widget.api.downloadFixtureAttachment(
          widget.session,
          _item,
          onProgress: userInitiated ? _reportProgress : null,
          transport: client,
        ),
        cancel.future.then((_) => null),
      ]);
    } on Exception {
      if (!cancel.isCompleted) rethrow;
    } finally {
      client.close(force: true);
      _videoDownload = null;
    }
    if (bytes == null || cancel.isCompleted || !_shouldLoadVideo) return;
    final directory = await Directory.systemTemp.createTemp(
      'black-hole-video-',
    );
    VideoPlayerController? controller;
    var adopted = false;
    try {
      // A fixed filename keeps remote names away from the filesystem path.
      final extension = switch (_extension) {
        'WEBM' => 'webm',
        'MOV' => 'mov',
        _ => 'mp4',
      };
      final file = File(
        '${directory.path}${Platform.pathSeparator}video.$extension',
      );
      await file.writeAsBytes(bytes);
      controller = VideoPlayerController.file(file);
      await Future.any([controller.initialize(), cancel.future])
          .timeout(const Duration(seconds: 15));
      if (cancel.isCompleted) return;
      await controller.setVolume(0);
      if (!mounted ||
          (!_viewing && widget.inlinePlayback?.value != _videoTile)) {
        return;
      }
      setState(() {
        _video = controller;
        _videoDirectory = directory;
      });
      adopted = true;
      if (_autoplay) _syncInlineVideo();
    } on Exception {
      if (!cancel.isCompleted) rethrow;
    } finally {
      if (!adopted) await _disposeVideo(controller, directory);
    }
  }

  bool get _shouldLoadVideo =>
      mounted && (_viewing || widget.inlinePlayback?.value == _videoTile);

  Future<void> _loadStreamedVideo(Completer<void> cancel) async {
    final source = await widget.api.openFixtureVideo(widget.session, _item);
    VideoPlayerController? controller;
    var adopted = false;
    try {
      if (cancel.isCompleted || !_shouldLoadVideo) return;
      _videoSource = source;
      controller = VideoPlayerController.networkUrl(source.url);
      await Future.any([controller.initialize(), cancel.future])
          .timeout(const Duration(seconds: 45));
      if (cancel.isCompleted) return;
      await controller.setVolume(0);
      if (!_shouldLoadVideo || _videoSource != source) return;
      final player = controller;
      player.addListener(() {
        if (mounted && _video == player && !_viewing && player.value.hasError) {
          setState(() {
            _inlineFailed = true;
            _playingInline = false;
            _video = null;
            _videoSource = null;
          });
          widget.inlinePlayback?.update(_videoTile, 0);
          unawaited(_disposeVideo(player, null, source));
        }
      });
      setState(() => _video = player);
      adopted = true;
      if (_autoplay) _syncInlineVideo();
    } on Exception {
      if (!cancel.isCompleted && _videoSource == source) rethrow;
    } finally {
      if (!adopted) {
        if (_videoSource == source) _videoSource = null;
        await _disposeVideo(controller, null, source);
      }
    }
  }

  Future<void> _load({required bool save}) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _percent = null;
    });
    try {
      if (!save && _item.isVideo) {
        await _prepareVideo(userInitiated: true);
        return;
      }
      final bytes =
          _image ??
          await (_thumbnail ??
              widget.api.downloadFixtureAttachment(
                widget.session,
                _item,
                onProgress: _reportProgress,
              ));
      if (!mounted) return;
      if (save) {
        final selected = await FilePicker.saveFile(
          fileName: _item.name,
          bytes: bytes,
        );
        if (selected != null) _notice('${_kind}已保存。');
      } else {
        setState(() => _image = bytes);
      }
    } on ImApiError catch (error) {
      _notice(error.message);
    } on Exception {
      _notice(save ? '无法保存此文件。' : '无法预览此格式，可下载后查看。');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openMedia() async {
    if (_viewing || _busy) return;
    final playback = widget.inlinePlayback;
    setState(() => _viewing = true);
    if (playback != null && !playback.openViewer(_videoTile)) {
      setState(() => _viewing = false);
      return;
    }
    _playingInline = false;
    try {
      if (_image == null && _video == null) await _load(save: false);
      if (!mounted || (_image == null && _video == null)) return;
      final video = _video;
      await video?.pause();
      await video?.setVolume(1);
      if (!mounted) return;
      final route = MaterialPageRoute<void>(
        fullscreenDialog: true,
        builder: (_) => _MediaViewer(
          name: _item.name,
          image: _image,
          video: video,
          save: () => _load(save: true),
        ),
      );
      await Navigator.of(context).push<void>(route);
      await route.completed;
    } on Exception {
      _notice('无法打开此媒体，可下载后查看。');
    } finally {
      try {
        if (mounted) await _video?.setVolume(0);
      } on Exception {
        _inlineFailed = true;
        playback?.update(_videoTile, 0);
      } finally {
        if (mounted) setState(() => _viewing = false);
        playback?.closeViewer(_videoTile);
      }
    }
  }

  Widget _progress({Color? color}) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Text(_percent == null ? '准备下载$_kind…' : '下载$_kind $_percent%'),
      LinearProgressIndicator(
        value: _percent == null ? null : _percent! / 100,
        color: color,
      ),
    ],
  );

  Widget _cover() {
    if (_autoplay) _scheduleVisibility();
    final colors = Theme.of(context).colorScheme;
    final label = _item.isVideo ? '播放视频' : '查看图片';
    final image = _image ?? _item.poster;
    final video = _viewing ? null : _video;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        ClipRRect(
          key: _coverKey,
          borderRadius: BorderRadius.circular(12),
          child: AspectRatio(
            aspectRatio: 16 / 10,
            child: Stack(
              fit: StackFit.expand,
              children: [
                ColoredBox(color: colors.surfaceContainerHighest),
                if (image != null)
                  Image.memory(
                    image,
                    fit: BoxFit.cover,
                    cacheWidth: 720,
                    errorBuilder: (_, _, _) =>
                        const Center(child: Icon(Icons.broken_image_outlined)),
                  ),
                if (video != null)
                  FittedBox(
                    fit: BoxFit.cover,
                    child: SizedBox.fromSize(
                      size: video.value.size,
                      child: VideoPlayer(video),
                    ),
                  ),
                if (video == null &&
                    _preparingVideo == null &&
                    (image == null || _item.isVideo))
                  Center(
                    child: CircleAvatar(
                      radius: 24,
                      backgroundColor: colors.surface,
                      foregroundColor: colors.primary,
                      child: Icon(
                        _item.isVideo ? Icons.play_arrow : Icons.image_outlined,
                      ),
                    ),
                  ),
                Material(
                  color: Colors.transparent,
                  child: Semantics(
                    button: true,
                    label: label,
                    child: InkWell(
                      onTap: !_busy && _item.canPreview ? _openMedia : null,
                    ),
                  ),
                ),
                if (_item.isVideo && video == null && _preparingVideo != null)
                  const _VideoBuffer(),
                if (video != null)
                  ValueListenableBuilder<VideoPlayerValue>(
                    valueListenable: video,
                    builder: (context, value, child) =>
                        value.isBuffering && _playingInline
                        ? child!
                        : const SizedBox.shrink(),
                    child: const _VideoBuffer(),
                  ),
                Positioned(
                  left: 8,
                  bottom: 8,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: Colors.black87,
                      borderRadius: BorderRadius.circular(20),
                    ),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 3,
                      ),
                      child: Text(
                        '$_kind · ${formatAttachmentSize(_item.size)}',
                        style: const TextStyle(
                          fontSize: 12,
                          color: Colors.white,
                        ),
                      ),
                    ),
                  ),
                ),
                Positioned(
                  right: 4,
                  top: 4,
                  child: IconButton(
                    tooltip: '下载媒体',
                    style: IconButton.styleFrom(
                      backgroundColor: Colors.black87,
                      foregroundColor: Colors.white,
                    ),
                    icon: const Icon(Icons.download_for_offline_outlined),
                    onPressed: _busy ? null : () => _load(save: true),
                  ),
                ),
              ],
            ),
          ),
        ),
        if (_busy) _progress(color: colors.primary),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: _media
          ? Align(
              alignment: AlignmentDirectional.centerStart,
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 360),
                child: _cover(),
              ),
            )
          : DecoratedBox(
              decoration: BoxDecoration(
                border: Border.all(color: colors.outline),
                borderRadius: BorderRadius.circular(8),
              ),
              child: Padding(
                padding: const EdgeInsets.all(8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: Icon(_icon),
                      title: Text(
                        _item.name,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                      subtitle: Text(
                        '$_extension · ${formatAttachmentSize(_item.size)}',
                      ),
                      trailing: IconButton(
                        tooltip: '下载文件',
                        icon: const Icon(Icons.file_download_outlined),
                        onPressed: _busy ? null : () => _load(save: true),
                      ),
                    ),
                    if (_busy) _progress(color: colors.onSurfaceVariant),
                  ],
                ),
              ),
            ),
    );
  }
}

class _VideoBuffer extends StatelessWidget {
  const _VideoBuffer();

  @override
  Widget build(BuildContext context) => const IgnorePointer(
    child: Center(
      child: CircleAvatar(
        radius: 22,
        backgroundColor: Colors.black87,
        child: SizedBox.square(
          dimension: 22,
          child: CircularProgressIndicator(
            color: Colors.white,
            strokeWidth: 2,
            semanticsLabel: '正在缓冲视频',
          ),
        ),
      ),
    ),
  );
}

class _MediaViewer extends StatefulWidget {
  const _MediaViewer({
    required this.name,
    required this.image,
    required this.video,
    required this.save,
  });

  final String name;
  final Uint8List? image;
  final VideoPlayerController? video;
  final Future<void> Function() save;

  @override
  State<_MediaViewer> createState() => _MediaViewerState();
}

class _MediaViewerState extends State<_MediaViewer> {
  final _transform = TransformationController();
  final _pointers = <int>{};
  Offset? _dragStart;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    if (widget.video case final video?) unawaited(video.play());
  }

  @override
  void dispose() {
    if (widget.video case final video?) unawaited(video.pause());
    _transform.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      await widget.save();
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  void _pointerDown(PointerDownEvent event) {
    _pointers.add(event.pointer);
    _dragStart =
        _pointers.length == 1 && _transform.value.getMaxScaleOnAxis() <= 1.01
        ? event.position
        : null;
  }

  void _pointerUp(PointerUpEvent event) {
    _pointers.remove(event.pointer);
    final start = _dragStart;
    _dragStart = null;
    if (start == null || _transform.value.getMaxScaleOnAxis() > 1.01) return;
    final drag = event.position - start;
    if (drag.dy > 80 && drag.dy > 1.5 * drag.dx.abs()) {
      Navigator.of(context).maybePop();
    }
  }

  @override
  Widget build(BuildContext context) {
    final image = widget.image;
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        leading: IconButton(
          tooltip: '关闭媒体查看器',
          onPressed: () => Navigator.of(context).pop(),
          icon: const Icon(Icons.close),
        ),
        title: Text(widget.name, overflow: TextOverflow.ellipsis),
        actions: [
          IconButton(
            tooltip: '保存媒体',
            onPressed: _saving ? null : _save,
            icon: const Icon(Icons.download_for_offline_outlined),
          ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: Column(
          children: [
            if (_saving) const LinearProgressIndicator(),
            Expanded(
              child: Listener(
                behavior: HitTestBehavior.opaque,
                onPointerDown: _pointerDown,
                onPointerUp: _pointerUp,
                onPointerCancel: (event) {
                  _pointers.remove(event.pointer);
                  _dragStart = null;
                },
                child: Center(
                  child: image == null
                      ? _player(widget.video!)
                      : InteractiveViewer(
                          transformationController: _transform,
                          minScale: 1,
                          maxScale: 4,
                          child: SizedBox.expand(
                            child: Image.memory(
                              image,
                              fit: BoxFit.contain,
                              errorBuilder: (_, _, _) => const Center(
                                child: Text(
                                  '无法预览该图片，可下载后查看。',
                                  style: TextStyle(color: Colors.white),
                                ),
                              ),
                            ),
                          ),
                        ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _player(VideoPlayerController video) =>
      ValueListenableBuilder<VideoPlayerValue>(
        valueListenable: video,
        builder: (context, value, child) {
          if (value.hasError) {
            return const Text(
              '无法播放此格式，可下载后查看。',
              style: TextStyle(color: Colors.white),
            );
          }
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Flexible(
                child: Center(
                  child: AspectRatio(
                    aspectRatio: value.aspectRatio,
                    child: Stack(
                      fit: StackFit.expand,
                      children: [
                        child!,
                        if (value.isBuffering) const _VideoBuffer(),
                      ],
                    ),
                  ),
                ),
              ),
              VideoProgressIndicator(video, allowScrubbing: true),
              TextButton.icon(
                onPressed: () async {
                  if (value.isPlaying) {
                    await video.pause();
                  } else {
                    if (value.isCompleted) await video.seekTo(Duration.zero);
                    await video.play();
                  }
                },
                icon: Icon(value.isPlaying ? Icons.pause : Icons.play_arrow),
                label: Text(value.isPlaying ? '暂停' : '播放'),
              ),
            ],
          );
        },
        child: VideoPlayer(video),
      );
}
