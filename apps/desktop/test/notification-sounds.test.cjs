const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { hasLiveMessageAlert } = require('../src/realtime.cjs');

test('live incoming messages in permitted direct, group and channel chats produce one alert', () => {
  const conversations = new Map([['dm', { peer_user_id: 'peer', muted: false }],
    ['group', { type: 'GROUP', muted: false }], ['channel', { type: 'CHANNEL', muted: false }]]);
  const data = { message_id: 'msg', conversation_id: 'dm', sender_user_id: 'peer', is_own: false, content_state: 'AVAILABLE' };
  const receive = { event_id: 'live', event: 'message.receive', data };
  const eligible = (events, liveEventIds = ['live']) => hasLiveMessageAlert({ events, liveEventIds }, conversations);
  assert.equal(eligible([receive]), true);
  assert.equal(eligible([receive], []), false);
  for (const id of ['group', 'channel']) {
    const message = { ...receive, data: { ...data, conversation_id: id, sender_user_id: 'member' } };
    assert.equal(eligible([message]), true);
    conversations.get(id).banned = true;
    assert.equal(eligible([message]), false);
  }
  for (const patch of [{ is_own: true }, { sender_user_id: 'other' }, { conversation_id: 'unknown' }, { content_state: 'RECALLED' }]) {
    assert.equal(eligible([{ ...receive, data: { ...data, ...patch } }]), false);
  }
  for (const event of ['message.view_deleted', 'message.recall']) {
    assert.equal(eligible([receive, { event, data: { message_id: 'msg' } }]), false);
  }
  conversations.get('dm').muted = true;
  assert.equal(eligible([receive]), false);
});

test('the focused renderer plays a message once and rings once per offer until it loses focus or the call ends', async () => {
  const source = readFileSync(join(__dirname, '../src/renderer/calls.js'), 'utf8');
  const window = new EventTarget();
  let receive, setForeground;
  window.blackhole = { onRealtime: callback => { receive = callback; }, onForeground: callback => { setForeground = callback; } };
  const document = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => false });
  const played = [];
  class Audio {
    constructor(path) { this.path = path; }
    async play() { played.push(this); }
    pause() { this.stopped = true; }
  }
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), { dataset: {} }));
    return elements.get(id);
  };
  const context = { window, document, Audio, element, performance, state: { account: { device_status: 'ACTIVE' } },
    setInterval() {}, setTimeout, clearTimeout, profileView: null, setAvatar() {} };
  const code = body => runInNewContext(body, context);
  code(source);
  setForeground(true);
  const message = (messageAlert = true) => receive({ messageAlert });
  const offer = media => ({ id: media, direction: 'INCOMING', state: 'RINGING', media_mode: media });
  function update(call, enabled = true) {
    context.offer = call;
    context.enabled = enabled;
    code('callsEnabled = enabled; if (offer?.deadline_at) offer.ringUntil = incomingOfferExpiry(offer, new Date().toUTCString(), currentCall); currentCall = offer; paintCallEntry();');
  }
  message();
  message();
  assert.equal(played.length, 1);
  assert.equal(played[0].path, 'assets/sounds/message.wav');
  assert.equal(played[0].loop, false);
  update(offer('AUDIO'));
  update(offer('AUDIO'));
  message();
  assert.equal(played.length, 2);
  assert.equal(played[0].stopped, true);
  assert.equal(played[1].path, 'assets/sounds/voice-call.wav');
  assert.equal(played[1].loop, true);
  update(offer('VIDEO'));
  assert.equal(played[1].stopped, true);
  assert.equal(played[2].path, 'assets/sounds/video-call.wav');
  update({ ...offer('VIDEO'), state: 'ACTIVE' });
  assert.equal(played[2].stopped, true);
  update({ ...offer('VIDEO'), muted: true });
  update({ ...offer('VIDEO'), direction: 'OUTGOING' });
  update({ ...offer('VIDEO'), deadline_at: new Date(0).toISOString() });
  update(offer('VIDEO'), false);
  assert.equal(played.length, 3);
  update(offer('VIDEO'));
  setForeground(false);
  message(false);
  assert.equal(played[3].stopped, true);
  assert.equal(played.length, 4);
  update(null);
  setForeground(true);
  const action = Promise.withResolvers();
  context.crypto = { randomUUID: () => 'request' };
  context.call = (_, args) => args.operation === 'action' ? action.promise : Promise.resolve({ enabled: true, call: null });
  update(offer('AUDIO'));
  const declining = code('activateCall(answerAction("DECLINE"))');
  assert.equal(played[4].stopped, true);
  code('paintCallEntry()');
  assert.equal(played.length, 5);
  action.resolve({ state: 'ENDED' });
  await declining;
  assert.equal(played.length, 5);
  // An active offer from a node two minutes behind the client still has 20s left.
  const remoteTime = Date.now() - 120000;
  context.serverTime = new Date(remoteTime).toISOString();
  context.offer = { ...offer('VIDEO'), deadline_at: new Date(remoteTime + 20000).toISOString() };
  const remaining = code('incomingOfferExpiry(offer, serverTime) - performance.now()');
  assert.ok(remaining > 19900 && remaining <= 20000);
});
