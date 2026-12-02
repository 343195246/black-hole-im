part of 'main.dart';

typedef _CallChoices = ({bool microphone, bool camera});
const _listenOnly = (microphone: false, camera: false);

String _callRequestId() {
  final random = Random.secure();
  return base64UrlEncode(List.generate(18, (_) => random.nextInt(256)));
}

String _callError(ImApiError error) => switch (error.code) {
  'CALL_BUSY' => '已有通话，或对方正在通话。',
  'CALL_FULL' => '通话已满，请稍后再试。',
  'CALL_EXPIRED' => '这次通话已结束。',
  'CALL_ALREADY_ANSWERED' => '来电已在其他设备接听。',
  'CALL_UNAVAILABLE' => '通话服务暂不可用。',
  _ => error.message,
};

class _Calls extends ChangeNotifier {
  _Calls(this.api, this.session, this.alerts);

  final ImApi api;
  final Session session;
  final ChatAlerts alerts;
  bool enabled = false;
  bool pageOpen = false;
  bool _closed = false;
  bool _foreground = false;
  bool _connecting = false;
  bool _operating = false;
  bool _refreshing = false;
  bool _needsRefresh = false;
  bool speaker = false;
  String? error;
  Timer? _poll;
  Timer? _retry;
  JsonObject? active;
  lk.Room? room;
  lk.EventsListener<lk.RoomEvent>? _events;
  int? _generation;
  _CallChoices _choices = _listenOnly;

  bool get onDevice => active?['is_this_device'] == true;
  bool get group => active?['kind'] == 'GROUP';
  bool get connected => room?.connectionState == lk.ConnectionState.connected;
  bool get busy => _operating;

  void _changed() {
    if (!_closed) notifyListeners();
  }

  void setForeground(bool value) {
    if (_closed) return;
    _foreground = value;
    if (!value) alerts.stop();
    _poll?.cancel();
    if (value) {
      unawaited(refresh());
      _poll = Timer.periodic(const Duration(seconds: 3), (tick) {
        // A failed initial lookup (or a node enabling calls later) must not
        // disable the fallback when WebSocket wakeups are unavailable.
        if (enabled || tick.tick % 4 == 0) unawaited(refresh());
      });
    } else if (_choices.camera) {
      _choices = (camera: false, microphone: _choices.microphone);
      if (connected) unawaited(toggleMedia(camera: true, enable: false));
    }
  }

  Future<void> refresh() async {
    if (_closed) return;
    if (_refreshing || _operating) {
      _needsRefresh = true;
      return;
    }
    _refreshing = true;
    try {
      final result = await api.activeCall(session);
      if (_closed || _operating) return;
      enabled = result['enabled'] == true;
      _apply(result['call'] as JsonObject?);
    } on ImApiError catch (error) {
      if (const {'AUTH_REQUIRED', 'DEVICE_REVOKED'}.contains(error.code))
        _apply(null);
    } finally {
      _refreshing = false;
      if (_needsRefresh && !_operating && !_closed) {
        _needsRefresh = false;
        unawaited(refresh());
      }
    }
  }

  void _apply(JsonObject? state) {
    if (_closed) return;
    final previous = active;
    active =
        state == null ||
            state['state'] == 'ENDED' ||
            state['participation'] == 'LEFT'
        ? null
        : state;
    if (_foreground) {
      alerts.ringing(enabled ? active : null, serverTime: api.callServerTime);
    }
    if (_foreground &&
        enabled &&
        active?['state'] == 'RINGING' &&
        active?['direction'] == 'INCOMING' &&
        active?['muted'] != true &&
        previous?['id'] != active?['id']) {
      unawaited(HapticFeedback.vibrate());
    }
    if (!onDevice ||
        previous?['id'] != active?['id'] ||
        (room != null && active?['generation'] != _generation)) {
      unawaited(_disconnect());
    }
    _changed();
    if (onDevice) unawaited(_connect());
  }

  Future<bool> start(String conversation, String mode, _CallChoices choices) =>
      _run(
        () => api.startCall(session, conversation, _callRequestId(), mode),
        choices,
      );

