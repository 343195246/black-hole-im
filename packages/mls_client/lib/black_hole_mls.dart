library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' show sha256;
import 'package:cryptography/cryptography.dart';
import 'package:openmls/openmls.dart';

part 'src/client.dart';
part 'src/group.dart';
part 'src/store.dart';

typedef Json = Map<String, dynamic>;
typedef MlsRequest = Future<Json> Function(
  String method,
  String path,
  Json? body,
);

class MlsException implements Exception {
  const MlsException(this.code);
  final String code;
  @override
  String toString() => code;
}

class MlsPeer {
  const MlsPeer(this.userId, this.deviceId, this.fingerprint);
  final String userId, deviceId, fingerprint;
  Json toJson() => {
    'userId': userId,
    'deviceId': deviceId,
    'fingerprint': fingerprint,
  };
  static MlsPeer fromJson(Json row) =>
      MlsPeer(row['userId'], row['deviceId'], row['fingerprint']);
}

Uint8List _bytes(Object? value) =>
    Uint8List.fromList(utf8.encode(jsonEncode(value)));
String _hash(List<int> bytes) => sha256.convert(bytes).toString();
const _suite = MlsCiphersuite.mls128DhkemX25519Aes128GcmSha256Ed25519;
final _capabilities = MlsCapabilities(
  versions: Uint16List.fromList([1]),
  ciphersuites: Uint16List.fromList([1]),
  credentials: Uint16List.fromList([1]),
  proposals: Uint16List(0),
  extensions: Uint16List(0),
);
String _uuid() {
  final rng = Random.secure();
  final bytes = List.generate(16, (_) => rng.nextInt(256));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  final hex = bytes.map((v) => v.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}
