part of 'attachment_message.dart';

typedef MediaGalleryItem = ({FixtureAttachment attachment, bool allowDownload});

Future<void> showMediaGallery(
  BuildContext context, {
  required List<MediaGalleryItem> items,
  required int initialIndex,
  required ImApi api,
  required Session session,
  ValueChanged<Route<void>>? onOpened,
}) async {
  if (initialIndex < 0 || initialIndex >= items.length) return;
  _MediaGalleryState? gallery;
  final route = MaterialPageRoute<void>(
    fullscreenDialog: true,
    builder: (_) => _MediaGallery(
      onMounted: (state) => gallery = state,
      items: items,
      initialIndex: initialIndex,
      api: api,
      session: session,
    ),
  );
  final closed = Navigator.of(context).push(route);
  onOpened?.call(route);
  await closed;
  await route.completed;
  await gallery?._released.future;
}

class _MediaGallery extends StatefulWidget {
  const _MediaGallery({
    required this.onMounted,
    required this.items,
    required this.initialIndex,
    required this.api,
    required this.session,
  });

  final List<MediaGalleryItem> items;
  final int initialIndex;
  final ImApi api;
  final Session session;
  final ValueChanged<_MediaGalleryState> onMounted;

  @override
  State<_MediaGallery> createState() => _MediaGalleryState();
}

