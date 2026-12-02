import 'dart:io';
import 'dart:math' as math;

import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';

import 'api/fixture_attachment.dart';
import 'api/im_api.dart';
import 'attachment_message.dart';

String mediaTargetLabel(String type) => switch (type) {
  'DIRECT' => '个人',
  'GROUP' => '群组',
  'CHANNEL' => '频道',
  _ => type,
};

class MediaDestinationPicker extends StatefulWidget {
  const MediaDestinationPicker({
    super.key,
    required this.api,
    required this.session,
    required this.type,
    required this.currentId,
    required this.titleFor,
    required this.canSend,
  });
  final ImApi api;
  final Session session;
  final String type, currentId;
  final String Function(JsonObject) titleFor;
  final bool Function(JsonObject) canSend;
  @override
  State<MediaDestinationPicker> createState() => _MediaDestinationPickerState();
}

class _MediaDestinationPickerState extends State<MediaDestinationPicker> {
  late Future<List<JsonObject>> _targets = _load();
  bool _opening = false;
  String? _error;

  Future<List<JsonObject>> _load() async {
    final destinations = <JsonObject>[];
    final peers = <String>{};
    for (final contacts in [false, if (widget.type == 'DIRECT') true]) {
      String? token;
      final seen = <String>{};
      do {
        final page = contacts
            ? await widget.api.contacts(widget.session, page: token)
            : await widget.api.conversations(widget.session, page: token);
        if (!mounted) return [];
        for (final row in (page['items'] as List).whereType<JsonObject>()) {
          if (contacts) {
            final user = row['user_id'];
            if (user is String && peers.add(user))
              destinations.add({
                'type': 'DIRECT',
                'peer_user_id': user,
                'peer_username': row['display_name'] ?? row['username'],
                'encryption_mode': widget.api.defaultChatMode,
              });
          } else if (row['type'] == widget.type) {
            if (row['peer_user_id'] case final String peer) peers.add(peer);
            if (row['conversation_id'] != widget.currentId &&
                row['banned'] != true &&
                widget.canSend(row)) {
              destinations.add(row);
            }
          }
        }
        token = page['next_page_token'] as String?;
      } while (token != null && seen.add(token));
    }
    return destinations;
  }

