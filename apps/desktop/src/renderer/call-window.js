const { Room, RoomEvent, Track } = LivekitClient;
const byId = id => document.getElementById(id);
const tiles = new Map();
const sounds = new Map();
const themePreference = 'blackhole.appearance.theme';
let info;
let preferences;
let room;
let generation;
let connecting;
let retry;
let stopping = false;
let chosenSpeaker;
let pinnedParticipant;

function applyAppearance() {
  let mode;
  try { mode = localStorage.getItem(themePreference); }
  catch { /* The system appearance remains available without storage. */ }
  if (mode === 'light' || mode === 'dark') document.documentElement.dataset.theme = mode;
  else delete document.documentElement.dataset.theme;
}

applyAppearance();
window.addEventListener('storage', event => {
  if (event.key === themePreference || event.key === null) applyAppearance();
});

function status() {
  const state = info?.state;
  const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(info?.connected_at)) / 1000));
  const timer = Number.isFinite(elapsed) ? Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0') : '';
  const online = room?.state === 'connected';
  byId('status').textContent = ({
    RINGING: '正在呼叫…', PREPARING: '正在准备群通话…', CONNECTING: '正在连接…',
    ACTIVE: online ? `通话中 · ${timer}` : '正在重连…',
  })[state] || '正在连接…';
  byId('mic').disabled = byId('camera').disabled = !online || stopping;
  byId('mic').textContent = room?.localParticipant.isMicrophoneEnabled ? '静音' : '打开麦克风';
  byId('camera').textContent = room?.localParticipant.isCameraEnabled ? '关闭摄像头' : '开启摄像头';
  byId('mic').setAttribute('aria-pressed', String(Boolean(room?.localParticipant.isMicrophoneEnabled)));
  byId('camera').setAttribute('aria-pressed', String(Boolean(room?.localParticipant.isCameraEnabled)));
}

function showError(text) {
  byId('call-error').textContent = text;
  byId('call-error').hidden = !text;
}

function removeTrack(item) {
  if (item.track) item.track.detach(item.element);
  item.element?.remove();
  item.track = item.element = undefined;
}

function render() {
  status();
  const local = room?.localParticipant;
  const remote = [...(room?.remoteParticipants.values() ?? [])];
  const direct = info?.kind === 'DIRECT';
  const priority = participant => participant.identity === pinnedParticipant ? 2 : Number(participant.isSpeaking);
  const visible = remote.sort((a, b) => priority(b) - priority(a)).slice(0, 9);
  if (!visible.length && (direct || !local)) visible.push({ identity: 'waiting', name: info?.title || '通话' });
  if (local && (!direct || local.isCameraEnabled)) visible.push(local);
  const stage = byId('stage');
  stage.dataset.direct = direct;
  for (const [identity, tile] of tiles) {
    if (visible.some(participant => participant.identity === identity)) continue;
    removeTrack(tile);
    tile.root.remove();
    tiles.delete(identity);
  }
  for (const [index, participant] of visible.entries()) {
    let item = tiles.get(participant.identity);
    const label = participant === local ? '我' : participant.name || '群成员';
    if (!item) {
      const root = document.createElement('article');
      root.className = 'person';
      const initial = document.createElement('span');
      initial.className = 'initial';
      const name = document.createElement('span');
      name.className = 'name';
      root.append(initial, name);
      item = { root, initial, name };
      tiles.set(participant.identity, item);
      stage.append(root);
    }
    item.root.dataset.speaking = String(Boolean(participant.isSpeaking));
    item.root.dataset.local = participant === local;
    item.root.style.order = String(index);
    item.initial.textContent = Array.from(label)[0];
    item.name.textContent = participant.isSpeaking ? `${label} · 发言中` : label;
    const publication = participant.getTrackPublication?.(Track.Source.Camera);
    const track = publication?.isMuted ? undefined : publication?.videoTrack;
    if (track !== item.track) {
      removeTrack(item);
      if (track) {
        item.track = track;
        item.element = track.attach();
        item.element.muted = participant === local;
        item.root.insertBefore(item.element, item.name);
      }
    }
  }
  byId('people').hidden = info?.kind !== 'GROUP';
  const members = byId('members');
  members.replaceChildren();
  for (const participant of remote) {
    const row = document.createElement('li');
    const focus = document.createElement('button');
    focus.type = 'button';
    focus.textContent = participant.name || '群成员';
    focus.setAttribute('aria-pressed', String(pinnedParticipant === participant.identity));
    focus.onclick = () => {
      pinnedParticipant = pinnedParticipant === participant.identity ? undefined : participant.identity;
      render();
    };
    row.append(focus);
    const id = info.participants?.find(item => item.identity === participant.identity)?.user_id;
    if (id && info.can_manage) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '移出';
      remove.setAttribute('aria-label', '移出 ' + focus.textContent);
      remove.onclick = () => void send('REMOVE_PARTICIPANT', id);
      row.append(remove);
    }
    members.append(row);
  }
}

function disconnect() {
  const old = room;
  room = undefined;
  generation = undefined;
  for (const sound of sounds.values()) removeTrack(sound);
  sounds.clear();
  for (const tile of tiles.values()) removeTrack(tile);
  return old?.disconnect();
}