  Future<bool> action(
    String action, {
    String? id,
    _CallChoices? choices,
    String? user,
  }) {
    final call = id ?? active?['id'];
    if (call is! String || _operating) return Future.value(false);
    if (call == active?['id'] && (action == 'ACCEPT' || action == 'DECLINE')) {
      alerts.stop();
    }
    if (onDevice &&
        call == active?['id'] &&
        const {'LEAVE', 'END', 'CANCEL'}.contains(action)) {
      _choices = _listenOnly;
      unawaited(_disconnect());
    }
    return _run(
      () => api.callAction(session, call, _callRequestId(), action, user: user),
      choices,
    );
  }

  Future<bool> _run(
    Future<JsonObject> Function() request,
    _CallChoices? choices,
  ) async {
    if (_closed || _operating) return false;
    _operating = true;
    error = null;
    _changed();
    try {
      final state = await request();
      if (_closed) return false;
      if (choices != null) _choices = choices;
      if (state['is_this_device'] == true ||
          state['direction'] != 'GROUP' ||
          state['id'] == active?['id'])
        _apply(state);
      return onDevice;
    } on ImApiError catch (failure) {
      error = _callError(failure);
      return false;
    } finally {
      _operating = false;
      _changed();
      unawaited(refresh());
    }
  }

  Future<void> _disconnect() async {
    _retry?.cancel();
    final current = room;
    final listener = _events;
    room = null;
    _events = null;
    _generation = null;
    if (current == null) return;
    current.removeListener(_changed);
    await listener?.dispose();
    await current.dispose();
  }

  Future<void> _connect() async {
    final state = active;
    if (_closed ||
        !_foreground ||
        state == null ||
        !onDevice ||
        _connecting ||
        state['state'] == 'RINGING' ||
        _generation == state['generation'])
      return;
    _connecting = true;
    try {
      final token = await api.callMediaToken(session, stringField(state, 'id'));
      if (_closed ||
          !_foreground ||
          !onDevice ||
          active?['id'] != state['id'] ||
          active?['generation'] != token['generation'])
        return;
      final next = lk.Room(
        roomOptions: const lk.RoomOptions(adaptiveStream: true, dynacast: true),
      );
      room = next;
      _generation = token['generation'] as int;
      next.addListener(_changed);
      _events = next.createListener()
        ..on<lk.RoomDisconnectedEvent>((_) {
          if (room != next) return;
          // The listener can be disposed after the event has been delivered.
          scheduleMicrotask(() async {
            if (room != next) return;
            await _disconnect();
            _changed();
            if (!_closed) _retry = Timer(const Duration(seconds: 1), _connect);
          });
        });
      try {
        await next.connect(
          stringField(token, 'url'),
          stringField(token, 'token'),
        );
        if (_closed || room != next) return;
        if (_choices.microphone) await toggleMedia(camera: false, enable: true);
        if (_choices.camera && _foreground)
          await toggleMedia(camera: true, enable: true);
      } on Exception {
        if (room == next) await _disconnect();
        if (!_closed) error = '媒体连接中断，正在重试。';
      }
    } on ImApiError catch (failure) {
      if (failure.code != 'CALL_MEDIA_PENDING') error = _callError(failure);
    } finally {
      _connecting = false;
      if (!_closed &&
          onDevice &&
          _foreground &&
          _generation != active?['generation']) {
        _retry?.cancel();
        _retry = Timer(const Duration(milliseconds: 900), _connect);
      }
      _changed();
    }
  }

  Future<void> toggleMedia({required bool camera, required bool enable}) async {
    final participant = room?.localParticipant;
    if (participant == null || (camera && enable && !_foreground)) return;
    try {
      if (camera) {
        await participant.setCameraEnabled(enable);
        _choices = (camera: enable, microphone: _choices.microphone);
      } else {
        await participant.setMicrophoneEnabled(enable);
        _choices = (camera: _choices.camera, microphone: enable);
      }
      error = null;
    } on Exception {
      error = camera ? '无法开启摄像头，请检查系统权限。' : '无法开启麦克风，请检查系统权限。';
    }
    _changed();
  }

