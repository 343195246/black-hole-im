import 'dart:convert';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('Flutter Ed25519 signing matches the shared device proof vector', () async {
    final fixture = jsonDecode(
      await File('../../contracts/fixtures/device-proof.json').readAsString(),
    ) as Map<String, dynamic>;
    final nonce = fixture['nonce'] as String;
    final algorithm = Ed25519();
    final keyPair = await algorithm.newKeyPairFromSeed(
      base64Decode(fixture['seed'] as String),
    );
    final publicKey = await keyPair.extractPublicKey();
    expect(base64Encode([...ascii.encode('BHDP1'), ...publicKey.bytes]), fixture['identity']);
    final context = utf8.encode(jsonEncode([
      'blackhole-device-proof-v1', ...fixture['context'] as List, nonce,
    ]));
    final signature = await algorithm.sign(context, keyPair: keyPair);
    expect(base64Encode([...base64Decode(nonce), ...signature.bytes]), fixture['payload']);
  });
}
