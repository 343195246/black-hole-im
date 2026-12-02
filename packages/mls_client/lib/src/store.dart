part of '../black_hole_mls.dart';

// Independent encrypted records keep publishing a single message O(1) in conversation history.
class _Store {
  _Store(this.dir, this.key, this.lock);
  final Directory dir;
  final SecretKey key;
  final RandomAccessFile lock;
  final cipher = AesGcm.with256bits();
  String path(String name) => '${dir.path}/${_hash(utf8.encode(name))}.bin';
  static Future<_Store> open(
    String path,
    Uint8List storageKey,
    List<int> scope,
  ) async {
    final dir = await Directory('$path/${_hash(scope)}')
        .create(recursive: true);
    final lock = await File('${dir.path}/client.lock')
        .open(mode: FileMode.append);
    try {
      await lock.lock(FileLock.exclusive);
      final key = await Hkdf(hmac: Hmac.sha256(), outputLength: 32).deriveKey(
        secretKey: SecretKey(storageKey),
        nonce: scope,
        info: utf8.encode('blackhole-mls-journal-v1'),
      );
      return _Store(dir, key, lock);
    } catch (_) {
      await lock.close();
      throw const MlsException('MLS_STORAGE');
    }
  }

  Future<dynamic> read(String name) async {
    final f = File(path(name));
    if (!await f.exists()) return null;
    final box = SecretBox.fromConcatenation(
      await f.readAsBytes(),
      nonceLength: 12,
      macLength: 16,
    );
    return jsonDecode(
      utf8.decode(
        await cipher.decrypt(box, secretKey: key, aad: utf8.encode(name)),
      ),
    );
  }

  Future<void> write(String name, Object? value) async {
    final box = await cipher.encrypt(
      _bytes(value),
      secretKey: key,
      aad: utf8.encode(name),
    );
    final dest = path(name);
    final tmp = File('$dest.tmp');
    await tmp.writeAsBytes(box.concatenation(), flush: true);
    await tmp.rename(dest);
  }

  Future<void> remove(String name) async {
    final file = File(path(name));
    if (await file.exists()) await file.delete();
  }
}
