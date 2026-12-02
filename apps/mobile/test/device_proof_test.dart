import 'dart:convert';
import 'dart:io';

import 'package:black_hole_im/api/device_identity.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('Ed25519 device proof matches the shared protocol vector', () async {
    final vector = jsonDecode(
      await File('../../contracts/fixtures/device-proof.json').readAsString(),
    );
    final identity = await DeviceIdentity.fromSeed(
      base64Decode(vector['seed']),
    );
    expect(base64Encode(identity.identity), vector['identity']);
    final context = (vector['context'] as List).cast<String>();
    expect(identity.fingerprint, context[5]);
    final proof = await identity.prove(
      {
        'app_id': context[0],
        'challenge_id': context[2],
        'nonce': vector['nonce'],
      },
      context[1],
      context[3],
      context[4],
      [identity.fingerprint],
    );
    expect(proof['payload'], vector['payload']);
  });
}
