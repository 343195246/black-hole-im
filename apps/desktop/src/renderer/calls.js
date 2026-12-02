let currentCall;
let groupCall;
let callsEnabled = false;
let callRefresh = 0;
let pendingPreview;
let previewStream;
let previewGeneration = 0;
let alertAudio;
let ringingOffer;
let ringDeadline;
let answeringOffer;
let foreground = !document.hidden && document.hasFocus();

function stopAlertSound() {
  clearTimeout(ringDeadline);
  ringingOffer = undefined;
  alertAudio?.pause();
  alertAudio = undefined;
}

function playAlertSound(name, offer) {
  stopAlertSound();
  const audio = new Audio('assets/sounds/' + name + '.wav');
  alertAudio = audio;
  ringingOffer = offer;
  audio.loop = Boolean(offer);
  const release = () => { if (alertAudio === audio) stopAlertSound(); };
  const failed = reason => {
    if (alertAudio !== audio) return;
    console.warn('[Audio] Could not play ' + name + ': ' + reason);
    release();
  };
  audio.onended = release;
  audio.onerror = () => failed('media error ' + (audio.error?.code ?? 'unknown'));
  void audio.play().catch(error => failed(error.name));
}

function incomingOfferExpiry(offer, serverTime, previous) {
  const end = Date.parse(offer.deadline_at);
  const server = Date.parse(serverTime);
  const start = Date.parse(offer.created_at);
  // The service enforces a 35s direct-call invitation. An older proxy may omit Date.
  const duration = end - (Number.isFinite(server) ? server : start);
  const remaining = Number.isFinite(duration) ? Math.max(0, Math.min(35000, duration)) : 35000;
  const last = previous?.id === offer.id ? previous.ringUntil : undefined;
  return Math.min(last ?? Infinity, performance.now() + remaining);
}

function updateRingSound(offer) {
  const remaining = offer?.ringUntil - performance.now();
  if (!offer || remaining <= 0 || !foreground) {
    if (ringingOffer) stopAlertSound();
    return;
  }
  if (ringingOffer === offer.id) return;
  playAlertSound(offer.media_mode === 'VIDEO' ? 'video-call' : 'voice-call', offer.id);
  // A lost connection must not extend a known invitation beyond its expiry.
  if (Number.isFinite(remaining)) ringDeadline = setTimeout(stopAlertSound, remaining);
}

const callErrors = {
  CALL_BUSY: '当前已有通话，或对方正在通话。',
  CALL_FULL: '通话已满，请稍后再试。',
  CALL_EXPIRED: '这次通话已结束。',
  CALL_ALREADY_ANSWERED: '来电已在其他设备接听。',
  CALL_UNAVAILABLE: '通话服务暂不可用。',
};

function callEntry() {
  const thread = state.selected;
  const visible = state.account?.device_status === 'ACTIVE' && ['DIRECT', 'GROUP'].includes(thread?.type);
  if (!visible) return { visible, canJoin: false, reason: '请先打开聊天。' };
  if (thread.encryption_mode !== 'CLOUD') return { visible, canJoin: false, reason: '此会话尚未开放音视频通话。' };
  if (!callsEnabled) return { visible, canJoin: false, reason: '通话服务尚未启用，请检查后端 LiveKit 配置。' };
  if (thread.type === 'GROUP' && groupCall?.conversation_id === thread.conversation_id && groupCall.state === 'ACTIVE') {
    return { visible, canJoin: true, reason: '群内已有通话，可直接加入。' };
  }
  const reason = thread.type === 'GROUP' && !['OWNER', 'ADMIN'].includes(thread.role)
    ? '群主或管理员可发起通话。' : '';
  return { visible, canJoin: false, reason };
}

let callMenuConversation;
function paintCallEntry() {
  const { visible, canJoin, reason } = callEntry();
  const menu = element('call-menu');
  if (!visible || callMenuConversation !== state.selected?.conversation_id) menu.open = false;
  callMenuConversation = state.selected?.conversation_id;
  menu.hidden = !visible;
  element('audio-call').disabled = element('video-call').disabled = Boolean(reason);
  element('join-call-menu').hidden = !canJoin;
  const status = element('call-menu-status');
  status.hidden = !reason;
  status.textContent = reason;
  const join = element('join-group-call');
  join.hidden = !canJoin;
  if (canJoin) join.textContent = `${groupCall.participant_count} 人通话中 · 加入`;
  const ringing = callsEnabled && state.account?.device_status === 'ACTIVE' &&
    currentCall?.direction === 'INCOMING' && currentCall.state === 'RINGING' && !currentCall.muted;
  element('incoming-call').hidden = !ringing;
  updateRingSound(ringing && currentCall.id !== answeringOffer && currentCall.id !== pendingPreview?.call ? currentCall : null);
  if (ringing) {
    const avatar = element('incoming-call-avatar');
    if (avatar.dataset.callId !== currentCall.id) {
      avatar.dataset.callId = currentCall.id;
      setAvatar(avatar, currentCall.title, false, currentCall.peer_user_id);
    }
    element('incoming-call-title').textContent = `${currentCall.title} · ${currentCall.media_mode === 'VIDEO' ? '视频来电' : '语音来电'}`;
    element('answer-video-call').hidden = currentCall.media_mode !== 'VIDEO';
    element('answer-call').textContent = currentCall.media_mode === 'VIDEO' ? '仅语音接听' : '接听';
  }
  element('return-to-call').hidden = !currentCall?.is_this_device;
  element('record-voice').disabled = Boolean(currentCall?.is_this_device);
  element('show-call-history').hidden = !callsEnabled;
  paintProfileCalls();
}

