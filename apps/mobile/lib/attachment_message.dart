import 'dart:async';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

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

class InlineVideoPlayback extends ChangeNotifier {
  bool _foreground = true;
  Object? _viewer;
  bool _disposed = false;

  bool get enabled => _foreground && _viewer == null;

  void setForeground(bool foreground) {
    if (_disposed || _foreground == foreground) return;
    _foreground = foreground;
    notifyListeners();
  }

  bool openViewer(Object tile) {
    if (_viewer != null || _disposed) return false;
    _viewer = tile;
    notifyListeners();
    return true;
  }

  void closeViewer(Object tile) {
    if (_disposed || _viewer != tile) return;
    _viewer = null;
    notifyListeners();
  }

  void viewportChanged() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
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
    this.compactLabel,
    this.allowDownload = true,
  });

  final FixtureAttachment attachment;
  final ImApi api;
  final Session session;
  final InlineVideoPlayback? inlinePlayback;
  final String? compactLabel;
  final bool allowDownload;

  @override
  State<AttachmentMessage> createState() => _AttachmentMessageState();
}

class _AttachmentMessageState extends State<AttachmentMessage> {
  static const _thumbnailLimit = 512000;
  bool _busy = false;
  int? _percent;
  String? _failure;
  Uint8List? _image;
  Uint8List? _compactPoster;
  static Future<void> _thumbnailQueue = Future<void>.value();
  double? _coverAspect;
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
  bool _visible = false;
  bool _viewing = false;
  bool _inlineFailed = false;
  bool _playingInline = false;

  FixtureAttachment get _item => widget.attachment;
  bool get _media => _item.isImage || _item.isVideo;
  bool get _autoplay =>
      widget.compactLabel == null &&
      _item.isVideo &&
      widget.inlinePlayback != null;
  bool get _shouldPlayInline =>
      _visible && !_inlineFailed && widget.inlinePlayback?.enabled == true;