class _MediaGalleryState extends State<_MediaGallery>
    with WidgetsBindingObserver {
  late int _index = widget.initialIndex;
  late PageController _pages = PageController(
    initialPage: _index,
    keepPage: false,
  );
  bool _settling = false;
  Future<void>? _releasingVideo;
  final _released = Completer<void>();
  final _mountedPages = <_AttachmentMessageState>{};
  final _photos = _ViewedPhotos();
  final _frames = _GalleryVideoCovers();
  ({int index, Future<FixtureVideoSource> source})? _openingSource;
  final _videos = <int, _ViewedVideo>{};
  final _failedPlayers = Expando<bool>();
  final _checks = <int, Future<void>>{};
  final _grants = <int, Future<void>>{};
  bool _foreground = true;
  int _epoch = 0;
  int? _incomingPage;
  int _visit = 0;

  int get count => widget.items.length;

  @override
  void initState() {
    super.initState();
    widget.onMounted(this);
    WidgetsBinding.instance.addObserver(this);
    final state = WidgetsBinding.instance.lifecycleState;
    _foreground = state == null || state == AppLifecycleState.resumed;
  }

  void _retiring(Future<void> release) {
    final combined = Future.wait<void>([
      if (_releasingVideo case final previous?) previous,
      release,
    ]).then<void>((_) {}, onError: (Object _) {});
    _releasingVideo = combined;
    combined.then((_) {
      if (identical(_releasingVideo, combined)) _releasingVideo = null;
    });
  }

  void _park(int index, _ViewedVideo video) {
    if (!_foreground ||
        video.player.value.hasError ||
        _failedPlayers[video.player] == true) {
      _retiring(video.release());
      return;
    }
    _dropVideo(index);
    _videos[index] = video;
    _retiring(
      video.pause().catchError((Object _) {
        if (identical(_videos[index], video)) _dropVideo(index);
      }),
    );
  }

  void _dropVideo(int index) {
    if (_videos.remove(index) case final video?) _retiring(video.release());
  }

  void _playFailed(VideoPlayerController player) {
    _failedPlayers[player] = true;
    for (final entry in _videos.entries.toList()) {
      if (entry.value.player == player) _dropVideo(entry.key);
    }
  }

  Future<_ViewedVideo?> _claimVideo(int index) async {
    await _releasingVideo;
    if (!_foreground) return null;
    final ready = _videos.remove(index);
    // Two decoders total, including the one about to be initialized.
    if (ready == null && _videos.length >= 2) {
      _dropVideo(_videos.keys.first);
      await _releasingVideo;
    }
    return ready;
  }

  Future<void> _authorize(int index) async {
    try {
      await widget.api.authorizeAttachmentPreview(
        widget.session,
        widget.items[index].attachment,
      );
    } on ImApiError catch (error) {
      if (error.status == 403 || error.status == 404) {
        if (_openingSource?.index == index) _releaseOpeningSource();
        _frames.remove(index);
        _photos.remove(index);
        _dropVideo(index);
        if (_foreground) {
          for (final page in _mountedPages.toList()) {
            if (page.widget._galleryIndex == index)
              page._discardDeniedPreview(error);
          }
        }
      }
      rethrow;
    }
  }

  void _prime(int index) {
    if (!_videos.containsKey(index) &&
        !_photos.contains(index) &&
        !_frames.contains(index))
      return;
    final check = _checks.putIfAbsent(index, () => _authorize(index));
    // The swipe may reverse before a page claims the result.
    check.then((_) {
      if (identical(_checks[index], check)) _grants[index] = check;
    }).ignore();
  }

  void _clearResources() {
    _frames.clear();
    _releaseOpeningSource();
    _checks.clear();
    _grants.clear();
    _photos.clear();
    for (final page in _mountedPages.toList()) {
      page._retireGalleryPage();
    }
    for (final index in _videos.keys.toList()) {
      _dropVideo(index);
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final foreground = state == AppLifecycleState.resumed;
    if (foreground == _foreground) return;
    setState(() {
      _foreground = foreground;
      _epoch++;
      _incomingPage = null;
      _settling = false;
      if (foreground) {
        // A backgrounded PageView detaches its position. Resume on the last
        // selected item even if the original route opened several pages away.
        final old = _pages;
        _pages = PageController(initialPage: _index, keepPage: false);
        WidgetsBinding.instance.addPostFrameCallback((_) => old.dispose());
      }
    });
    if (!foreground) _clearResources();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _warmAdjacentCovers();
  }

  void _warmAdjacentCovers() {
    for (final index in [_index - 1, _index + 1]) {
      if (index < 0 || index >= count) continue;
      final item = widget.items[index].attachment;
      if (item.isVideo) continue;
      final poster = item.poster;
      if (poster != null) {
        // The cover is already in the message. Decode it before the first
        // drag frame without starting an original download or a video player.
        unawaited(
          precacheImage(_embeddedCover(poster), context, onError: (_, _) {}),
        );
      }
    }
  }

  void _releaseOpeningSource() {
    final opening = _openingSource;
    _openingSource = null;
    if (opening != null) {
      _frames.cancel(opening.index);
      opening.source.then((source) => source.close()).ignore();
    }
  }

  Future<FixtureVideoSource>? _takeOpeningSource(int index) {
    final opening = _openingSource;
    if (opening == null || opening.index != index) return null;
    _openingSource = null;
    return opening.source;
  }

  Future<Uint8List?> _warmOpeningFrame(int index) {
    return _frames.load(index, () async {
      // Keep the source available for playback even when its probe failed.
      if (_openingSource?.index == index) return null;
      _releaseOpeningSource();
      final epoch = _epoch;
      final opening = (
        index: index,
        source: widget.api.openFixtureVideo(
          widget.session,
          widget.items[index].attachment,
        ),
      );
      _openingSource = opening;
      final source = await opening.source;
      if (!mounted ||
          !_foreground ||
          epoch != _epoch ||
          _incomingPage != index && _index != index)
        return null;
      return loadVideoFirstFrame(source.url);
    });
  }

  // Keep the active player and gesture target mounted until the snap finishes.
  // The revealed photo keeps its element when it becomes the selected page.
  void drag(double dx) {
    if (_settling || !_pages.hasClients || count == 1) return;
    final position = _pages.position;
    final incoming = dx == 0 ? null : _index + (dx < 0 ? 1 : -1);
    if (incoming != _incomingPage) {
      if (_openingSource?.index != incoming) _releaseOpeningSource();
      if (_incomingPage case final old?) {
        _checks.remove(old);
        _grants.remove(old);
      }
      if (incoming != null && incoming >= 0 && incoming < count)
        _prime(incoming);
      setState(() => _incomingPage = incoming);
    }
    final width = position.viewportDimension;
    final offset = _index * width - dx.clamp(-width * .99, width * .99);
    _pages.jumpTo(
      offset.clamp(position.minScrollExtent, position.maxScrollExtent),
    );
  }

  Future<void> settle(int delta) async {
    if (_settling || !_pages.hasClients || count == 1) return;
    final target = (_index + delta).clamp(0, count - 1);
    final epoch = _epoch;
    _incomingPage = target;
    _settling = true;
    try {
      await _pages.animateToPage(
        target,
        duration: MediaQuery.disableAnimationsOf(context)
            ? const Duration(milliseconds: 1)
            : const Duration(milliseconds: 170),
        curve: Curves.easeOutCubic,
      );
      if (!mounted || epoch != _epoch) return;
      final moved = _index != target;
      for (final page in _mountedPages.toList()) {
        if (page.widget._galleryIndex != target)
          page._retireGalleryPage(keepVideo: moved);
      }
      if (moved) {
        _index = target;
        _visit++;
        _warmAdjacentCovers();
      }
    } finally {
      if (mounted && epoch == _epoch) {
        _checks.removeWhere((index, _) => index != _index);
        _grants.removeWhere((index, _) => index != _index);
        if (_openingSource?.index != _index) _releaseOpeningSource();
        setState(() {
          _incomingPage = null;
          _settling = false;
        });
      }
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _foreground = false;
    _clearResources();
    _released.complete(_releasingVideo);
    _pages.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ColoredBox(
    color: Colors.black,
    child: !_foreground
        ? null
        : PageView.builder(
            controller: _pages,
            // The image surface arbitrates between zoom, dismissal, and paging.
            // Video controls have their own hit targets outside that surface.
            physics: const NeverScrollableScrollPhysics(),
            pageSnapping: false,
            itemCount: count,
            itemBuilder: (context, index) {
              final item = widget.items[index];
              final current = index == _index;
              return TickerMode(
                enabled: current || _incomingPage == index,
                child: ExcludeSemantics(
                  excluding: !current,
                  child: IgnorePointer(
                    ignoring: !current,
                    child: AttachmentMessage._galleryPage(
                      key: ValueKey((
                        index,
                        _epoch,
                        current && item.attachment.isVideo ? _visit : -1,
                      )),
                      attachment: item.attachment,
                      gallery: this,
                      index: index,
                      api: widget.api,
                      session: widget.session,
                      allowDownload: item.allowDownload,
                    ),
                  ),
                ),
              );
            },
          ),
  );
}
