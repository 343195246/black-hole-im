import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:cryptography/cryptography.dart';
import 'package:openmls/openmls.dart';

// Generate public test material for the 201-device relay test. The shared
// in-memory provider is discarded after publishing the independent key packages.
Future<void> main(List<String> args) async {
  final [instance, library] = args;
  await Openmls.init(libraryPath: library);
  final random = Random.secure();
  final engine = await MlsEngine.create(
    dbPath: ':memory:',
    encryptionKey: List.generate(32, (_) => random.nextInt(256)),
  );
  const suite = MlsCiphersuite.mls128DhkemX25519Aes128GcmSha256Ed25519;
  final capabilities = MlsCapabilities(
    versions: Uint16List.fromList([1]),
    ciphersuites: Uint16List.fromList([1]),
    credentials: Uint16List.fromList([1]),
    proposals: Uint16List(0),
    extensions: Uint16List(0),
  );
  final expires = DateTime.fromMillisecondsSinceEpoch(
    DateTime.now().millisecondsSinceEpoch + 86400000,
    isUtc: true,
  ).toIso8601String();
  final ed = Ed25519();
  try {
    for (var i = 0; i < 200; i++) {
      final user = 'rosteruser${i ~/ 5}';
      final device = 'rosterdevice$i';
      final key = await ed.newKeyPair();
      final public = (await key.extractPublicKey()).bytes;
      final signer = serializeSigner(
        ciphersuite: suite,
        privateKey: await key.extractPrivateKeyBytes(),
        publicKey: public,
      );
      final package = await engine.createKeyPackageWithOptions(
        ciphersuite: suite,
        signerBytes: signer,
        credentialIdentity: utf8.encode(
          jsonEncode(['blackhole-mls-device-v1', instance, user, device]),
        ),
        signerPublicKey: public,
        options: KeyPackageOptions(
          capabilities: capabilities,
          lastResort: false,
          lifetimeSeconds: BigInt.from(172800),
        ),
      );
      final id = sha256.convert(package.keyPackageBytes).toString();
      final identity = [...ascii.encode('BHDP1'), ...public];
      final signature = await ed.sign(
        utf8.encode(
          jsonEncode([
            'blackhole-key-package-v1',
            instance,
            user,
            device,
            1,
            'MLS_KEY_PACKAGE',
            id,
            expires,
          ]),
        ),
        keyPair: key,
      );
      stdout.writeln(
        jsonEncode({
          'deviceId': device,
          'userId': user,
          'publicIdentity': base64Encode(identity),
          'fingerprint': sha256.convert(identity).toString(),
          'pkg': {
            'package_id': id,
            'public_payload': base64Encode(package.keyPackageBytes),
            'device_signature': base64Encode(signature.bytes),
            'expires_at': expires,
          },
        }),
      );
    }
  } finally {
    await engine.close();
  }
  await stdout.flush();
  exit(0);
}
