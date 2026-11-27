import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

const attachmentMarker = 'BLACKHOLE-ATTACHMENT-1:';
const maxAttachmentSize = 100000000;
const maxAttachmentPreview = 8000000;
const maxVoiceSize = 4000000;
const maxVoiceDurationMs = 120000;
const maxVideoPosterSize = 1800;
const videoChunkSize = 512 * 1024;
const attachmentTagSize = 16;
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

bool validVoiceDuration(Object? duration, int size) =>
    duration is int &&
    duration >= 300 &&
    duration <= maxVoiceDurationMs &&
    size > 44 &&
    size <= maxVoiceSize;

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
    this.nonce, {
    this.chunkedVideo = false,
    this.poster,
    this.voiceDurationMs,
    this.cacheKey,
  });

  final String id;
  final String name;
  final int size;
  final String? type;
  final List<int> key;
  final List<int> nonce;
  final bool chunkedVideo;
  final Uint8List? poster;
  final int? voiceDurationMs;
  final String? cacheKey;

  bool get isVideo => type?.startsWith('video/') ?? false;
  bool get isImage => type?.startsWith('image/') ?? false;
  bool get canPreview => isVideo || (isImage && size <= maxAttachmentPreview);
  int get ciphertextSize =>
      size +
      attachmentTagSize *
          (chunkedVideo ? (size + videoChunkSize - 1) ~/ videoChunkSize : 1);

  static FixtureAttachment? fromPayload(
    String? text,
    Object? ids, {
    String? cloudMessage,
  }) {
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
      final duration = value['voice_duration_ms'];
      final voice =
          name.toLowerCase().endsWith('.wav') &&
          validVoiceDuration(duration, size);
      final type = voice ? 'audio/wav' : attachmentMediaType(name);
      final chunked = value.containsKey('video_chunks');
      if (chunked &&
          (value['video_chunks'] != 1 ||
              type?.startsWith('video/') != true ||
              size == 0))
        return null;
      return FixtureAttachment(
        entryId,
        _safeName(name),
        size,
        type,
        secret,
        iv,
        chunkedVideo: chunked,
        voiceDurationMs: voice ? duration as int : null,
        cacheKey: cloudMessage == null ? null : '$cloudMessage|$entryId',
        poster: type?.startsWith('video/') == true
            ? _videoPoster(value['poster'])
            : null,
      );
    } on FormatException {
      return null;
    }
  }

  Future<Uint8List> open(Uint8List bytes) async {
    if (bytes.length != ciphertextSize)
      throw const FormatException('Invalid attachment size');
    if (!chunkedVideo) return _decrypt(bytes, nonce);
    final plain = BytesBuilder(copy: false);
    const stride = videoChunkSize + attachmentTagSize;
    for (var start = 0; start < bytes.length; start += stride) {
      final end = (start + stride).clamp(0, bytes.length);
      plain.add(
        await openVideoChunk(
          Uint8List.sublistView(bytes, start, end),
          start ~/ stride,
        ),
      );
    }
    return plain.takeBytes();
  }

  Future<Uint8List> openVideoChunk(Uint8List bytes, int index) =>
      _decrypt(bytes, _chunkNonce(nonce, index));

  Future<Uint8List> _decrypt(Uint8List bytes, List<int> iv) async {
    final length = bytes.length - attachmentTagSize;
    final plain = await _cipher.decrypt(
      SecretBox(
        Uint8List.sublistView(bytes, 0, length),
        nonce: iv,
        mac: Mac(Uint8List.sublistView(bytes, length)),
      ),
      secretKey: SecretKeyData(key),
    );
    return plain is Uint8List ? plain : Uint8List.fromList(plain);
  }
}

Uint8List _chunkNonce(List<int> base, int index) {
  final nonce = Uint8List.fromList(base);
  ByteData.sublistView(nonce).setUint32(8, index);
  return nonce;
}

Uint8List? _videoPoster(Object? value) {
  if (value is! String || value.length > maxVideoPosterSize * 4 ~/ 3)
    return null;
  try {
    final bytes = base64Decode(value);
    return bytes.length >= 5 &&
            bytes[0] == 0xff &&
            bytes[1] == 0xd8 &&
            bytes[2] == 0xff &&
            bytes[bytes.length - 2] == 0xff &&
            bytes.last == 0xd9
        ? bytes
        : null;
  } on FormatException {
    return null;
  }
}

Future<({Uint8List bytes, Map<String, Object?> metadata})>
sealFixtureAttachment(
  Uint8List plain,
  String filename, {
  Uint8List? poster,
  int? voiceDurationMs,
}) async {
  final key = await _cipher.newSecretKey();
  final name = _safeName(filename);
  if (voiceDurationMs != null &&
      (!name.toLowerCase().endsWith('.wav') ||
          !validVoiceDuration(voiceDurationMs, plain.length))) {
    throw const FormatException('Invalid voice attachment');
  }
  final type = voiceDurationMs != null
      ? 'audio/wav'
      : attachmentMediaType(name);
  final chunked = plain.isNotEmpty && type?.startsWith('video/') == true;
  final nonce = _cipher.newNonce();
  final sealed = BytesBuilder(copy: false);
  if (chunked) {
    for (var offset = 0; offset < plain.length; offset += videoChunkSize) {
      final end = (offset + videoChunkSize).clamp(0, plain.length);
      final box = await _cipher.encrypt(
        Uint8List.sublistView(plain, offset, end),
        secretKey: key,
        nonce: _chunkNonce(nonce, offset ~/ videoChunkSize),
      );
      sealed
        ..add(box.cipherText)
        ..add(box.mac.bytes);
    }
  } else {
    final box = await _cipher.encrypt(plain, secretKey: key, nonce: nonce);
    sealed
      ..add(box.cipherText)
      ..add(box.mac.bytes);
  }
  return (
    bytes: sealed.takeBytes(),
    metadata: {
      'name': name,
      'size': plain.length,
      'type': type,
      'key': base64Encode(await key.extractBytes()),
      'nonce': base64Encode(nonce),
      if (chunked) 'video_chunks': 1,
      if (voiceDurationMs != null) 'voice_duration_ms': voiceDurationMs,
      if (type?.startsWith('video/') == true &&
          poster != null &&
          poster.length <= maxVideoPosterSize)
        'poster': base64Encode(poster),
    },
  );
}