  Future<void> toggleSpeaker() async {
    try {
      await lk.AudioManager.instance.setSpeakerOutputPreferred(!speaker);
      speaker = !speaker;
    } on Exception {
      error = '无法切换音频输出。';
    }
    _changed();
  }

  Future<void> show(BuildContext context) async {
    if (pageOpen || !onDevice || !context.mounted) return;
    pageOpen = true;
    _changed();
    try {
      await Navigator.of(
        context,
        rootNavigator: true,
      ).push<void>(MaterialPageRoute(builder: (_) => _CallPage(this)));
    } finally {
      pageOpen = false;
      _changed();
    }
  }

  @override
  void dispose() {
    _closed = true;
    alerts.stop();
    _poll?.cancel();
    unawaited(_disconnect());
    super.dispose();
  }
}

Future<_CallChoices?> _previewCall(
  BuildContext context,
  String title,
  _CallChoices choices,
) => showModalBottomSheet<_CallChoices>(
  context: context,
  isScrollControlled: true,
  useSafeArea: true,
  builder: (_) => _CallPreview(title, choices),
);

class _CallPreview extends StatefulWidget {
  const _CallPreview(this.title, this.choices);
  final String title;
  final _CallChoices choices;

  @override
  State<_CallPreview> createState() => _CallPreviewState();
}

class _CallPreviewState extends State<_CallPreview> {
  bool _loading = false;
  late bool _microphone = widget.choices.microphone;
  lk.LocalVideoTrack? _track;
  String? _error;

  @override
  void initState() {
    super.initState();
    if (widget.choices.camera) unawaited(_camera(true));
  }

  Future<void> _camera(bool on) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      if (on) {
        final track = await lk.LocalVideoTrack.createCameraTrack();
        if (!mounted) {
          await track.dispose();
          return;
        }
        _track = track;
      } else {
        final track = _track;
        _track = null;
        await track?.dispose();
      }
    } on Exception {
      _error = '摄像头不可用，可以仅用语音继续。';
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _confirm() async {
    final track = _track;
    final choices = (microphone: _microphone, camera: track != null);
    setState(() {
      _track = null;
      _loading = true;
    });
    await track?.dispose();
    if (mounted) Navigator.of(context).pop(choices);
  }

  @override
  void dispose() {
    unawaited(_track?.dispose());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => SafeArea(
    child: SingleChildScrollView(
      padding: const EdgeInsets.all(20),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(widget.title, style: Theme.of(context).textTheme.titleLarge),
          if (_track case final track?)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: SizedBox(height: 190, child: lk.VideoTrackRenderer(track)),
            ),
          if (_error case final error?) _Status(error, error: true),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('麦克风'),
            value: _microphone,
            onChanged: _loading
                ? null
                : (value) => setState(() => _microphone = value),
          ),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('摄像头'),
            value: _track != null,
            onChanged: _loading ? null : _camera,
          ),
          FilledButton(
            onPressed: _loading ? null : _confirm,
            child: const Text('继续'),
          ),
        ],
      ),
    ),
  );
}

