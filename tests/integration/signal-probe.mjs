import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const directory = process.argv[2];
assert.ok(directory, 'Pass the directory of an isolated @signalapp/libsignal-client installation.');
const { version, main } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
assert.equal(version, '0.108.7');
const signal = await import(pathToFileURL(join(directory, main)).href);

function device(registration) {
  const address = signal.ProtocolAddress.new(randomUUID(), 1);
  const privateKey = signal.PrivateKey.generate();
  const sessions = new Map();
  const knownIdentities = new Map();
  const sessionStore = new class extends signal.SessionStore {
    async saveSession(peer, record) { sessions.set(peer.toString(), record.serialize()); }
    async getSession(peer) {
      const stored = sessions.get(peer.toString());
      return stored ? signal.SessionRecord.deserialize(stored) : null;
    }
    async getExistingSessions(peers) {
      return Promise.all(peers.map(async peer => {
        const session = await this.getSession(peer);
        assert.ok(session);
        return session;
      }));
    }
  }();
  const identityStore = new class extends signal.IdentityKeyStore {
    async getIdentityKey() { return privateKey; }
    async getLocalRegistrationId() { return registration; }
    async getIdentity(peer) { return knownIdentities.get(peer.toString()) ?? null; }
    async isTrustedIdentity(peer, key) { return (await this.getIdentity(peer))?.equals(key) ?? true; }
    async saveIdentity(peer, key) {
      const previous = await this.getIdentity(peer);
      knownIdentities.set(peer.toString(), key);
      return previous && !previous.equals(key)
        ? signal.IdentityChange.ReplacedExisting : signal.IdentityChange.NewOrUnchanged;
    }
  }();
  return { address, privateKey, sessionStore, identityStore, registration };
}

const sender = device(101);
const recipient = device(102);
const preKey = signal.PrivateKey.generate();
const signedKey = signal.PrivateKey.generate();
const kyberKey = signal.KEMKeyPair.generate();
const signedSignature = recipient.privateKey.sign(signedKey.getPublicKey().serialize());
const kyberSignature = recipient.privateKey.sign(kyberKey.getPublicKey().serialize());
const preKeyRecord = signal.PreKeyRecord.new(1, preKey.getPublicKey(), preKey);
const signedRecord = signal.SignedPreKeyRecord.new(2, Date.now(), signedKey.getPublicKey(), signedKey, signedSignature);
const kyberRecord = signal.KyberPreKeyRecord.new(3, Date.now(), kyberKey, kyberSignature);
const bundle = signal.PreKeyBundle.new(recipient.registration, recipient.address.deviceId(),
  1, preKey.getPublicKey(), 2, signedKey.getPublicKey(), signedSignature,
  recipient.privateKey.getPublicKey(), 3, kyberKey.getPublicKey(), kyberSignature);
let preKeyUsed = false;
let kyberKeyUsed = false;
const preKeyStore = new class extends signal.PreKeyStore {
  async getPreKey(id) { assert.equal(id, 1); assert.equal(preKeyUsed, false); return preKeyRecord; }
  async removePreKey(id) { assert.equal(id, 1); preKeyUsed = true; }
}();
const signedStore = new class extends signal.SignedPreKeyStore {
  async getSignedPreKey(id) { assert.equal(id, 2); return signedRecord; }
}();
const kyberStore = new class extends signal.KyberPreKeyStore {
  async getKyberPreKey(id) { assert.equal(id, 3); return kyberRecord; }
  async markKyberPreKeyUsed(id) { assert.equal(id, 3); kyberKeyUsed = true; }
}();

await signal.processPreKeyBundle(bundle, recipient.address, sender.address, sender.sessionStore, sender.identityStore);
const encrypt = (text, source, target) => signal.signalEncrypt(
  Buffer.from(text), target.address, source.address, source.sessionStore, source.identityStore,
);
const first = await encrypt('synthetic offline message', sender, recipient);
assert.equal(first.type(), signal.CiphertextMessageType.PreKey);
assert.equal(Buffer.from(first.serialize()).includes(Buffer.from('synthetic offline message')), false);
const plaintext = await signal.signalDecryptPreKey(signal.PreKeySignalMessage.deserialize(first.serialize()),
  sender.address, recipient.address, recipient.sessionStore, recipient.identityStore, preKeyStore, signedStore, kyberStore);
assert.equal(Buffer.from(plaintext).toString('utf8'), 'synthetic offline message');
assert.equal(preKeyUsed, true);
assert.equal(kyberKeyUsed, true);

const reply = await encrypt('synthetic reply', recipient, sender);
assert.equal(reply.type(), signal.CiphertextMessageType.Whisper);
const decryptReply = bytes => signal.signalDecrypt(signal.SignalMessage.deserialize(bytes),
  recipient.address, sender.address, sender.sessionStore, sender.identityStore);
const corrupted = Buffer.from(reply.serialize());
corrupted[corrupted.length - 1] ^= 1;
await assert.rejects(async () => decryptReply(corrupted));
assert.equal(Buffer.from(await decryptReply(reply.serialize())).toString('utf8'), 'synthetic reply');
await assert.rejects(async () => decryptReply(reply.serialize()));
console.log(`libsignal ${version} passed offline prekey exchange, bidirectional encryption, tamper rejection and replay rejection on ${process.platform}/${process.arch}.`);