  Future<void> _select(JsonObject row) async {
    if (_opening) return;
    setState(() {
      _opening = true;
      _error = null;
    });
    try {
      final id =
          row['conversation_id'] ??
          await widget.api.openDirect(
            widget.session,
            stringField(row, 'peer_user_id'),
            encryptionMode: widget.api.defaultChatMode,
          );
      if (mounted) Navigator.pop(context, {...row, 'conversation_id': id});
    } on ImApiError catch (error) {
      if (mounted)
        setState(() {
          _opening = false;
          _error = error.message;
        });
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text('分享至${mediaTargetLabel(widget.type)}'),
    content: SizedBox(
      width: 360,
      height: 340,
      child: FutureBuilder<List<JsonObject>>(
        future: _targets,
        builder: (context, state) {
          if (state.hasError)
            return Center(
              child: TextButton(
                onPressed: () => setState(() => _targets = _load()),
                child: const Text('无法加载，点击重试'),
              ),
            );
          if (!state.hasData)
            return const Center(child: CircularProgressIndicator());
          final targets = state.data!;
          if (targets.isEmpty) return const Center(child: Text('没有可分享的会话'));
          return Column(
            children: [
              if (_error != null) Text(_error!),
              Expanded(
                child: ListView.builder(
                  itemCount: targets.length,
                  itemBuilder: (_, i) => ListTile(
                    title: Text(widget.titleFor(targets[i])),
                    enabled: !_opening,
                    onTap: () => _select(targets[i]),
                  ),
                ),
              ),
            ],
          );
        },
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
    ],
  );
}

class AlbumSelection {
  AlbumSelection(this.file);
  final PlatformFile file;
  JsonObject? metadata;
}

class AlbumSelectionBar extends StatelessWidget {
  const AlbumSelectionBar({
    super.key,
    required this.items,
    required this.enabled,
    required this.onRemove,
    required this.onMove,
  });
  final List<AlbumSelection> items;
  final bool enabled;
  final ValueChanged<int> onRemove;
  final void Function(int, int) onMove;

  @override
  Widget build(BuildContext context) => SizedBox(
    height: 82,
    child: ListView.separated(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
      itemCount: items.length,
      separatorBuilder: (_, _) => const SizedBox(width: 4),
      itemBuilder: (context, index) {
        final file = items[index].file;
        final path = file.path;
        final video =
            attachmentMediaType(file.name)?.startsWith('video/') == true;
        return PopupMenuButton<String>(
          enabled: enabled,
          tooltip: '编辑第 ${index + 1} 项，${file.name}',
          onSelected: (action) {
            if (action == 'remove') {
              onRemove(index);
            } else {
              onMove(index, index + (action == 'left' ? -1 : 1));
            }
          },
          itemBuilder: (_) => [
            if (index > 0)
              const PopupMenuItem(value: 'left', child: Text('向前移动')),
            if (index < items.length - 1)
              const PopupMenuItem(value: 'right', child: Text('向后移动')),
            const PopupMenuItem(value: 'remove', child: Text('移除')),
          ],
          child: ClipRRect(
            borderRadius: BorderRadius.circular(8),
            child: SizedBox.square(
              dimension: 74,
              child: Stack(
                fit: StackFit.expand,
                children: [
                  ColoredBox(
                    color: Theme.of(context)
                        .colorScheme
                        .surfaceContainerHighest,
                  ),
                  if (!video && path != null)
                    Image(
                      image: ResizeImage(
                        FileImage(File(path)),
                        width: 160,
                        height: 160,
                        policy: ResizeImagePolicy.fit,
                      ),
                      fit: BoxFit.cover,
                      errorBuilder: (_, _, _) =>
                          const Icon(Icons.image_outlined),
                    )
                  else
                    Center(
                      child: Icon(
                        video ? Icons.videocam_outlined : Icons.image_outlined,
                      ),
                    ),
                  Positioned(
                    left: 3,
                    bottom: 3,
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        color: Colors.black87,
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 5),
                        child: Text(
                          '${index + 1}',
                          style: const TextStyle(color: Colors.white),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    ),
  );
}

class AlbumMessage extends StatelessWidget {
  const AlbumMessage({
    super.key,
    required this.album,
    required this.api,
    required this.session,
    required this.allowDownload,
    required this.playback,
    this.openMedia,
  });
  final MediaAlbum album;
  final ImApi api;
  final Session session;
  final bool allowDownload;
  final InlineVideoPlayback playback;
  final Future<void> Function(FixtureAttachment)? openMedia;

  @override
  Widget build(BuildContext context) {
    final columns = album.items.length == 1
        ? 1
        : album.items.length <= 4
        ? 2
        : 3;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 360),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          LayoutBuilder(
            builder: (context, constraints) {
              final width = math.min(constraints.maxWidth, 360.0);
              final side = (width - (columns - 1) * 3) / columns;
              return Wrap(
                spacing: 3,
                runSpacing: 3,
                children: [
                  for (final (index, item) in album.items.indexed)
                    SizedBox(
                      width: side,
                      height: columns == 1 ? math.min(230.0, side) : side,
                      child: AttachmentMessage(
                        key: ValueKey(item.id),
                        attachment: item,
                        api: api,
                        session: session,
                        inlinePlayback: playback,
                        compactLabel: '${index + 1}/${album.items.length}',
                        allowDownload: allowDownload,
                        onOpenGallery: () =>
                            openMedia?.call(item) ??
                            showMediaGallery(
                              context,
                              items: [
                                for (final entry in album.items)
                                  (
                                    attachment: entry,
                                    allowDownload: allowDownload,
                                  ),
                              ],
                              initialIndex: index,
                              api: api,
                              session: session,
                            ),
                      ),
                    ),
                ],
              );
            },
          ),
          if (album.caption.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: SelectableText(album.caption),
            ),
        ],
      ),
    );
  }
}