class _CallOverlay extends StatelessWidget {
  const _CallOverlay(this.calls);
  final _Calls calls;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: calls,
    builder: (context, _) {
      final active = calls.active;
      final ringing =
          active?['direction'] == 'INCOMING' &&
          active?['state'] == 'RINGING' &&
          active?['muted'] != true;
      if (!ringing && (!calls.onDevice || calls.pageOpen))
        return const SizedBox.shrink();
      final title = active?['title'] as String? ?? '通话';
      final video = active?['media_mode'] == 'VIDEO';
      return Positioned(
        top:
            MediaQuery.paddingOf(context).top +
            (ringing ? 8 : kToolbarHeight + 4),
        left: ringing ? 12 : null,
        right: 12,
        width: ringing ? null : 175,
        child: Material(
          color: Theme.of(context).colorScheme.primaryContainer,
          borderRadius: BorderRadius.circular(12),
          elevation: 2,
          child: ringing
              ? Padding(
                  padding: const EdgeInsets.fromLTRB(14, 8, 10, 4),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          _ChatAvatar(
                            title,
                            radius: 16,
                            photo: _peerPhoto(
                              calls.api,
                              calls.session,
                              active?['peer_user_id'],
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              '$title · ${video ? '视频来电' : '语音来电'}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                      ),
                      if (calls.error case final error?)
                        _Status(error, error: true),
                      Wrap(
                        spacing: 6,
                        children: [
                          TextButton(
                            onPressed: calls.busy
                                ? null
                                : () => calls.action('DECLINE'),
                            child: const Text('拒绝'),
                          ),
                          FilledButton(
                            onPressed: calls.busy
                                ? null
                                : () => _answer(context, video: false),
                            child: Text(video ? '仅语音接听' : '接听'),
                          ),
                          if (video)
                            OutlinedButton(
                              onPressed: calls.busy
                                  ? null
                                  : () => _answer(context, video: true),
                              child: const Text('视频接听'),
                            ),
                        ],
                      ),
                    ],
                  ),
                )
              : Row(
                  children: [
                    IconButton(
                      tooltip:
                          calls.room?.localParticipant?.isMicrophoneEnabled() ==
                              true
                          ? '静音'
                          : '打开麦克风',
                      icon: Icon(
                        calls.room?.localParticipant?.isMicrophoneEnabled() ==
                                true
                            ? Icons.mic
                            : Icons.mic_off,
                        size: 18,
                      ),
                      onPressed: calls.connected
                          ? () => calls.toggleMedia(
                              camera: false,
                              enable:
                                  calls.room?.localParticipant
                                      ?.isMicrophoneEnabled() !=
                                  true,
                            )
                          : null,
                    ),
                    Expanded(
                      child: TextButton(
                        onPressed: () => calls.show(context),
                        child: const Text('返回通话'),
                      ),
                    ),
                  ],
                ),
        ),
      );
    },
  );

  Future<void> _answer(BuildContext context, {required bool video}) async {
    final call = calls.active?['id'] as String?;
    final choices = video
        ? await _previewCall(context, '视频接听', (microphone: true, camera: true))
        : (microphone: true, camera: false);
    if (choices == null || call == null || !context.mounted) return;
    final ok = await calls.action('ACCEPT', id: call, choices: choices);
    if (ok && context.mounted) await calls.show(context);
  }
}

class _ConversationCalls extends StatelessWidget {
  const _ConversationCalls({
    required this.calls,
    required this.id,
    required this.group,
    required this.canStart,
    required this.isCloud,
  });
  final _Calls calls;
  final String id;
  final bool group, canStart, isCloud;

  static Future<void> startCall(
    BuildContext context,
    _Calls calls,
    String id,
    bool group,
    bool video,
  ) async {
    final choices = video || group
        ? await _previewCall(context, video ? '视频通话' : '群内语音通话', (
            microphone: !group,
            camera: video,
          ))
        : (microphone: true, camera: false);
    if (!context.mounted || choices == null) return;
    final ok = await calls.start(id, video ? 'VIDEO' : 'AUDIO', choices);
    if (!context.mounted) return;
    if (ok)
      await calls.show(context);
    else if (calls.error case final error?) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error)));
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: calls,
    builder: (context, _) {
      final reason = !isCloud
          ? '此会话尚未开放音视频通话。'
          : !calls.enabled
          ? '通话服务尚未启用，请检查 LiveKit 配置。'
          : !canStart
          ? '群主或管理员可发起通话。'
          : null;
      return PopupMenuButton<bool>(
        tooltip: '音视频通话',
        icon: const Icon(Icons.call_outlined),
        position: PopupMenuPosition.under,
        onSelected: (video) => startCall(context, calls, id, group, video),
        itemBuilder: (_) => [
          PopupMenuItem(
            value: false,
            enabled: reason == null,
            child: const ListTile(
              leading: Icon(Icons.call_outlined),
              title: Text('语音通话'),
              contentPadding: EdgeInsets.zero,
            ),
          ),
          PopupMenuItem(
            value: true,
            enabled: reason == null,
            child: const ListTile(
              leading: Icon(Icons.videocam_outlined),
              title: Text('视频通话'),
              contentPadding: EdgeInsets.zero,
            ),
          ),
          if (reason != null)
            PopupMenuItem(enabled: false, child: Text(reason)),
        ],
      );
    },
  );
}

