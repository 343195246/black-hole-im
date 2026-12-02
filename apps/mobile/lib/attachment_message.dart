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
import 'timeline_media.dart';
import 'video_first_frame.dart';
export 'timeline_media.dart' show InlineVideoPlayback;

part 'media_gallery.dart';
part 'gallery_replay.dart';
part 'gallery_video_covers.dart';

ImageProvider _embeddedCover(Uint8List bytes) => ResizeImage(
  MemoryImage(bytes),
  width: 240,
  height: 240,
  policy: ResizeImagePolicy.fit,
);

String formatAttachmentSize(int bytes) {
  if (bytes < 1000) return '$bytes B';
  if (bytes < 1000000) return '${(bytes / 1000).toStringAsFixed(1)} KB';
  return '${(bytes / 1000000).toStringAsFixed(1)} MB';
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
    this.onOpenGallery,
  }) : _gallery = null,
       _galleryIndex = null;

  const AttachmentMessage._galleryPage({
    required super.key,
    required this.attachment,
    required this.api,
    required this.session,
    required this.allowDownload,
    required _MediaGalleryState gallery,
    required int index,
  }) : _gallery = gallery,
       _galleryIndex = index,
       inlinePlayback = null,
       compactLabel = null,
       onOpenGallery = null;

  final FixtureAttachment attachment;
  final ImApi api;
  final Session session;
  final InlineVideoPlayback? inlinePlayback;
  final String? compactLabel;
  final bool allowDownload;
  final Future<void> Function()? onOpenGallery;
  final _MediaGalleryState? _gallery;
  final int? _galleryIndex;

  @override
  State<AttachmentMessage> createState() => _AttachmentMessageState();
}

class _AttachmentMessageState extends State<AttachmentMessage> {
  static const _thumbnailLimit = 512000;
  static const _swipePreviewLimit = 8 * 1024 * 1024;
  bool _busy = false;
  int? _percent;
  String? _failure;
  Uint8List? _image;
  Uint8List? _firstFrame;
  ui.Image? _sharpCover;
  int _sharpPixels = 0;
  Timer? _dwell;
  int _generation = 0;
  InlineVideoPlayback? _timeline;
  double? _coverAspect;
  Future<Uint8List>? _thumbnail;
  VideoPlayerController? _video;
  Directory? _videoDirectory;
  FixtureVideoSource? _videoSource;
  final _coverKey = GlobalKey();
  final _videoTile = Object();
  Future<void>? _preparingVideo;
  Completer<void>? _cancelVideoLoad;
  HttpClient? _videoDownload;
  bool _videoSlot = false;
  bool _viewing = false;
  bool _initializingDecoder = false;
  HttpClient? _galleryImageDownload;
  int _galleryGeneration = 0;
  Future<void>? _warmFrameTicket;
  bool _inlineFailed = false;
  bool _playingInline = false;

