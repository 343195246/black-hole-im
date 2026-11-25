import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

const attachmentMarker = 'BLACKHOLE-ATTACHMENT-1:';
const maxAttachmentSize = 100000000;
const maxAttachmentPreview = 8000000;
const maxVideoPosterSize = 1800;
const _mediaTypes = {
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'gif': 'image/gif',
  'webp': 'image/webp',
  'mp4': 'video/mp4',
  'm4v': 'video/mp4',
  'webm': 'video/webm',
  'mov': 'video/quicktime',
};
final _cipher = AesGcm.with256bits();

String? attachmentMediaType(String name) =>
    _mediaTypes[name.split('.').last.toLowerCase()];

String _safeName(String name) {
  final safe = name.replaceAll(RegExp(r'[<>:"/\\|?*\x00-\x1f]'), '_').trim();
  return safe.isEmpty
      ? 'attachment'
      : String.fromCharCodes(safe.runes.take(160));
}

class FixtureAttachment {
  const FixtureAttachment(
    this.id,
    this.name,
    this.size,
    this.type,
    this.key,
    this.nonce,
  );

  final String id;
  final String name;
  final int size;
  final String? type;
  final List<int> key;
  final List<int> nonce;

  bool get isVideo => type?.startsWith('video/') ?? false;
  bool get isImage => type?.startsWith('image/') ?? false;
  bool get canPreview => isVideo || (isImage && size <= maxAttachmentPreview);

  static FixtureAttachment? fromPayload(String? text, Object? ids) {
    if (text == null || !text.startsWith(attachmentMarker) || ids is! List)
      return null;
    try {
      final value = jsonDecode(text.substring(attachmentMarker.length));
      if (value is! Map<String, dynamic>) return null;
      final entryId = value['id'];
      final name = value['name'];
      final size = value['size'];
      final key = value['key'];
      final nonce = value['nonce'];
      if (entryId is! String ||
          !ids.contains(entryId) ||
          name is! String ||
          size is! int ||
          size < 0 ||
          size > maxAttachmentSize ||
          key is! String ||
          nonce is! String) {
        return null;
      }
      final secret = base64Decode(key);
      final iv = base64Decode(nonce);
      if (secret.length != 32 || iv.length != 12) return null;
      return FixtureAttachment(
        entryId,
        _safeName(name),
        size,
        attachmentMediaType(name),
        secret,
        iv,
      );
    } on FormatException {
      return null;
    }
  }

  Future<Uint8List> open(Uint8List bytes) async {
    if (bytes.length != size + 16)
      throw const FormatException('Invalid attachment size');
    final plain = await _cipher.decrypt(
      SecretBox(
        Uint8List.sublistView(bytes, 0, size),
        nonce: nonce,
        mac: Mac(Uint8List.sublistView(bytes, size)),
      ),
      secretKey: SecretKeyData(key),
    );
    return plain is Uint8List ? plain : Uint8List.fromList(plain);
  }
}

Future<({Uint8List bytes, Map<String, Object?> metadata})>
sealFixtureAttachment(
  Uint8List plain,
  String filename, {
  Uint8List? poster,
}) async {
  final key = await _cipher.newSecretKey();
  final box = await _cipher.encrypt(plain, secretKey: key);
  final name = _safeName(filename);
  final type = attachmentMediaType(name);
  return (
    bytes:
        (BytesBuilder(copy: false)
              ..add(box.cipherText)
              ..add(box.mac.bytes))
            .takeBytes(),
    metadata: {
      'name': name,
      'size': plain.length,
      'type': type,
      'key': base64Encode(await key.extractBytes()),
      'nonce': base64Encode(box.nonce),
      if (type?.startsWith('video/') == true &&
          poster != null &&
          poster.length <= maxVideoPosterSize)
        'poster': base64Encode(poster),
    },
  );
}
