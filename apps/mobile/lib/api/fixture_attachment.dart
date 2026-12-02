import 'dart:convert';
import 'dart:isolate';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

const attachmentMarker = 'BLACKHOLE-ATTACHMENT-1:';
const albumMarker = 'BLACKHOLE-ALBUM-1:';
const maxAlbumItems = 9;
const maxAlbumCaption = 2000;
const mediaShareTargets = ['DIRECT', 'GROUP', 'CHANNEL'];

bool isAttachmentPayload(String text) =>
    text.startsWith(attachmentMarker) || text.startsWith(albumMarker);

class MediaAlbum {
  const MediaAlbum(this.caption, this.items);
  final String caption;
  final List<FixtureAttachment> items;

  static MediaAlbum? parse(String text, Object? ids, {String? cloudMessage}) {
    if (!text.startsWith(albumMarker) ||
        ids is! List ||
        ids.isEmpty ||
        ids.length > maxAlbumItems ||
        ids.toSet().length != ids.length)
      return null;
    try {
      final value = jsonDecode(text.substring(albumMarker.length));
      if (value is! Map<String, dynamic>) return null;
      final caption = value['caption'];
      final entries = value['items'];
      if (caption is! String ||
          caption.runes.length > maxAlbumCaption ||
          entries is! List ||
          entries.length != ids.length)
        return null;
      final remaining = ids.toSet();
      final items = <FixtureAttachment>[];
      for (final entry in entries) {
        if (entry is! Map<String, dynamic> || !remaining.remove(entry['id']))
          return null;
        final item = FixtureAttachment.fromMetadata(
          entry,
          cloudMessage: cloudMessage,
        );
        if (item == null || !(item.isImage || item.isVideo)) return null;
        items.add(item);
      }
      return MediaAlbum(caption, items);
    } on FormatException {
      return null;
    }
  }
}

const maxAttachmentSize = 100000000;
const maxVoiceSize = 4000000;
const maxVoiceDurationMs = 120000;
const voiceWaveformBars = 32;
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

// The VM AES-GCM implementation computes synchronously. Keep large files and
// streaming video chunks off the isolate that handles scrolling and gestures.
Future<T> _processMediaBytes<T>(
  Uint8List bytes,
  Future<T> Function(Uint8List) process,
) {
  if (bytes.length < 128 * 1024) return process(bytes);
  final transfer = TransferableTypedData.fromList([bytes]);
  return Isolate.run(
    () => process(transfer.materialize().asUint8List()),
    debugName: 'media-crypto',
  );
}

bool validVoiceDuration(Object? duration, int size) =>
    duration is int &&
    duration >= 300 &&
    duration <= maxVoiceDurationMs &&
    size > 44 &&
    size <= maxVoiceSize;

List<int>? voiceWaveform(Uint8List bytes) {
  if (bytes.length <= 44 || bytes.length > maxVoiceSize) return null;
  final data = ByteData.sublistView(bytes);
  if (data.getUint32(0) != 0x52494646 || data.getUint32(8) != 0x57415645) {
    return null;
  }
  var pcm16 = false;
  for (var start = 12; start + 8 <= bytes.length;) {
    final chunk = data.getUint32(start);
    final length = data.getUint32(start + 4, Endian.little);
    final offset = start + 8;
    final end = offset + length;
    if (end > bytes.length) return null;
    if (chunk == 0x666d7420 && length >= 16) {
      pcm16 =
          data.getUint16(offset, Endian.little) == 1 &&
          data.getUint16(offset + 14, Endian.little) == 16;
    } else if (chunk == 0x64617461 && pcm16 && length >= 2) {
      final count = length ~/ 2;
      final peaks = List.filled(voiceWaveformBars, 0);
      var scale = 1024;
      for (var sample = 0; sample < count; sample++) {
        final bar = sample * voiceWaveformBars ~/ count;
        final amplitude = data
            .getInt16(offset + sample * 2, Endian.little)
            .abs();
        peaks[bar] = math.max(peaks[bar], amplitude);
        scale = math.max(scale, amplitude);
      }
      return peaks.map((peak) => (peak * 31 / scale).round()).toList();
    }
    start = end + length % 2;
  }
  return null;
}

List<int>? _parseWaveform(Object? value) {
  if (value is! List ||
      value.length != voiceWaveformBars ||
      !value.every((bar) => bar is int && bar >= 0 && bar <= 31)) {
    return null;
  }
  return List<int>.unmodifiable(value);
}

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
    this.waveform,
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
  final List<int>? waveform;
  final String? cacheKey;

  bool get isVideo => type?.startsWith('video/') ?? false;
  bool get isImage => type?.startsWith('image/') ?? false;
  bool get canPreview => isVideo || isImage;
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
      if (value is! Map<String, dynamic> || !ids.contains(value['id']))
        return null;
      return fromMetadata(value, cloudMessage: cloudMessage);
    } on FormatException {
      return null;
    }
  }

  static FixtureAttachment? fromMetadata(
    Map<String, dynamic> value, {
    String? cloudMessage,
  }) {
    try {
      final entryId = value['id'];
      final name = value['name'];
      final size = value['size'];
      final key = value['key'];
      final nonce = value['nonce'];
      if (entryId is! String ||
          entryId.isEmpty ||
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
        waveform: voice ? _parseWaveform(value['voice_waveform']) : null,
        cacheKey: cloudMessage == null ? null : '$cloudMessage|$entryId',
        poster: type?.startsWith('image/') == true
            ? _videoPoster(value['thumbnail'])
            : type?.startsWith('video/') == true
            ? _videoPoster(value['poster'])
            : null,
      );
    } on FormatException {
      return null;
    }
  }

  Future<Uint8List> open(Uint8List bytes) => _processMediaBytes(bytes, _open);

  Future<Uint8List> _open(Uint8List bytes) async {
    if (bytes.length != ciphertextSize)
      throw const FormatException('Invalid attachment size');
    if (!chunkedVideo) return _decrypt(bytes, nonce);
    final plain = BytesBuilder(copy: false);
    const stride = videoChunkSize + attachmentTagSize;
    for (var start = 0; start < bytes.length; start += stride) {
      final end = (start + stride).clamp(0, bytes.length);
      plain.add(
        await _decrypt(
          Uint8List.sublistView(bytes, start, end),
          _chunkNonce(nonce, start ~/ stride),
        ),
      );
    }
    return plain.takeBytes();
  }

  Future<Uint8List> openVideoChunk(Uint8List bytes, int index) =>
      _processMediaBytes(
        bytes,
        (part) => _decrypt(part, _chunkNonce(nonce, index)),
      );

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
}) => _processMediaBytes(
  plain,
  (bytes) => _seal(bytes, filename, poster, voiceDurationMs),
);

Future<({Uint8List bytes, Map<String, Object?> metadata})> _seal(
  Uint8List plain,
  String filename,
  Uint8List? poster,
  int? voiceDurationMs,
) async {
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
  final waveform = voiceDurationMs == null ? null : voiceWaveform(plain);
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
      if (waveform != null) 'voice_waveform': waveform,
      if ((type?.startsWith('video/') == true ||
              type?.startsWith('image/') == true) &&
          poster != null &&
          poster.length <= maxVideoPosterSize)
        (type!.startsWith('image/') ? 'thumbnail' : 'poster'): base64Encode(
          poster,
        ),
    },
  );
}