class _GroupCallBar extends StatefulWidget {
  const _GroupCallBar({required this.calls, required this.conversation});
  final _Calls calls;
  final String conversation;

  @override
  State<_GroupCallBar> createState() => _GroupCallBarState();
}

class _GroupCallBarState extends State<_GroupCallBar> {
  Timer? _timer;
  JsonObject? _call;
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(const Duration(seconds: 4), (_) => _update());
    _update();
  }

  Future<void> _update() async {
    if (!widget.calls.enabled || _loading) return;
    _loading = true;
    try {
      final result = await widget.calls.api.activeCall(
        widget.calls.session,
        conversation: widget.conversation,
      );
      if (mounted) setState(() => _call = result['call'] as JsonObject?);
    } on ImApiError {
      if (mounted) setState(() => _call = null);
    } finally {
      _loading = false;
    }
  }

  Future<void> _join() async {
    final id = _call?['id'] as String?;
    if (id == null) return;
    if (widget.calls.active?['id'] == id && widget.calls.onDevice) {
      await widget.calls.show(context);
      return;
    }
    final choices = await _previewCall(context, '加入群通话', _listenOnly);
    if (!mounted || choices == null) return;
    final ok = await widget.calls.action('JOIN', id: id, choices: choices);
    if (!mounted) return;
    if (ok)
      await widget.calls.show(context);
    else if (widget.calls.error case final error?) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error)));
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => _call?['state'] == 'ACTIVE'
      ? ListTile(
          dense: true,
          tileColor: Theme.of(context).colorScheme.primaryContainer,
          leading: const Icon(Icons.graphic_eq),
          title: Text('${_call?['participant_count'] ?? 0} 人通话中'),
          trailing: TextButton(onPressed: _join, child: const Text('加入')),
          onTap: _join,
        )
      : const SizedBox.shrink();
}

class _CallPage extends StatefulWidget {
  const _CallPage(this.calls);
  final _Calls calls;
  @override
  State<_CallPage> createState() => _CallPageState();
}

class _CallPageState extends State<_CallPage> {
  Timer? _clock;
  String? _pinned;
  _Calls get calls => widget.calls;

  @override
  void initState() {
    super.initState();
    calls.addListener(_changed);
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
  }