  FixtureAttachment get _item => widget.attachment;
  bool get _media => _item.isImage || _item.isVideo;
  bool get _autoplay => _item.isVideo && widget.inlinePlayback != null;
  bool get _shouldPlayInline =>
      _videoSlot && !_inlineFailed && widget.inlinePlayback?.enabled == true;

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
    if (widget._gallery case final gallery?) {
      gallery._mountedPages.add(this);
      _startGalleryPreview();
      return;
    }
    if (widget.inlinePlayback != null && _media) return;
    final poster = _item.poster;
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
    final timeline = widget.inlinePlayback;
    if (!_media || timeline == null || widget._gallery != null) return;
    if (_timeline != timeline) _timeline?.forget(_videoTile);
    _timeline = timeline;
    final dpr = MediaQuery.devicePixelRatioOf(context);
    final screen = MediaQuery.sizeOf(context);
    timeline.track(
      _videoTile,
      Scrollable.maybeOf(context)?.position,
      canPlay: () => _item.isVideo && !_inlineFailed,
      measure: () => _measureTile(dpr, screen),
      update: _visibilityChanged,
    );
  }

  TileVisibility _measureTile(double dpr, Size screen) {
    final box = _coverKey.currentContext?.findRenderObject();
    if (box is! RenderBox || !box.hasSize || box.size.isEmpty)
      return hiddenMediaTile;
    final viewport = RenderAbstractViewport.maybeOf(box);
    final bounds = viewport?.paintBounds ?? (Offset.zero & screen);
    final rect = box.localToGlobal(Offset.zero, ancestor: viewport) & box.size;
    final intersection = rect.intersect(bounds);
    if (intersection.isEmpty) return hiddenMediaTile;
    final pixels = ((box.size.longestSide * dpr / 32).ceil() * 32).clamp(
      32,
      1280,
    );
    return (
      fraction:
          intersection.width * intersection.height / (rect.width * rect.height),
      distance: (rect.center - bounds.center).distanceSquared,
      pixels: pixels,
    );
  }

  void _visibilityChanged(int pixels, bool play, bool mayLoad) {
    if (!mounted) return;
    _dwell?.cancel();
    final generation = ++_generation;
    final timeline = _timeline!;
    timeline.thumbnails.cancel(_videoTile);
    if (pixels == 0 || !play) {
      _videoSlot = false;
      _syncInlineVideo();
      if (pixels == 0) {
        _inlineFailed = false;
        final old = _sharpCover;
        if (old != null) {
          setState(() => _sharpCover = null);
          old.dispose();
        }
        return;
      }
    }
    if (!mayLoad ||
        (_item.isImage && _sharpCover != null && _sharpPixels == pixels))
      return;
    void start() {
      if (!mounted || generation != _generation) return;
      if (_item.isVideo) {
        _videoSlot = play;
        _syncInlineVideo();
      } else if (_item.isImage) {
        unawaited(
          timeline.thumbnails
              .load(_videoTile, widget.api, widget.session, _item, pixels)
              .then((image) {
                if (!mounted || generation != _generation) {
                  image?.dispose();
                  return;
                }
                final old = _sharpCover;
                if (image == null && old == null) return;
                setState(() {
                  _sharpCover = image;
                  _sharpPixels = pixels;
                  if (image != null) _coverAspect = image.width / image.height;
                });
                old?.dispose();
              }),
        );
      }
    }

    if (widget.compactLabel != null || _item.isImage) {
      _dwell = Timer(const Duration(milliseconds: 140), start);
    } else {
      start();
    }
  }

  void _syncInlineVideo() {
    if (_viewing) return;
    final active = _shouldPlayInline;
    final video = _video;
    if (!active) _interruptVideoLoad();
    if (!active && video != null) {
      final source = _videoSource;
      final directory = _videoDirectory;
      setState(() {
        _playingInline = false;
        _video = null;
        _videoSource = null;
        _videoDirectory = null;
      });
      _releasePlayer(video, directory, source);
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
        _timeline?.viewportChanged();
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
      _timeline?.viewportChanged();
    }
  }

  void _notice(String message) {
    if (mounted)
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));
  }

  void _interruptVideoLoad() {
    final pending = _cancelVideoLoad;
    if (pending != null && !pending.isCompleted) {
      pending.complete();
      if (_preparingVideo case final task?) _timeline?.retire(task);
    }
    _videoDownload?.close(force: true);
  }

  void _releasePlayer(
    VideoPlayerController? video,
    Directory? directory,
    FixtureVideoSource? source,
  ) {
    if (video == null && directory == null && source == null) return;
    final release = _disposeVideo(video, directory, source);
    if (_timeline case final timeline?) {
      timeline.retire(release);
    } else {
      unawaited(release);
    }
  }

  @override
  void dispose() {
    _galleryImageDownload?.close(force: true);
    _dwell?.cancel();
    _timeline?.thumbnails.cancel(_videoTile);
    _timeline?.forget(_videoTile);
    _sharpCover?.dispose();
    _interruptVideoLoad();
    if (widget._gallery case final gallery?) {
      _retireGalleryPage();
      gallery._mountedPages.remove(this);
    } else {
      _releasePlayer(_video, _videoDirectory, _videoSource);
    }
    super.dispose();
  }

  void _retireGalleryPage({bool keepVideo = false}) {
    _firstFrame = null;
    _warmFrameTicket = null;
    if (!_viewing) return;
    _viewing = false;
    _galleryGeneration++;
    _busy = false;
    final gallery = widget._gallery!;
    _galleryImageDownload?.close(force: true);
    _galleryImageDownload = null;
    _interruptVideoLoad();
    if (_video case final player?) {
      final ready = _ViewedVideo(player, _videoDirectory, _videoSource);
      if (keepVideo) {
        gallery._park(widget._galleryIndex!, ready);
      } else {
        gallery._retiring(ready.release());
      }
    } else if (_initializingDecoder && _preparingVideo != null) {
      gallery._retiring(_preparingVideo!);
    }
    _video = null;
    _videoDirectory = null;
    _videoSource = null;
    if (_image != null && !gallery._photos.contains(widget._galleryIndex!)) {
      unawaited(_galleryPhoto(_image!).evict());
    }
    _image = null;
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
          _initializingDecoder = false;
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
    if (_timeline?.releasingPlayers case final releasing?) {
      await releasing;
      if (cancel.isCompleted || !_shouldLoadVideo) return;
    }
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
      if (cancel.isCompleted || !_shouldLoadVideo) return;
      if (widget._gallery != null) _requestFirstFrame(file.uri);
      _initializingDecoder = true;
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

  bool get _showingGalleryPage {
    final gallery = widget._gallery;
    return gallery != null &&
        gallery._foreground &&
        (gallery._index == widget._galleryIndex ||
            gallery._incomingPage == widget._galleryIndex);
  }

  void _restoreFirstFrame() {
    if (!_showingGalleryPage) return;
    final frame = widget._gallery!._frames.find(widget._galleryIndex!);
    if (frame != null && !identical(_firstFrame, frame)) {
      setState(() => _firstFrame = frame);
    }
  }

  void _requestFirstFrame(Uri playbackSource) {
    final gallery = widget._gallery;
    if (gallery == null || !_showingGalleryPage) return;
    final index = widget._galleryIndex!;
    gallery._frames.load(index, () => loadVideoFirstFrame(playbackSource)).then(
      (_) {
        if (mounted) _restoreFirstFrame();
      },
    );
  }

  Future<void> _loadStreamedVideo(Completer<void> cancel) async {
    final source =
        await (widget._gallery?._takeOpeningSource(widget._galleryIndex!) ??
            widget.api.openFixtureVideo(widget.session, _item));
    VideoPlayerController? controller;
    var adopted = false;
    try {
      if (cancel.isCompleted || !_shouldLoadVideo) return;
      if (widget._gallery != null) _requestFirstFrame(source.url);
      _initializingDecoder = true;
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
      if (widget._gallery == null)
        player.addListener(() {
          if (mounted &&
              _video == player &&
              !_viewing &&
              player.value.hasError) {
            setState(() {
              _inlineFailed = true;
              _playingInline = false;
              _video = null;
              _videoSource = null;
            });
            _releasePlayer(player, null, source);
            _timeline?.viewportChanged();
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

  void _discardDeniedPreview(ImApiError error) {
    _retireGalleryPage();
    if (mounted)
      setState(() {
        _viewing = true;
        _firstFrame = null;
        _image = null;
        _failure = error.message;
      });
  }

  @override
  void didUpdateWidget(AttachmentMessage oldWidget) {
    super.didUpdateWidget(oldWidget);
    _startGalleryPreview();
  }

  void _startGalleryPreview() {
    final gallery = widget._gallery;
    if (gallery == null || !gallery._foreground || _viewing) return;
    final current = gallery._index == widget._galleryIndex;
    final index = widget._galleryIndex!;
    final incoming = gallery._incomingPage == index;
    final ticket = gallery._checks[index];
    if ((current || incoming) &&
        ticket != null &&
        identical(ticket, gallery._grants[index])) {
      // The drag may have authorized this item before PageView laid it out.
      // Paint its existing decoder on this frame without a second async hop.
      final bytes = _item.isImage ? gallery._photos.use(index) : null;
      if (bytes != null) {
        gallery._checks.remove(index);
        gallery._grants.remove(index);
        _viewing = true;
        _failure = null;
        _image = bytes;
        return;
      }
      if (_item.isVideo) _restoreFirstFrame();
    }
    if (!current && _item.isVideo && gallery._incomingPage == index) {
      if (_item.chunkedVideo &&
          !gallery._frames.contains(index) &&
          !gallery._videos.containsKey(index) &&
          gallery._checks[index] == null) {
        gallery._warmOpeningFrame(index).then((_) {
          if (mounted) _restoreFirstFrame();
        });
      }
      final ready = gallery._videos[index];
      final ticket = gallery._checks[index];
      if (ticket != null && !identical(ticket, _warmFrameTicket)) {
        _warmFrameTicket = ticket;
        ticket.then((_) {
          if (mounted &&
              gallery._foreground &&
              gallery._incomingPage == index) {
            _restoreFirstFrame();
            if (ready != null && identical(gallery._videos[index], ready)) {
              _requestFirstFrame(ready.uri);
            }
          }
        }).ignore();
      }
    }
    // Only fetch a neighbour when the gesture reveals it. Large originals and
    // video decoders wait until their page has been selected.
    if (!current &&
        (gallery._incomingPage != widget._galleryIndex ||
            !_item.isImage ||
            _item.size > _swipePreviewLimit &&
                !gallery._photos.contains(widget._galleryIndex!)))
      return;
    _viewing = true;
    unawaited(_loadGalleryPage());
  }

  Future<void> _loadGalleryPage() async {
    if (_item.isVideo) {
      await WidgetsBinding.instance.endOfFrame;
      if (!mounted || !_viewing) return;
    }
    await _load(save: false);
  }

  Future<void> _load({
    required bool save,
    bool retry = false,
    ValueChanged<String>? onFailure,
  }) async {
    if (_busy) return;
    final generation = _galleryGeneration;
    bool current() =>
        mounted &&
        (widget._gallery == null ||
            _viewing && generation == _galleryGeneration);
    HttpClient? previewClient;
    setState(() {
      _busy = true;
      _percent = null;
      if (!save || widget._gallery == null) _failure = null;
    });
    try {
      final gallery = widget._gallery;
      final index = widget._galleryIndex;
      if (retry) {
        final unreadableImage = _image != null;
        final video = _video;
        final directory = _videoDirectory;
        final source = _videoSource;
        _image = null;
        _firstFrame = null;
        _thumbnail = null;
        _video = null;
        _videoDirectory = null;
        _videoSource = null;
        if (gallery != null && index != null) {
          gallery._photos.remove(index);
          gallery._dropVideo(index);
          gallery._frames.remove(index);
          gallery._checks.remove(index);
          gallery._grants.remove(index);
        }
        if (unreadableImage) {
          await widget.api.removeCachedAttachment(widget.session, _item);
        }
        await _disposeVideo(video, directory, source);
        if (!current() || !_viewing) return;
      }
      if (!save && gallery != null && index != null) {
        final check = gallery._checks.remove(index);
        gallery._grants.remove(index);
        final cachedPhoto = gallery._photos.contains(index);
        final cachedVideo = gallery._videos.containsKey(index);
        if (check != null ||
            cachedPhoto ||
            cachedVideo ||
            gallery._frames.contains(index)) {
          try {
            await (check ?? gallery._authorize(index));
            if (!current()) return;
            if (_item.isVideo) _restoreFirstFrame();
            if (gallery._photos.use(index) case final bytes?) {
              setState(() => _image = bytes);
              return;
            }
          } on ImApiError catch (error) {
            if (error.code != 'NETWORK' || !_item.isImage) rethrow;
            // Let the account-scoped encrypted offline path decide availability.
          }
        }
        if (!current()) return;
        if (_item.isVideo) {
          final video = await gallery._claimVideo(index);
          if (!current()) {
            if (video != null) gallery._retiring(video.release());
            return;
          }
          if (video != null) {
            _requestFirstFrame(video.uri);
            setState(() {
              _video = video.player;
              _videoDirectory = video.directory;
              _videoSource = video.source;
              _coverAspect = video.player.value.aspectRatio;
            });
            return;
          }
        }
      }
      if (!save && _item.isVideo) {
        if (_cancelVideoLoad?.isCompleted == true) await _preparingVideo;
        if (current()) await _prepareVideo(userInitiated: true);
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
                      transport: widget._gallery != null
                          ? (_galleryImageDownload = previewClient =
                                HttpClient())
                          : null,
                    ));
      if (!current()) return;
      if (save) {
        final selected = await FilePicker.saveFile(
          fileName: _item.name,
          bytes: bytes,
        );
        if (selected != null) _notice('${_kind}已保存。');
      } else if (gallery != null && index != null) {
        gallery._photos.record(index, bytes);
        setState(() => _image = bytes);
      } else {
        _showImage(bytes);
      }
    } on ImApiError catch (error) {
      if (current()) (onFailure ?? _showFailure)(error.message);
    } on Exception {
      if (current())
        (onFailure ?? _showFailure)(
          save ? '无法保存此文件，可重新下载。' : '无法预览，可重试或下载后查看。',
        );
    } finally {
      previewClient?.close(force: true);
      if (identical(previewClient, _galleryImageDownload))
        _galleryImageDownload = null;
      if (current()) setState(() => _busy = false);
    }
  }

  Future<void> _openMedia() async {
    if (_viewing || _busy) return;
    final playback = widget.inlinePlayback;
    if (widget.onOpenGallery case final openGallery?) {
      if (playback != null && !playback.openViewer(_videoTile)) return;
      try {
        if (playback?.releasingPlayers case final pending?) await pending;
        if (!mounted) return;
        await openGallery();
      } finally {
        playback?.closeViewer(_videoTile);
      }
      return;
    }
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
        builder: (_) => StatefulBuilder(
          builder: (routeContext, refresh) => _MediaViewer(
            name: _item.name,
            image: _image,
            video: _video,
            loadFailure: _failure,
            retry: () async {
              final request = _load(save: false, retry: true);
              refresh(() {});
              await request;
              if (routeContext.mounted) refresh(() {});
            },
            save: widget.allowDownload
                ? (onFailure) => _load(save: true, onFailure: onFailure)
                : null,
          ),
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
    _timeline?.viewportChanged();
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
                if (_sharpCover != null)
                  RawImage(
                    image: _sharpCover,
                    fit: BoxFit.contain,
                    filterQuality: FilterQuality.medium,
                  )
                else if (image != null)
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
                    (image == null && _sharpCover == null || _item.isVideo))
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
    if (widget._gallery case final gallery?) {
      return _MediaViewer(
        name: _item.name,
        image: _image,
        video: _video,
        poster: _item.isVideo ? _firstFrame : _item.poster,
        videoCover: _item.isVideo,
        pageIndex: widget._galleryIndex,
        saveEnabled: !_busy,
        save: widget.allowDownload
            ? (onFailure) => _load(save: true, onFailure: onFailure)
            : null,
        gallery: gallery,
        progress: _percent,
        loadFailure: _failure,
        retry: () => _load(save: false, retry: true),
      );
    }
    final colors = Theme.of(context).colorScheme;
    if (widget.compactLabel case final position?) {
      final poster = _item.poster;
      _timeline?.viewportChanged();
      return Material(
        key: _coverKey,
        color: colors.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(8),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (_video != null && !_viewing)
              FittedBox(
                fit: BoxFit.cover,
                child: SizedBox.fromSize(
                  size: _video!.value.size,
                  child: VideoPlayer(_video!),
                ),
              )
            else if (_sharpCover != null)
              RawImage(
                image: _sharpCover,
                fit: BoxFit.cover,
                filterQuality: FilterQuality.medium,
              )
            else if (poster != null)
              Image(
                image: _embeddedCover(poster),
                fit: BoxFit.cover,
                excludeFromSemantics: true,
                errorBuilder: (_, _, _) =>
                    const Icon(Icons.broken_image_outlined),
              ),
            if (_item.isVideo && _video == null)
              const Center(
                child: CircleAvatar(
                  radius: 17,
                  backgroundColor: Colors.black87,
                  child: Icon(Icons.play_arrow, color: Colors.white),
                ),
              )
            else if (!_item.isVideo && _sharpCover == null && poster == null)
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
    this.saveEnabled = true,
    this.pageIndex,
    this.poster,
    this.videoCover = false,
    this.gallery,
    this.progress,
    this.loadFailure,
    required this.retry,
  });

  final String name;
  final Uint8List? image;
  final Uint8List? poster;
  final bool videoCover;
  final int? pageIndex;
  final bool saveEnabled;
  final VideoPlayerController? video;
  final Future<void> Function(ValueChanged<String> onFailure)? save;
  final _MediaGalleryState? gallery;
  final int? progress;
  final String? loadFailure;
  final Future<void> Function() retry;

  @override
  State<_MediaViewer> createState() => _MediaViewerState();
}

class _MediaViewerState extends State<_MediaViewer> {
  final _transform = TransformationController();
  final _pointers = <int>{};
  Offset? _dragStart;
  bool _paging = false;
  bool _saving = false;
  String? _failure;
  String? _renderFailure;
  bool _retrying = false;
  bool _videoStarted = false;
  bool _startingPlayback = false;

  bool get _allowPrevious =>
      widget.loadFailure == null &&
      _renderFailure == null &&
      widget.video?.value.hasError != true &&
      !_retrying;

  @override
  void initState() {
    super.initState();
    if (widget.video case final video?) unawaited(_play(video));
  }

  @override
  void didUpdateWidget(_MediaViewer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.image != widget.image || oldWidget.video != widget.video) {
      _renderFailure = null;
    }
    if (widget.video != oldWidget.video && widget.video != null) {
      _videoStarted = false;
      unawaited(_play(widget.video!));
    }
  }

  Future<void> _play(VideoPlayerController video) async {
    final gallery = widget.gallery;
    _startingPlayback = true;
    try {
      await video.setVolume(1);
      if (!mounted || widget.video != video) return;
      if (gallery != null &&
          (!gallery._foreground || gallery._index != widget.pageIndex))
        return;
      await video.play();
    } on Exception {
      gallery?._playFailed(video);
      if (mounted && widget.video == video) {
        setState(() => _renderFailure = '视频未能开始播放。');
      }
    } finally {
      if (mounted && widget.video == video) {
        setState(() => _startingPlayback = false);
      }
    }
  }

  @override
  void dispose() {
    if (widget.gallery == null && widget.video != null) {
      unawaited(widget.video!.pause());
    }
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

  Future<void> _retry() async {
    if (_retrying || _saving) return;
    setState(() {
      _retrying = true;
      _renderFailure = null;
    });
    _transform.value = _transform.value.clone()..setIdentity();
    try {
      await widget.retry();
    } finally {
      if (mounted) setState(() => _retrying = false);
    }
  }

  void _pointerDown(PointerDownEvent event) {
    _pointers.add(event.pointer);
    if (_pointers.length > 1 && _paging) {
      _paging = false;
      unawaited(widget.gallery?.settle(0));
    }
    _dragStart =
        _pointers.length == 1 && _transform.value.getMaxScaleOnAxis() <= 1.01
        ? event.position
        : null;
  }

  void _pointerMove(PointerMoveEvent event) {
    final start = _dragStart;
    if (start == null || widget.gallery == null) return;
    final drag = event.position - start;
    final dx = _allowPrevious ? drag.dx : math.min(0.0, drag.dx);
    if (!_paging && dx.abs() > 12 && dx.abs() > 1.3 * drag.dy.abs()) {
      _paging = true;
    }
    if (_paging) widget.gallery!.drag(dx);
  }

  void _pointerUp(PointerUpEvent event) {
    _pointers.remove(event.pointer);
    final start = _dragStart;
    _dragStart = null;
    if (start == null || _transform.value.getMaxScaleOnAxis() > 1.01) return;
    final drag = event.position - start;
    if (_paging) {
      _paging = false;
      final threshold = math.min(64.0, MediaQuery.sizeOf(context).width * .14);
      final dx = _allowPrevious ? drag.dx : math.min(0.0, drag.dx);
      unawaited(
        widget.gallery?.settle(dx.abs() < threshold ? 0 : (dx < 0 ? 1 : -1)),
      );
    } else if (drag.dy > 80 && drag.dy > 1.5 * drag.dx.abs()) {
      Navigator.of(context).maybePop();
    }
  }

  Widget _gestureSurface(Widget child) => Listener(
    behavior: HitTestBehavior.opaque,
    onPointerDown: _pointerDown,
    onPointerMove: _pointerMove,
    onPointerUp: _pointerUp,
    onPointerCancel: (event) {
      _pointers.remove(event.pointer);
      _dragStart = null;
      if (_paging) unawaited(widget.gallery?.settle(0));
      _paging = false;
    },
    child: child,
  );

  Widget _loadError(String message) => Center(
    child: SingleChildScrollView(
      padding: const EdgeInsets.all(16),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Semantics(
            liveRegion: true,
            child: Text(
              '加载失败',
              style: Theme.of(context).textTheme.titleMedium
                  ?.copyWith(color: Colors.white),
            ),
          ),
          const SizedBox(height: 6),
          Text(
            message,
            textAlign: TextAlign.center,
            style: const TextStyle(color: Colors.white70),
          ),
          const SizedBox(height: 12),
          FilledButton.tonalIcon(
            onPressed: _retrying || _saving ? null : _retry,
            icon: const Icon(Icons.refresh),
            label: const Text('重试'),
          ),
        ],
      ),
    ),
  );

  Widget _rendererError(Object source, String message) {
    // Codec and player errors can arrive during build. Promote the failure
    // out of the zoom/player surface and ignore notifications from old media.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted &&
          (identical(widget.image, source) ||
              identical(widget.video, source)) &&
          _renderFailure != message) {
        _transform.value = _transform.value.clone()..setIdentity();
        setState(() => _renderFailure = message);
      }
    });
    return ColoredBox(color: Colors.black, child: _loadError(message));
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

  Widget _loadingIndicator() {
    final percent = widget.progress;
    return IgnorePointer(
      child: Center(
        child: CircleAvatar(
          radius: 22,
          backgroundColor: Colors.black87,
          child: SizedBox.square(
            dimension: 24,
            child: CircularProgressIndicator(
              strokeWidth: 2,
              color: Colors.white,
              semanticsLabel: '正在加载媒体',
              semanticsValue: percent == null ? null : '$percent%',
            ),
          ),
        ),
      ),
    );
  }

  Widget _mediaContent() {
    if ((widget.loadFailure ?? _renderFailure) case final error?) {
      return _gestureSurface(_loadError(error));
    }
    if (widget.video case final video?) return _player(video);
    final image = widget.image;
    final poster = widget.poster;
    return _gestureSurface(
      InteractiveViewer(
        transformationController: _transform,
        minScale: 1,
        maxScale: 4,
        panEnabled: image != null,
        scaleEnabled: image != null,
        child: Stack(
          fit: StackFit.expand,
          children: [
            // Keep this layer mounted through download and the first full
            // decode. Both layers paint into the same viewport.
            if (poster != null)
              Image(
                image: widget.videoCover
                    ? MemoryImage(poster)
                    : _embeddedCover(poster),
                fit: BoxFit.contain,
                excludeFromSemantics: true,
                errorBuilder: (_, _, _) => const SizedBox.shrink(),
              ),
            if (image == null) _loadingIndicator(),
            if (image != null)
              Image(
                image: _galleryPhoto(image),
                fit: BoxFit.contain,
                frameBuilder: (_, child, frame, _) {
                  if (frame == null) return _loadingIndicator();
                  // Transparent originals must replace the cover as well.
                  return ColoredBox(color: Colors.black, child: child);
                },
                errorBuilder: (_, _, _) => _rendererError(image, '无法解码这张图片。'),
              ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final gallery = widget.gallery;
    final index = widget.pageIndex ?? 0;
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
          if (gallery != null && gallery.count > 1)
            Semantics(
              label: '媒体位置',
              value: '${index + 1} / ${gallery.count}',
              increasedValue: '${index + 2} / ${gallery.count}',
              decreasedValue: '$index / ${gallery.count}',
              onIncrease: index + 1 < gallery.count
                  ? () => gallery.settle(1)
                  : null,
              onDecrease: index > 0 && _allowPrevious
                  ? () => gallery.settle(-1)
                  : null,
              child: ExcludeSemantics(
                child: Center(
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: Text('${index + 1} / ${gallery.count}'),
                  ),
                ),
              ),
            ),
          if (widget.save != null)
            IconButton(
              tooltip: '保存媒体',
              onPressed: _saving || !widget.saveEnabled ? null : _save,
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
            Expanded(child: _mediaContent()),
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
        return _gestureSurface(_rendererError(video, '无法播放这段视频。'));
      }
      if (value.position > Duration.zero || value.isCompleted)
        _videoStarted = true;
      return Stack(
        fit: StackFit.expand,
        children: [
          _gestureSurface(
            Center(
              child: AspectRatio(
                aspectRatio: value.aspectRatio,
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    child!,
                    if (!_videoStarted && widget.poster != null)
                      Image.memory(
                        widget.poster!,
                        fit: BoxFit.contain,
                        excludeFromSemantics: true,
                        errorBuilder: (_, _, _) => const SizedBox.shrink(),
                      ),
                    if (!_videoStarted &&
                        (_startingPlayback ||
                            value.isPlaying ||
                            value.isBuffering))
                      _loadingIndicator()
                    else if (value.isBuffering)
                      const _VideoBuffer(),
                  ],
                ),
              ),
            ),
          ),
          Align(
            alignment: Alignment.bottomCenter,
            child: ColoredBox(
              color: Colors.black87,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Semantics(
                    slider: true,
                    label: '视频播放进度',
                    value:
                        '${_playbackTime(value.position)} / ${_playbackTime(value.duration)}',
                    increasedValue: _playbackTime(
                      Duration(
                        milliseconds: math.min(
                          value.duration.inMilliseconds,
                          value.position.inMilliseconds + 5000,
                        ),
                      ),
                    ),
                    decreasedValue: _playbackTime(
                      Duration(
                        milliseconds: math.max(
                          0,
                          value.position.inMilliseconds - 5000,
                        ),
                      ),
                    ),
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
                        if (value.isCompleted)
                          await video.seekTo(Duration.zero);
                        await video.play();
                      }
                    },
                    icon: Icon(
                      value.isPlaying ? Icons.pause : Icons.play_arrow,
                    ),
                    label: Text(value.isPlaying ? '暂停' : '播放'),
                  ),
                ],
              ),
            ),
          ),
        ],
      );
    },
    child: VideoPlayer(video),
  );
}