async function refreshCalls() {
  const version = ++callRefresh;
  const account = state.account;
  if (account?.device_status !== 'ACTIVE') {
    currentCall = groupCall = undefined;
    callsEnabled = false;
    stopAlertSound();
    paintCallEntry();
    return;
  }
  const thread = state.selected;
  paintCallEntry();
  try {
    const [active, group] = await Promise.all([call('calls', { operation: 'active' }),
      thread?.type === 'GROUP' && thread.encryption_mode === 'CLOUD'
        ? call('calls', { operation: 'active', conversation: thread.conversation_id }).catch(() => null)
        : null]);
    if (version !== callRefresh || account !== state.account) return;
    const previous = currentCall;
    currentCall = active.call;
    if (currentCall?.state === 'RINGING') currentCall.ringUntil = incomingOfferExpiry(currentCall, active.server_time, previous);
    groupCall = group?.call;
    callsEnabled = active.enabled;
    if (previous?.is_this_device || currentCall?.is_this_device) {
      void call('callSurface', { id: currentCall?.id }).catch(() => {});
    }
    paintCallEntry();
  } catch {
    // Keep the current surface when IM is temporarily disconnected.
  }
}

function callRequest(operation) {
  return call('calls', { ...operation, request: crypto.randomUUID() });
}

function callError(error) {
  feedback('thread-feedback', callErrors[error.message] || '通话操作未完成，请重试。', true);
  void refreshCalls();
}

async function activateCall(operation, choices) {
  const answering = ['ACCEPT', 'DECLINE'].includes(operation.action) ? operation.call : undefined;
  if (answering) {
    answeringOffer = answering;
    updateRingSound(null);
  }
  try {
    const updated = await callRequest(operation);
    currentCall = updated.state === 'ENDED' ? null : updated;
    if (currentCall?.is_this_device) {
      clearVoiceComposer();
      releaseVoiceMessage();
      await call('callSurface', { id: updated.id, choices, show: true });
    }
    await refreshCalls();
  } catch (error) { callError(error); }
  finally {
    if (answering && answeringOffer === answering) {
      answeringOffer = undefined;
      paintCallEntry();
    }
  }
}

async function startCall(mode) {
  const thread = state.selected;
  if (!thread || callEntry().reason) return;
  const operation = { operation: 'start', conversation: thread.conversation_id, mode };
  if (mode === 'VIDEO' || thread.type === 'GROUP') {
    openCallPreview(operation, mode === 'VIDEO' ? '视频通话' : '群内语音通话',
      { camera: mode === 'VIDEO', microphone: thread.type === 'DIRECT' });
  } else await activateCall(operation, { microphone: true, camera: false });
}

function stopCallPreview() {
  previewStream?.getTracks().forEach(track => track.stop());
  previewStream = undefined;
  element('call-preview-video').srcObject = null;
}

async function updateCallPreview() {
  const request = pendingPreview;
  const generation = ++previewGeneration;
  const video = element('call-preview-video');
  const enabled = element('call-preview-camera').checked;
  const note = element('call-preview-feedback');
  stopCallPreview();
  note.hidden = true;
  video.hidden = true;
  if (!enabled) return;
  element('confirm-call-preview').disabled = true;
  try {
    await call('callPreview', true);
    if (generation !== previewGeneration) return;
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    if (generation !== previewGeneration || pendingPreview !== request || !element('call-preview-camera').checked) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    previewStream = stream;
    video.srcObject = stream;
    video.hidden = false;
  } catch {
    if (generation !== previewGeneration || pendingPreview !== request) return;
    element('call-preview-camera').checked = false;
    note.textContent = '摄像头不可用，可以仅用语音继续。';
    note.hidden = false;
  } finally {
    if (generation === previewGeneration) {
      element('confirm-call-preview').disabled = false;
      void call('callPreview', false).catch(() => {});
    }
  }
}

function openCallPreview(operation, title, { camera = false, microphone = false } = {}) {
  pendingPreview = operation;
  if (operation.action === 'ACCEPT') updateRingSound(null);
  element('call-preview-title').textContent = title;
  element('call-preview-camera').checked = camera;
  element('call-preview-mic').checked = microphone;
  element('confirm-call-preview').disabled = false;
  if (!element('call-preview').open) element('call-preview').showModal();
  void updateCallPreview();
}

function answerAction(action) {
  return { operation: 'action', call: currentCall.id, action };
}