  void _changed() {
    if (!mounted) return;
    if (!calls.onDevice)
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && ModalRoute.of(context)?.isCurrent == true)
          Navigator.pop(context);
      });
    setState(() {});
  }

  @override
  void dispose() {
    _clock?.cancel();
    calls.removeListener(_changed);
    super.dispose();
  }

  String _status(JsonObject? call) {
    switch (call?['state']) {
      case 'RINGING':
        return '正在呼叫…';
      case 'PREPARING':
        return '正在准备群通话…';
      case 'CONNECTING':
        return '正在连接…';
      case 'ACTIVE':
        if (!calls.connected) return '正在重连…';
        final since = DateTime.tryParse('${call?['connected_at']}');
        final seconds = since == null
            ? 0
            : max(0, DateTime.now().difference(since).inSeconds);
        return '通话中 · ${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}';
      default:
        return '通话已结束';
    }
  }

  Widget _tile(
    lk.Participant? participant,
    String label, {
    bool local = false,
  }) {
    final video = participant?.videoTrackPublications
        .where((publication) => !publication.muted)
        .firstOrNull
        ?.track;
    final speaking = participant?.isSpeaking ?? false;
    final colors = Theme.of(context).colorScheme;
    final tileRadius = BorderRadius.circular(20);
    return GestureDetector(
      onTap: participant == null || local
          ? null
          : () => setState(() {
              _pinned = _pinned == participant.identity
                  ? null
                  : participant.identity;
            }),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: colors.surface.withValues(
            alpha: MediaQuery.highContrastOf(context) ? 1 : 0.48,
          ),
          border: Border.all(
            color: speaking ? colors.primary : colors.outlineVariant,
            width: speaking ? 2 : 1,
          ),
          borderRadius: tileRadius,
        ),
        child: ClipRRect(
          borderRadius: tileRadius,
          child: Stack(
            fit: StackFit.expand,
            children: [
              if (video is lk.VideoTrack)
                lk.VideoTrackRenderer(video)
              else
                Center(child: _ChatAvatar(label, radius: 28)),
              Positioned(
                left: 8,
                right: 8,
                bottom: 8,
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: const Color(0xe6201921),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 9,
                        vertical: 3,
                      ),
                      child: Text(
                        speaking ? '$label · 发言中' : label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(color: Colors.white),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _showPeople() => showModalBottomSheet<void>(
    context: context,
    builder: (context) => ListenableBuilder(
      listenable: calls,
      builder: (context, _) {
        final members = resultItems({'items': calls.active?['participants']});
        final remotes = calls.room?.remoteParticipants.values.toList() ?? [];
        return SafeArea(
          child: ListView(
            shrinkWrap: true,
            children: [
              const ListTile(title: Text('通话成员')),
              for (final participant in remotes)
                ListTile(
                  leading: _ChatAvatar(participant.name),
                  title: Text(participant.name),
                  onTap: () {
                    setState(() => _pinned = participant.identity);
                    Navigator.pop(context);
                  },
                  trailing: calls.active?['can_manage'] == true
                      ? TextButton(
                          onPressed: () {
                            final member = members
                                .where(
                                  (item) =>
                                      item['identity'] == participant.identity,
                                )
                                .firstOrNull;
                            if (member?['user_id'] case final String user) {
                              Navigator.pop(context);
                              unawaited(
                                calls.action('REMOVE_PARTICIPANT', user: user),
                              );
                            }
                          },
                          child: const Text('移出'),
                        )
                      : null,
                ),
            ],
          ),
        );
      },
    ),
  );

  @override
  Widget build(BuildContext context) {
    final call = calls.active;
    final local = calls.room?.localParticipant;
    final remote = calls.room?.remoteParticipants.values.toList() ?? [];
    remote.sort((a, b) {
      if (a.identity == _pinned) return -1;
      if (b.identity == _pinned) return 1;
      return (b.isSpeaking ? 1 : 0).compareTo(a.isSpeaking ? 1 : 0);
    });
    final title = call?['title'] as String? ?? '通话';
    final mic = local?.isMicrophoneEnabled() ?? false;
    final camera = local?.isCameraEnabled() ?? false;
    final colors = Theme.of(context).colorScheme;
    return ChatScaffold(
      appBar: AppBar(
        primary: false,
        backgroundColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        foregroundColor: colors.onSurface,
        leading: IconButton(
          tooltip: '收起通话',
          icon: const Icon(Icons.keyboard_arrow_down),
          onPressed: () => Navigator.pop(context),
        ),
        title: Text(title),
        actions: [
          if (calls.group)
            IconButton(
              onPressed: _showPeople,
              icon: const Icon(Icons.group_outlined),
              tooltip: '通话成员',
            ),
          if (calls.group && call?['can_manage'] == true)
            PopupMenuButton<String>(
              tooltip: '管理通话',
              onSelected: (_) async {
                if (await _confirmOperation(context, '为所有人结束通话') && mounted)
                  await calls.action('END');
              },
              itemBuilder: (_) => const [
                PopupMenuItem(value: 'end', child: Text('结束群通话')),
              ],
            ),
        ],
      ),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            children: [
              Chip(label: Text(_status(call)), backgroundColor: colors.surface),
              const SizedBox(height: 10),
              Expanded(
                child: remote.isEmpty && local == null
                    ? _tile(null, title)
                    : !calls.group
                    ? Stack(
                        fit: StackFit.expand,
                        children: [
                          _tile(remote.firstOrNull, title),
                          if (local != null && camera)
                            Positioned(
                              right: 8,
                              bottom: 8,
                              width: 92,
                              height: 122,
                              child: _tile(local, '我', local: true),
                            ),
                        ],
                      )
                    : GridView.count(
                        crossAxisCount: remote.isEmpty ? 1 : 2,
                        crossAxisSpacing: 6,
                        mainAxisSpacing: 6,
                        children: [
                          for (final participant in remote.take(4))
                            _tile(
                              participant,
                              participant.name.isEmpty
                                  ? '群成员'
                                  : participant.name,
                            ),
                          if (local != null) _tile(local, '我', local: true),
                        ],
                      ),
              ),
              if (calls.error case final error?)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 6),
                  child: Text(
                    error,
                    style: TextStyle(
                      color: colors.onErrorContainer,
                      backgroundColor: colors.errorContainer,
                    ),
                  ),
                ),
              const SizedBox(height: 8),
              FrostedPanel(
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 3,
                  ),
                  child: Wrap(
                    alignment: WrapAlignment.center,
                    spacing: 8,
                    runSpacing: 5,
                    children: [
                      IconButton.filledTonal(
                        tooltip: mic ? '静音' : '打开麦克风',
                        icon: Icon(mic ? Icons.mic : Icons.mic_off),
                        onPressed: calls.connected
                            ? () =>
                                  calls.toggleMedia(camera: false, enable: !mic)
                            : null,
                      ),
                      IconButton.filledTonal(
                        tooltip: camera ? '关闭摄像头' : '开启摄像头',
                        icon: Icon(
                          camera ? Icons.videocam : Icons.videocam_off,
                        ),
                        onPressed: calls.connected
                            ? () => calls.toggleMedia(
                                camera: true,
                                enable: !camera,
                              )
                            : null,
                      ),
                      IconButton.filledTonal(
                        tooltip: calls.speaker ? '关闭扬声器' : '打开扬声器',
                        icon: Icon(
                          calls.speaker ? Icons.volume_up : Icons.hearing,
                        ),
                        onPressed: calls.connected ? calls.toggleSpeaker : null,
                      ),
                      FilledButton.icon(
                        style: FilledButton.styleFrom(
                          backgroundColor: colors.error,
                          foregroundColor: colors.onError,
                        ),
                        onPressed: !calls.onDevice || calls.busy
                            ? null
                            : () => calls.action(
                                calls.group
                                    ? 'LEAVE'
                                    : call?['state'] == 'RINGING'
                                    ? 'CANCEL'
                                    : 'END',
                              ),
                        label: Text(
                          calls.group
                              ? '离开'
                              : call?['state'] == 'RINGING'
                              ? '取消呼叫'
                              : '挂断',
                        ),
                        icon: const Icon(Icons.call_end),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _CallHistory extends StatefulWidget {
  const _CallHistory(this.calls, this.openConversation);
  final _Calls calls;
  final ValueChanged<JsonObject> openConversation;

  @override
  State<_CallHistory> createState() => _CallHistoryState();
}

class _CallHistoryState extends State<_CallHistory> {
  final _records = <JsonObject>[];
  String? _next, _failure;
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _failure = null;
    });
    try {
      final page = await widget.calls.api.callHistory(
        widget.calls.session,
        page: _next,
      );
      if (!mounted) return;
      _records.addAll(resultItems(page));
      _next = page['next_page_token'] as String?;
    } on ImApiError catch (error) {
      _failure = _callError(error);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('通话记录')),
    body: ListView(
      children: [
        if (_loading) const LinearProgressIndicator(),
        if (_failure case final failure?)
          ListTile(
            title: Text(failure),
            trailing: TextButton(onPressed: _load, child: const Text('重试')),
          ),
        if (_records.isEmpty && !_loading && _failure == null)
          const ListTile(title: Text('暂无通话记录')),
        for (final call in _records)
          ListTile(
            leading: Icon(
              call['media_mode'] == 'VIDEO'
                  ? Icons.videocam_outlined
                  : Icons.call_outlined,
            ),
            title: Text(stringField(call, 'title')),
            subtitle: Text(switch (call['end_reason']) {
              'NO_ANSWER' => '未接通',
              'DECLINED' => '已拒绝',
              'CANCELED' => '已取消',
              _ => '已结束',
            }),
            trailing: Text(
              DateTime.tryParse('${call['created_at']}')
                      ?.toLocal()
                      .toString()
                      .substring(0, 16) ??
                  '',
            ),
            onTap: () => widget.openConversation(call),
          ),
        if (_next != null && !_loading)
          TextButton(onPressed: _load, child: const Text('加载更多')),
      ],
    ),
  );
}
