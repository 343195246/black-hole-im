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
  final galleryKey = GlobalKey<_MediaGalleryState>();
  final route = MaterialPageRoute<void>(
    fullscreenDialog: true,
    builder: (_) => _MediaGallery(
      key: galleryKey,
      items: items,
      initialIndex: initialIndex,
      api: api,
      session: session,
    ),
  );
  final closed = Navigator.of(context).push(route);
  onOpened?.call(route);
  await closed;
  final gallery = galleryKey.currentState;
  await route.completed;
  await gallery?._releasingVideo;
}

class _MediaGallery extends StatefulWidget {
  const _MediaGallery({
    super.key,
    required this.items,
    required this.initialIndex,
    required this.api,
    required this.session,
  });

  final List<MediaGalleryItem> items;
  final int initialIndex;
  final ImApi api;
  final Session session;

  @override
  State<_MediaGallery> createState() => _MediaGalleryState();
}

class _MediaGalleryState extends State<_MediaGallery> {
  late int _index = widget.initialIndex;
  late final _pages = PageController(initialPage: _index);
  bool _settling = false;
  Future<void>? _releasingVideo;
  _AttachmentMessageState? _activePage;
  int _visit = 0;

  int get count => widget.items.length;

  // Keep the active player and gesture target mounted until the snap finishes.
  // Neighbouring pages only render their lightweight cover while dragging.
  void drag(double dx) {
    if (_settling || !_pages.hasClients || count == 1) return;
    final position = _pages.position;
    final width = position.viewportDimension;
    final offset = _index * width - dx.clamp(-width * .99, width * .99);
    _pages.jumpTo(
      offset.clamp(position.minScrollExtent, position.maxScrollExtent),
    );
  }

  Future<void> settle(int delta) async {
    if (_settling || !_pages.hasClients || count == 1) return;
    final target = (_index + delta).clamp(0, count - 1);
    _settling = true;
    try {
      await _pages.animateToPage(
        target,
        duration: MediaQuery.disableAnimationsOf(context)
            ? const Duration(milliseconds: 1)
            : const Duration(milliseconds: 170),
        curve: Curves.easeOutCubic,
      );
      if (mounted && target != _index) {
        _activePage?._retireGalleryPage();
        setState(() {
          _index = target;
          _visit++;
        });
      }
    } finally {
      _settling = false;
    }
  }

  @override
  void dispose() {
    _pages.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ColoredBox(
    color: Colors.black,
    child: PageView.builder(
      controller: _pages,
      // The image surface arbitrates between zoom, dismissal, and paging.
      // Video controls have their own hit targets outside that surface.
      physics: const NeverScrollableScrollPhysics(),
      pageSnapping: false,
      itemCount: count,
      itemBuilder: (context, index) {
        final item = widget.items[index];
        if (index == _index) {
          return AttachmentMessage._galleryPage(
            key: ValueKey((index, _visit)),
            attachment: item.attachment,
            gallery: this,
            api: widget.api,
            session: widget.session,
            allowDownload: item.allowDownload,
          );
        }
        final poster = item.attachment.poster;
        return Center(
          child: poster == null
              ? Icon(
                  item.attachment.isVideo
                      ? Icons.videocam
                      : Icons.image_outlined,
                  color: Colors.white54,
                )
              : Image.memory(
                  poster,
                  fit: BoxFit.contain,
                  excludeFromSemantics: true,
                  errorBuilder: (_, _, _) => const SizedBox.shrink(),
                ),
        );
      },
    ),
  );
}