  // Muted Android players still contend for audio focus unless mixing is enabled.
  VideoPlayerOptions? get _videoOptions =>
      Platform.isAndroid ? VideoPlayerOptions(mixWithOthers: true) : null;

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
    if (_autoplay) widget.inlinePlayback!.addListener(_inlinePlaybackChanged);
    final poster = _item.poster;
    if (widget.compactLabel != null) {
      if (_item.isImage &&
          poster == null &&
          _item.size <= maxAttachmentPreview) {
        _thumbnailQueue = _thumbnailQueue.then((_) => _loadGridThumbnail());
      }
      return;
    }
    if (poster != null) unawaited(_measureImage(poster));
    if (_item.isImage && _item.size <= _thumbnailLimit) {
      final thumbnail = widget.api.downloadFixtureAttachment(
        widget.session,
        _item,
      );
      _thumbnail = thumbnail;
      unawaited(
        thumbnail.then(
          (bytes) {
            if (mounted) _showImage(bytes);
          },
          onError: (Object error) {
            _thumbnail = null;
          },
        ),
      );
    }
  }

  Future<void> _loadGridThumbnail() async {
    if (!mounted) return;
    try {
      final bytes = await widget.api.downloadFixtureAttachment(
        widget.session,
        _item,
      );
      if (!mounted) return;
      final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
      try {
        final descriptor = await ui.ImageDescriptor.encoded(buffer);
        try {
          final ratio = math.min(
            1.0,
            180 / math.max(descriptor.width, descriptor.height),
          );
          final codec = await descriptor.instantiateCodec(
            targetWidth: math.max(1, (ratio * descriptor.width).round()),
            targetHeight: math.max(1, (ratio * descriptor.height).round()),
          );
          try {
            final frame = await codec.getNextFrame();
            try {
              final png = await frame.image.toByteData(
                format: ui.ImageByteFormat.png,
              );
              if (mounted && png != null)
                setState(
                  () => _compactPoster = png.buffer.asUint8List(
                    png.offsetInBytes,
                    png.lengthInBytes,
                  ),
                );
            } finally {
              frame.image.dispose();
            }
          } finally {
            codec.dispose();
          }
        } finally {
          descriptor.dispose();
        }
      } finally {
        buffer.dispose();
      }
    } on Exception {
      // A tap on the tile retries the full preview.
    }
  }

  void _showImage(Uint8List bytes) {
    setState(() => _image = bytes);
    unawaited(_measureImage(bytes));
  }

  Future<void> _measureImage(Uint8List bytes) async {
    final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    try {
      final descriptor = await ui.ImageDescriptor.encoded(buffer);
      try {
        if (mounted &&
            _video == null &&
            identical(bytes, _image ?? _item.poster)) {
          setState(() => _coverAspect = descriptor.width / descriptor.height);
        }
      } finally {
        descriptor.dispose();
      }
    } on Exception {
      // The image widget retains its error placeholder.
    } finally {
      buffer.dispose();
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
              .overlaps(viewport.paintBounds);
      if (_visible == visible) return;
      _visible = visible;
      if (!visible) _inlineFailed = false;
      _syncInlineVideo();
    });
  }

  void _inlinePlaybackChanged() {
    _scheduleVisibility();
    _syncInlineVideo();
  }

  void _syncInlineVideo() {
    if (_viewing) return;
    final active = _shouldPlayInline;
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
    } else if (active && _preparingVideo == null) {
      unawaited(_startInlineVideo());
    }
  }

  Future<void> _startInlineVideo() async {
    try {
      await _prepareVideo();
    } on Exception {
      if (mounted && !_viewing && _shouldPlayInline) {
        setState(() => _inlineFailed = true);
      }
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
      if (!mounted || _video != video || _viewing) return;
      _inlineFailed = true;
      _syncInlineVideo();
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
    if (_autoplay)
      widget.inlinePlayback!.removeListener(_inlinePlaybackChanged);
    unawaited(_disposeVideo(_video, _videoDirectory, _videoSource));
    super.dispose();
  }

  Future<void> _prepareVideo({bool userInitiated = false}) {
    if (_video != null) return Future.value();
    if (_preparingVideo case final pending?) return pending;
    final cancel = Completer<void>();
    _cancelVideoLoad = cancel;
    final pending = _loadVideo(userInitiated, cancel)
        .onError<Exception>((error, stack) {
          if (!cancel.isCompleted) Error.throwWithStackTrace(error, stack);
        })
        .whenComplete(() {
          _cancelVideoLoad = null;
          if (!mounted) return;
          setState(() => _preparingVideo = null);
          if (cancel.isCompleted) _syncInlineVideo();
        });
    setState(() {
      _preparingVideo = pending;
    });
    return pending;
  }

  void _reportProgress(int loaded, int total) {
    final percent = total > 0 ? (loaded * 100 ~/ total).clamp(0, 100) : null;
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
      controller = VideoPlayerController.file(
        file,
        videoPlayerOptions: _videoOptions,
      );
      await Future.any([controller.initialize(), cancel.future])
          .timeout(const Duration(seconds: 15));
      if (cancel.isCompleted) return;
      await controller.setVolume(0);
      if (cancel.isCompleted || !_shouldLoadVideo) return;
      setState(() {
        _video = controller;
        _coverAspect = controller!.value.aspectRatio;
        _videoDirectory = directory;
      });
      adopted = true;
      if (_autoplay) _syncInlineVideo();
    } finally {
      if (!adopted) await _disposeVideo(controller, directory);
    }
  }

  bool get _shouldLoadVideo => mounted && (_viewing || _shouldPlayInline);

  Future<void> _loadStreamedVideo(Completer<void> cancel) async {
    final source = await widget.api.openFixtureVideo(widget.session, _item);
    VideoPlayerController? controller;
    var adopted = false;
    try {
      if (cancel.isCompleted || !_shouldLoadVideo) return;
      controller = VideoPlayerController.networkUrl(
        source.url,
        videoPlayerOptions: _videoOptions,
      );
      await Future.any([controller.initialize(), cancel.future])
          .timeout(const Duration(seconds: 45));
      if (cancel.isCompleted) return;
      await controller.setVolume(0);
      if (cancel.isCompleted || !_shouldLoadVideo) return;
      final player = controller;
      player.addListener(() {
        if (mounted && _video == player && !_viewing && player.value.hasError) {
          setState(() {
            _inlineFailed = true;
            _playingInline = false;
            _video = null;
            _videoSource = null;
          });
          unawaited(_disposeVideo(player, null, source));
        }
      });
      setState(() {
        _video = player;
        _coverAspect = player.value.aspectRatio;
        _videoSource = source;
      });
      adopted = true;
      if (_autoplay) _syncInlineVideo();
    } finally {
      if (!adopted) await _disposeVideo(controller, null, source);
    }
  }

  void _showFailure(String message) {
    if (mounted) setState(() => _failure = message);
  }

  Future<void> _load({
    required bool save,
    ValueChanged<String>? onFailure,
  }) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _percent = null;
      _failure = null;
    });
    try {
      if (!save && _item.isVideo) {
        if (_cancelVideoLoad?.isCompleted == true) await _preparingVideo;
        if (mounted) await _prepareVideo(userInitiated: true);
        return;
      }
      final bytes = save
          ? await widget.api.downloadFixtureAttachment(
              widget.session,
              _item,
              onProgress: _reportProgress,
              export: true,
            )
          : _image ??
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
        _showImage(bytes);
      }
    } on ImApiError catch (error) {
      (onFailure ?? _showFailure)(error.message);
    } on Exception {
      (onFailure ?? _showFailure)(save ? '无法保存此文件，可重新下载。' : '无法预览，可重试或下载后查看。');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openMedia() async {
    if (_viewing || _busy) return;
    final playback = widget.inlinePlayback;
    setState(() {
      _viewing = true;
      _failure = null;
    });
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
          save: widget.allowDownload
              ? (onFailure) => _load(save: true, onFailure: onFailure)
              : null,
        ),
      );
      await Navigator.of(context).push<void>(route);
      await route.completed;
    } on Exception {
      _showFailure('无法打开此媒体，可重试或下载后查看。');
    } finally {
      try {
        if (mounted) await _video?.setVolume(0);
      } on Exception {
        _inlineFailed = true;
      } finally {
        if (mounted)
          setState(() {
            _viewing = false;
            if (widget.compactLabel != null) _image = null;
          });
        if (widget.compactLabel != null && mounted && _video != null) {
          unawaited(_disposeVideo(_video, _videoDirectory, _videoSource));
          _video = null;
          _videoDirectory = null;
          _videoSource = null;
        }
        playback?.closeViewer(_videoTile);
      }
    }
  }

  Widget _feedback() {
    final theme = Theme.of(context);
    if (_failure case final failure?) {
      return Padding(
        padding: const EdgeInsets.only(top: 8),
        child: Semantics(
          liveRegion: true,
          child: Text(
            failure,
            style: theme.textTheme.bodySmall!.copyWith(
              color: theme.colorScheme.error,
            ),
          ),
        ),
      );
    }
    if (!_busy) return const SizedBox.shrink();
    final percent = _percent;
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ExcludeSemantics(
            child: Text(
              percent == null ? '准备下载$_kind…' : '下载$_kind $percent%',
              style: theme.textTheme.bodySmall,
            ),
          ),
          const SizedBox(height: 4),
          LinearProgressIndicator(
            value: percent == null ? null : percent / 100,
            semanticsLabel: '下载$_kind',
            semanticsValue: percent == null ? '正在准备' : '$percent%',
          ),
        ],
      ),
    );
  }

  Widget _cover(double ratio) {
    if (_autoplay) _scheduleVisibility();
    final colors = Theme.of(context).colorScheme;
    final label = _item.isVideo ? '播放视频' : '查看图片';
    final canOpen = !_busy && _item.canPreview;
    final image = _image ?? _item.poster;
    final video = _viewing ? null : _video;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        ClipRRect(
          key: _coverKey,
          borderRadius: BorderRadius.circular(12),
          child: AspectRatio(
            aspectRatio: ratio,
            child: Stack(
              fit: StackFit.expand,
              children: [
                ColoredBox(color: colors.surfaceContainerHighest),
                if (image != null)
                  Image.memory(
                    image,
                    fit: BoxFit.contain,
                    cacheWidth: 720,
                    excludeFromSemantics: true,
                    errorBuilder: (_, _, _) =>
                        const Center(child: Icon(Icons.broken_image_outlined)),
                  ),
                if (video != null)
                  FittedBox(
                    fit: BoxFit.contain,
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
                    button: _item.canPreview,
                    enabled: _item.canPreview ? canOpen : null,
                    label: _item.canPreview ? label : _item.name,
                    hint: _item.canPreview ? _item.name : null,
                    child: InkWell(onTap: canOpen ? _openMedia : null),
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
                  right: 8,
                  bottom: 8,
                  child: Align(
                    alignment: Alignment.centerLeft,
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
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 12,
                            color: Colors.white,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                if (widget.allowDownload)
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
        _feedback(),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    if (widget.compactLabel case final position?) {
      final poster = _item.poster ?? _compactPoster;
      return Material(
        color: colors.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(8),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (poster != null)
              Image(
                image: ResizeImage(
                  MemoryImage(poster),
                  width: 240,
                  height: 240,
                  policy: ResizeImagePolicy.fit,
                ),
                fit: BoxFit.cover,
                excludeFromSemantics: true,
                errorBuilder: (_, _, _) =>
                    const Icon(Icons.broken_image_outlined),
              ),
            if (_item.isVideo)
              const Center(
                child: CircleAvatar(
                  radius: 17,
                  backgroundColor: Colors.black87,
                  child: Icon(Icons.play_arrow, color: Colors.white),
                ),
              )
            else if (poster == null)
              const Center(child: Icon(Icons.image_outlined)),
            if (_busy) const Center(child: CircularProgressIndicator()),
            if (_failure != null) const Center(child: Icon(Icons.refresh)),
            Material(
              color: Colors.transparent,
              child: Semantics(
                button: true,
                label:
                    '${_item.isVideo ? '播放视频' : '查看图片'} $position，${_item.name}',
                child: InkWell(onTap: _busy ? null : _openMedia),
              ),
            ),
          ],
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: _media
          ? Align(
              alignment: AlignmentDirectional.centerStart,
              widthFactor: 1,
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 360),
                child: LayoutBuilder(
                  builder: (context, constraints) {
                    final ratio = (_coverAspect ?? 1.6).clamp(0.35, 4.0);
                    return SizedBox(
                      width: math.min(constraints.maxWidth, 300 * ratio),
                      child: _cover(ratio),
                    );
                  },
                ),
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
                      trailing: !widget.allowDownload
                          ? null
                          : IconButton(
                              tooltip: '下载文件',
                              icon: const Icon(Icons.file_download_outlined),
                              onPressed: _busy ? null : () => _load(save: true),
                            ),
                    ),
                    _feedback(),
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
  final Future<void> Function(ValueChanged<String> onFailure)? save;

  @override
  State<_MediaViewer> createState() => _MediaViewerState();
}

class _MediaViewerState extends State<_MediaViewer> {
  final _transform = TransformationController();
  final _pointers = <int>{};
  Offset? _dragStart;
  bool _saving = false;
  String? _failure;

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
    setState(() {
      _saving = true;
      _failure = null;
    });
    try {
      await widget.save!((message) {
        if (mounted) setState(() => _failure = message);
      });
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

  String _playbackTime(Duration time) {
    final minutes = time.inMinutes.remainder(60).toString().padLeft(2, '0');
    final seconds = time.inSeconds.remainder(60).toString().padLeft(2, '0');
    return time.inHours > 0
        ? '${time.inHours}:$minutes:$seconds'
        : '$minutes:$seconds';
  }

  Future<void> _seekBy(VideoPlayerController video, Duration offset) async {
    if (_failure != null) setState(() => _failure = null);
    try {
      await video.seekTo(video.value.position + offset);
    } on Exception {
      if (mounted) setState(() => _failure = '无法跳转到该位置，可重试。');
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
          if (widget.save != null)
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
            if (_saving)
              const LinearProgressIndicator(
                color: Colors.white,
                backgroundColor: Colors.white24,
                semanticsLabel: '正在保存媒体',
              ),
            if (_failure case final failure?)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    failure,
                    style: const TextStyle(color: Colors.white),
                  ),
                ),
              ),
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
                            child: Image(
                              image: ResizeImage(
                                MemoryImage(image),
                                width: 2400,
                                height: 2400,
                                policy: ResizeImagePolicy.fit,
                              ),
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

  Widget _player(
    VideoPlayerController video,
  ) => ValueListenableBuilder<VideoPlayerValue>(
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
          Semantics(
            slider: true,
            label: '视频播放进度',
            value:
                '${_playbackTime(value.position)} / ${_playbackTime(value.duration)}',
            onIncrease: value.position < value.duration
                ? () => _seekBy(video, const Duration(seconds: 5))
                : null,
            onDecrease: value.position > Duration.zero
                ? () => _seekBy(video, const Duration(seconds: -5))
                : null,
            child: ExcludeSemantics(
              child: VideoProgressIndicator(
                video,
                allowScrubbing: true,
                padding: const EdgeInsets.symmetric(
                  horizontal: 16,
                  vertical: 12,
                ),
                colors: const VideoProgressColors(
                  playedColor: Colors.white,
                  bufferedColor: Colors.white54,
                  backgroundColor: Colors.white24,
                ),
              ),
            ),
          ),
          TextButton.icon(
            style: TextButton.styleFrom(foregroundColor: Colors.white),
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
