import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:cryptography/cryptography.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'im_api.dart' show ImApiError, JsonObject, stringField;

const deviceStorage = FlutterSecureStorage(
  iOptions: IOSOptions(
    accessibility: KeychainAccessibility.unlocked_this_device,
  ),
);

class DeviceIdentity {
  DeviceIdentity._(this.pair, this.identity);
  final SimpleKeyPair pair;
  final List<int> identity;
  String get fingerprint => sha256.convert(identity).toString();

  static Future<DeviceIdentity> fromSeed(List<int> seed) async {
    final pair = await Ed25519().newKeyPairFromSeed(seed);
    final public = await pair.extractPublicKey();
    return DeviceIdentity._(pair, [...ascii.encode('BHDP1'), ...public.bytes]);
  }

  static Future<DeviceIdentity> load(
    String storageKey, {
    bool create = false,
  }) async {
    final stored = await deviceStorage.read(key: storageKey);
    if (stored != null) return fromSeed(base64Decode(stored));
    if (!create) throw const ImApiError('DEVICE_KEY_MISSING');
    final generated = await Ed25519().newKeyPair();
    final seed = await generated.extractPrivateKeyBytes();
    await deviceStorage.write(key: storageKey, value: base64Encode(seed));
    return fromSeed(seed);
  }

  Future<JsonObject> prove(
    JsonObject challenge,
    String purpose,
    String signer,
    String target,
    List<String> binding,
  ) async {
    final nonce = stringField(challenge, 'nonce');
    final id = stringField(challenge, 'challenge_id');
    final context = [
      'blackhole-device-proof-v1',
      stringField(challenge, 'app_id'),
      purpose,
      id,
      signer,
      target,
      ...binding,
      nonce,
    ];
    final signature = await Ed25519().sign(
      utf8.encode(jsonEncode(context)),
      keyPair: pair,
    );
    return {
      'challenge_id': id,
      'payload': base64Encode([...base64Decode(nonce), ...signature.bytes]),
    };
  }
}