async function connect() {
  if (stopping || connecting || !info || info.state === 'RINGING' || generation === info.generation) return;
  const state = info;
  const attempt = (async () => {
    await disconnect();
    const reply = await window.callWindow.token();
    if (!reply.ok) {
      if (reply.error !== 'CALL_MEDIA_PENDING') showError('正在等待通话连接…');
      return;
    }
    if (stopping || info.generation !== reply.data.generation) return;
    const next = new Room({ adaptiveStream: true, dynacast: true });
    room = next;
    generation = reply.data.generation;
    const update = () => { if (room === next) render(); };
    for (const event of [RoomEvent.ConnectionStateChanged, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted,
      RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished, RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected, RoomEvent.ActiveSpeakersChanged]) next.on(event, update);
    next.on(RoomEvent.TrackSubscribed, track => {
      if (room !== next) return;
      if (track.kind === Track.Kind.Audio) {
        const audio = track.attach();
        sounds.set(track.sid, { track, element: audio });
        document.body.append(audio);
        if (chosenSpeaker && audio.setSinkId) void audio.setSinkId(chosenSpeaker).catch(() => {});
      }
      update();
    });
    next.on(RoomEvent.TrackUnsubscribed, track => {
      if (room !== next) return;
      const sound = sounds.get(track.sid);
      if (sound) removeTrack(sound);
      sounds.delete(track.sid);
      update();
    });
    next.on(RoomEvent.Disconnected, () => {
      if (room !== next) return;
      void disconnect();
      render();
    });
    try {
      await next.connect(reply.data.url, reply.data.token);
      if (stopping || room !== next || info.generation !== state.generation) {
        if (room === next) await disconnect();
        return;
      }
      showError('');
      byId('devices').hidden = false;
      if (preferences.microphone) await updateMedia('microphone', true);
      if (preferences.camera) await updateMedia('camera', true);
    } catch {
      showError('媒体连接中断，正在重试。');
      if (room === next) await disconnect();
    }
    render();
  })();
  connecting = attempt;
  try { await attempt; } finally {
    connecting = undefined;
    if (!stopping && info?.state !== 'RINGING' && generation !== info?.generation) {
      clearTimeout(retry);
      retry = setTimeout(connect, 1200);
    }
  }
}

async function updateMedia(kind, enabled) {
  const local = room?.localParticipant;
  if (!local) return;
  try {
    if (kind === 'camera') await local.setCameraEnabled(enabled);
    else await local.setMicrophoneEnabled(enabled);
    preferences[kind] = enabled;
    showError('');
  } catch { showError(kind === 'camera' ? '无法开启摄像头，请检查设备和系统权限。' : '无法开启麦克风，请检查设备和系统权限。'); }
  render();
}

async function refreshDevices() {
  const list = byId('device-list');
  list.replaceChildren();
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const [kind, label] of [['audioinput', '麦克风'], ['videoinput', '摄像头'], ['audiooutput', '扬声器']]) {
    const options = devices.filter(device => device.kind === kind);
    if (!options.length) continue;
    const field = document.createElement('label');
    field.textContent = label;
    const select = document.createElement('select');
    if (kind === 'audiooutput' && !HTMLMediaElement.prototype.setSinkId) continue;
    for (const [index, device] of options.entries()) {
      const option = document.createElement('option');
      option.value = device.deviceId;
      option.textContent = device.label || `${label} ${index + 1}`;
      select.append(option);
    }
    select.value = kind === 'audiooutput' ? chosenSpeaker || options[0].deviceId : room?.getActiveDevice(kind) || options[0].deviceId;
    select.onchange = async () => {
      try {
        if (kind === 'audiooutput') {
          await Promise.all([...sounds.values()].map(sound => sound.element.setSinkId(select.value)));
          chosenSpeaker = select.value;
        } else await room?.switchActiveDevice(kind, select.value);
        showError('');
      } catch { showError('无法切换此设备。'); }
    };
    field.append(select);
    list.append(field);
  }
}

async function send(action, user) {
  if (stopping) return;
  if (action !== 'REMOVE_PARTICIPANT') {
    stopping = true;
    preferences = { microphone: false, camera: false };
    await disconnect();
    render();
  }
  const reply = await window.callWindow.action(action, user);
  if (!reply.ok) {
    stopping = false;
    showError('操作未完成，请重试。');
    const next = await window.callWindow.state();
    if (next.ok) apply(next.data);
  }
}

function apply(update) {
  if (!update?.state) return;
  info = update.state;
  preferences ??= { ...update.choices };
  byId('title').textContent = info.title;
  byId('end').hidden = info.kind !== 'GROUP' || !info.can_manage;
  byId('leave').textContent = info.kind === 'GROUP' ? '离开' : info.state === 'RINGING' ? '取消呼叫' : '挂断';
  render();
  void connect();
}

byId('minimize').onclick = () => void window.callWindow.minimize();
byId('mic').onclick = () => void updateMedia('microphone', !room?.localParticipant.isMicrophoneEnabled);
byId('camera').onclick = () => void updateMedia('camera', !room?.localParticipant.isCameraEnabled);
byId('leave').onclick = () => void send(info.kind === 'GROUP' ? 'LEAVE' : info.state === 'RINGING' ? 'CANCEL' : 'END');
byId('end').onclick = () => byId('end-dialog').showModal();
byId('end-dialog').onclose = () => { if (byId('end-dialog').returnValue === 'end') void send('END'); };
byId('devices').ontoggle = () => { if (byId('devices').open) void refreshDevices().catch(() => showError('无法列出媒体设备。')); };
window.callWindow.onState(apply);
void window.callWindow.state().then(reply => { if (reply.ok) apply(reply.data); });
setInterval(status, 1000);