function paintProfileCalls() {
  const peer = profileView?.userId;
  const matching = state.selected?.peer_user_id === peer;
  element('profile-calls').hidden = !callsEnabled || !peer || element('profile-chat').hidden ||
    (matching ? state.selected.encryption_mode !== 'CLOUD' : !state.contacts.has(peer));
}

async function callFromProfile(mode) {
  const view = profileView;
  if (!view?.userId) return;
  try {
    const selected = state.selected;
    if (selected?.peer_user_id !== view.userId || selected.encryption_mode !== 'CLOUD') {
      const opened = await call('open', { userId: view.userId, encryptionMode: 'CLOUD' });
      if (view !== profileView || view.account !== state.account) return;
      element('profile-dialog').close();
      await selectSection('conversations');
      await openThread({ ...opened, peer_user_id: view.userId }, view.profile.display_name || view.profile.username);
    } else element('profile-dialog').close();
    await startCall(mode);
  } catch (error) { callError(error); }
}

element('audio-call').onclick = () => void startCall('AUDIO');
element('video-call').onclick = () => void startCall('VIDEO');
element('profile-audio-call').onclick = () => void callFromProfile('AUDIO');
element('profile-video-call').onclick = () => void callFromProfile('VIDEO');
element('reject-call').onclick = () => { if (currentCall) void activateCall(answerAction('DECLINE')); };
element('answer-call').onclick = () => { if (currentCall) void activateCall(answerAction('ACCEPT'), { microphone: true }); };
element('answer-video-call').onclick = () => {
  if (currentCall) openCallPreview(answerAction('ACCEPT'), '视频接听', { camera: true, microphone: true });
};
function joinGroupCall() {
  if (callEntry().canJoin) openCallPreview({ operation: 'action', action: 'JOIN', call: groupCall.id }, '加入群通话');
}
element('join-group-call').onclick = element('join-call-menu').onclick = joinGroupCall;
element('return-to-call').onclick = () => {
  if (currentCall) void call('callSurface', { id: currentCall.id, show: true }).catch(callError);
};
element('call-preview-camera').onchange = () => void updateCallPreview();
element('call-preview').addEventListener('close', () => {
  previewGeneration++;
  pendingPreview = undefined;
  paintCallEntry();
  stopCallPreview();
  void call('callPreview', false).catch(() => {});
});
element('confirm-call-preview').onclick = () => {
  const operation = pendingPreview;
  const choices = { camera: element('call-preview-camera').checked, microphone: element('call-preview-mic').checked };
  element('call-preview').close();
  stopCallPreview();
  if (operation) void activateCall(operation, choices);
};

let callHistoryPage;
async function loadCallHistory(reset) {
  const list = element('call-history-list');
  const more = element('call-history-more');
  if (reset) list.replaceChildren();
  more.hidden = true;
  try {
    const result = await call('calls', { operation: 'history', page: reset ? undefined : callHistoryPage });
    if (!element('call-history').open) return;
    for (const record of result.items) {
      const outcome = { NO_ANSWER: '未接通', DECLINED: '已拒绝', CANCELED: '已取消' }[record.end_reason] || '已结束';
      row(list, record.title, `${record.media_mode === 'VIDEO' ? '视频' : '语音'} · ${outcome} · ${new Date(record.created_at).toLocaleString()}`, [
        makeButton('查看会话', async () => {
          element('call-history').close();
          await selectSection('conversations');
          const found = state.conversationPage?.items.find(item => item.conversation_id === record.conversation_id);
          if (found) await openThread(found, record.title);
        }),
      ]);
    }
    if (!list.childElementCount) list.append(node('p', 'empty', '暂无通话记录'));
    callHistoryPage = result.next_page_token;
    more.hidden = !callHistoryPage;
  } catch (error) { list.append(node('p', 'feedback', callErrors[error.message] || '无法读取通话记录。')); }
}
element('show-call-history').onclick = () => {
  element('call-history').showModal();
  void loadCallHistory(true);
};
element('call-history-more').onclick = () => void loadCallHistory(false);

window.blackhole?.onCallRefresh?.(refreshCalls);
window.blackhole?.onRealtime?.(({ events, snapshot, reset, ready, messageAlert }) => {
  if (messageAlert && state.account?.device_status === 'ACTIVE' && !alertAudio &&
      !currentCall?.is_this_device) playAlertSound('message');
  if (snapshot || reset || ready || events?.some(event => ['call.updated', 'group.updated', 'block.updated', 'contact.updated'].includes(event.event))) {
    void refreshCalls();
  }
});
window.addEventListener('blackhole:call-context', refreshCalls);
window.addEventListener('blackhole:call-profile', paintProfileCalls);
window.blackhole?.onForeground?.(focused => {
  foreground = focused;
  if (focused) paintCallEntry(); else stopAlertSound();
});
window.addEventListener('pagehide', stopAlertSound);
setInterval(() => { if (state.account && callsEnabled) void refreshCalls(); }, 2500);
