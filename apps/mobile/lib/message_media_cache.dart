import 'package:flutter/foundation.dart' show listEquals;

import 'api/fixture_attachment.dart';

typedef MessageMedia = ({FixtureAttachment? attachment, MediaAlbum? album});
const MessageMedia emptyMessageMedia = (attachment: null, album: null);
typedef _CacheEntry = ({
  String text,
  List<Object?> ids,
  String? cloudMessage,
  MessageMedia media,
});

/// Keep parsed covers and keys across timeline rebuilds for this conversation.
class MessageMediaCache {
  static const _capacity = 48;
  final _entries = <String, _CacheEntry>{};

  void forget(String messageId) => _entries.remove(messageId);
  void clear() => _entries.clear();

  MessageMedia read(
    Object? id,
    String text,
    Object? ids, {
    String? cloudMessage,
  }) {
    if (!isAttachmentPayload(text) || ids is! List || ids.isEmpty) {
      _entries.remove(id);
      return emptyMessageMedia;
    }
    final cached = _entries.remove(id);
    if (id is String &&
        cached != null &&
        cached.text == text &&
        cached.cloudMessage == cloudMessage &&
        listEquals(cached.ids, ids)) {
      _entries[id] = cached;
      return cached.media;
    }
    final MessageMedia media = text.startsWith(albumMarker)
        ? (
            album: MediaAlbum.parse(text, ids, cloudMessage: cloudMessage),
            attachment: null,
          )
        : (
            album: null,
            attachment: FixtureAttachment.fromPayload(
              text,
              ids,
              cloudMessage: cloudMessage,
            ),
          );
    if (id is String && ids.length <= maxAlbumItems) {
      if (_entries.length == _capacity) _entries.remove(_entries.keys.first);
      _entries[id] = (
        text: text,
        ids: List.of(ids),
        cloudMessage: cloudMessage,
        media: media,
      );
    }
    return media;
  }
}
