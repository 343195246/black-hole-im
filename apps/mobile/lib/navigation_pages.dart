part of 'main.dart';

typedef _SheetAction = ({String key, String label, IconData icon, bool danger});

_SheetAction _choice(
  String key,
  String label,
  IconData icon, {
  bool danger = false,
}) => (key: key, label: label, icon: icon, danger: danger);

Future<String?> _showActions(
  BuildContext context,
  String title,
  List<_SheetAction> actions,
) => showModalBottomSheet<String>(
  context: context,
  showDragHandle: true,
  useSafeArea: true,
  backgroundColor: Theme.of(context).colorScheme.surface,
  builder: (sheet) => SafeArea(
    top: false,
    child: SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: Text(title, style: Theme.of(sheet).textTheme.titleMedium),
          ),
          for (final action in actions)
            ListTile(
              leading: Icon(action.icon),
              textColor: action.danger
                  ? Theme.of(sheet).colorScheme.error
                  : null,
              iconColor: action.danger
                  ? Theme.of(sheet).colorScheme.error
                  : null,
              title: Text(action.label),
              onTap: () => Navigator.pop(sheet, action.key),
            ),
        ],
      ),
    ),
  ),
);

class _DevicesPage extends StatefulWidget {
  const _DevicesPage(this.api, this.session, this.updates);
  final ImApi api;
  final Session session;
  final Stream<RealtimeUpdate>? updates;

  @override
  State<_DevicesPage> createState() => _DevicesPageState();
}

class _DevicesPageState extends State<_DevicesPage> {
  late Future<JsonObject> _rows = widget.api.devices(widget.session);
  late final _fingerprint = widget.api.signedDevices
      ? widget.api.deviceFingerprint(widget.session.deviceId)
      : null;
  StreamSubscription<RealtimeUpdate>? _subscription;
  String? _operatingDevice;
  ({String device, String message, bool error})? _feedback;
  String? _pageError;
  Object? _pageLoad;
  bool _refreshing = false;

  @override
  void initState() {
    super.initState();
    _subscription = widget.updates?.listen((update) {
      if (update.event == 'device.updated' || update.event == 'snapshot') {
        unawaited(_reload());
      }
    });
  }

  @override
  void dispose() {
    unawaited(_subscription?.cancel());
    super.dispose();
  }

  Future<void> _reload() async {
    if (!mounted) return;
    final next = widget.api.devices(widget.session);
    setState(() {
      _rows = next;
      _refreshing = true;
      _pageLoad = null;
      _pageError = null;
    });
    try {
      await next;
    } on ImApiError {
      // The list renders its own error state.
    } finally {
      if (mounted && identical(_rows, next)) {
        setState(() => _refreshing = false);
      }
    }
  }

  Future<void> _loadMore(JsonObject current, String token) async {
    if (_refreshing || _pageLoad != null) return;
    final request = Object();
    setState(() {
      _pageLoad = request;
      _pageError = null;
    });
    try {
      final next = await widget.api.devices(widget.session, page: token);
      if (!mounted || _pageLoad != request) return;
      final entries = {
        for (final row in [...resultItems(current), ...resultItems(next)])
          row['device_id']: row,
      };
      setState(() {
        _rows = Future.value({...next, 'items': entries.values.toList()});
      });
    } on ImApiError catch (error) {
      if (mounted && _pageLoad == request) _pageError = error.message;
    } finally {
      if (mounted && _pageLoad == request) setState(() => _pageLoad = null);
    }
  }

  String? _lastSeen(JsonObject row) {
    final raw = row['last_seen_at'];
    if (raw is! String) return null;
    final date = DateTime.tryParse(raw)?.toLocal();
    if (date == null) return null;
    final locale = MaterialLocalizations.of(context);
    final time = locale.formatTimeOfDay(
      TimeOfDay.fromDateTime(date),
      alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
    );
    return '${locale.formatShortDate(date)} $time';
  }

  Future<void> _manage(JsonObject row, bool approve) async {
    if (_operatingDevice != null || _refreshing) return;
    final id = stringField(row, 'device_id');
    final name = _usernameLabel(row['device_name'], fallback: id);
    setState(() {
      _operatingDevice = id;
      _feedback = null;
    });
    try {
      if (approve) {
        final fingerprint = row['fingerprint'];
        final verification = await showDialog<(String, String)>(
          context: context,
          builder: (_) => _ApprovalDialog(
            signed: widget.api.signedDevices,
            deviceName: name,
            fingerprint: fingerprint is String && fingerprint.isNotEmpty
                ? fingerprint
                : null,
          ),
        );
        if (verification == null || !mounted) return;
        await widget.api.approveFixtureDevice(
          widget.session,
          id,
          verification.$1,
          fingerprint: verification.$2,
        );
      } else {
        if (!await _confirmOperation(
              context,
              '撤销此设备',
              action: '撤销设备',
              detail: '「$name」会退出登录，并失去访问此账号的权限。',
              destructive: true,
            ) ||
            !mounted)
          return;
        await widget.api.revoke(widget.session, id);
      }
      await _reload();
      if (mounted) {
        setState(() {
          _feedback = (
            device: id,
            message: approve ? '已批准「$name」。' : '已撤销「$name」。',
            error: false,
          );
        });
      }
    } on ImApiError catch (error) {
      if (mounted) {
        setState(() {
          _feedback = (device: id, message: error.message, error: true);
        });
      }
    } finally {
      if (mounted) setState(() => _operatingDevice = null);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: Theme.of(context).colorScheme.surface,
    appBar: AppBar(title: const Text('登录设备')),
    body: RefreshIndicator(
      onRefresh: _reload,
      child: ListView(
        padding: const EdgeInsets.all(16),
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          if (_fingerprint case final local?)
            FutureBuilder<String>(
              future: local,
              builder: (context, snapshot) => ListTile(
                title: const Text('本机设备指纹'),
                subtitle: SelectableText(
                  snapshot.data ?? (snapshot.hasError ? '无法读取设备密钥' : '正在读取…'),
                ),
              ),
            ),
          if (_feedback case final feedback? when !feedback.error)
            _Status(feedback.message),
          _Rows(
            rows: _rows,
            empty: '暂无设备记录',
            onRetry: _reload,
            footer: (page) {
              final token = page['next_page_token'];
              if (token is! String || token.isEmpty) {
                return const SizedBox.shrink();
              }
              return Column(
                children: [
                  if (_pageError case final error?) _Status(error, error: true),
                  TextButton(
                    onPressed: _refreshing || _pageLoad != null
                        ? null
                        : () => _loadMore(page, token),
                    child: Text(_pageLoad == null ? '加载更多' : '正在加载…'),
                  ),
                ],
              );
            },
            builder: (row) {
              final id = stringField(row, 'device_id');
              final here = id == widget.session.deviceId;
              final status = row['status'];
              final approve =
                  status == 'PENDING_VERIFICATION' &&
                  (widget.api.signedDevices || widget.api.allowFixture);
              final canManage =
                  !here &&
                  (status == 'ACTIVE' || status == 'PENDING_VERIFICATION');
              final lastSeen = _lastSeen(row);
              return Column(
                key: ValueKey(id),
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(Icons.devices_outlined),
                    title: Text(
                      _usernameLabel(row['device_name'], fallback: id),
                    ),
                    subtitle: Text(
                      [
                        [if (here) '当前设备', _deviceLabel(status)].join(' · '),
                        if (lastSeen != null) '最近活动 $lastSeen',
                      ].join('\n'),
                    ),
                  ),
                  if (_operatingDevice == id)
                    const LinearProgressIndicator(semanticsLabel: '正在处理设备'),
                  if (_feedback case final feedback?
                      when feedback.error && feedback.device == id)
                    _Status(feedback.message, error: true),
                  if (canManage)
                    Align(
                      alignment: AlignmentDirectional.centerEnd,
                      child: TextButton(
                        onPressed: _operatingDevice != null || _refreshing
                            ? null
                            : () => _manage(row, approve),
                        style: approve
                            ? null
                            : TextButton.styleFrom(
                                foregroundColor: Theme.of(context)
                                    .colorScheme
                                    .error,
                              ),
                        child: Text(
                          approve
                              ? (widget.api.signedDevices ? '批准设备' : '联调批准')
                              : '撤销',
                        ),
                      ),
                    ),
                ],
              );
            },
          ),
        ],
      ),
    ),
  );
}

class _FriendRequestsPage extends StatefulWidget {
  const _FriendRequestsPage(this.api, this.session, this.updates);
  final ImApi api;
  final Session session;
  final Stream<RealtimeUpdate>? updates;

  @override
  State<_FriendRequestsPage> createState() => _FriendRequestsPageState();
}

class _FriendRequestsPageState extends State<_FriendRequestsPage> {
  final _lists = [_FriendRequestList(false), _FriendRequestList(true)];
  final _pending = <String>{};
  final _resolved = <String>{};
  final _actionErrors = <String, String>{};
  StreamSubscription<RealtimeUpdate>? _subscription;

  @override
  void initState() {
    super.initState();
    _subscription = widget.updates?.listen(_onUpdate);
    unawaited(_reload());
  }

  @override
  void dispose() {
    unawaited(_subscription?.cancel());
    super.dispose();
  }

  Future<void> _reload() async {
    await Future.wait(_lists.map(_load));
  }

  void _onUpdate(RealtimeUpdate update) {
    if (update.event == 'snapshot') {
      unawaited(_reload());
    } else if (update.event == 'friend_request.updated') {
      if (update.data['request'] case {
        'request_id': final String id,
        'state': 'ACCEPTED' || 'REJECTED' || 'CANCELED' || 'EXPIRED',
      }) {
        setState(() => _remove(id));
      } else {
        unawaited(_reload());
      }
    }
  }

  void _remove(String id) {
    _resolved.add(id);
    _actionErrors.remove(id);
    for (final list in _lists) {
      list.rows.removeWhere((row) => row['request_id'] == id);
    }
  }

  Future<void> _load(_FriendRequestList list, {bool more = false}) async {
    final token = more ? list.nextPage : null;
    if (!mounted || (more && (list.loading || token == null))) return;
    final generation = ++list.generation;
    setState(() {
      list.loading = true;
      list.appending = more;
      list.error = null;
    });
    try {
      final page = await widget.api.requests(
        widget.session,
        outgoing: list.outgoing,
        page: token,
      );
      if (!mounted || generation != list.generation) return;
      final entries = {
        for (final row in [if (more) ...list.rows, ...resultItems(page)])
          if (!_resolved.contains(row['request_id'])) row['request_id']: row,
      };
      final nextPage = page['next_page_token'];
      setState(() {
        list.rows = entries.values.toList();
        list.nextPage = nextPage is String && nextPage.isNotEmpty
            ? nextPage
            : null;
      });
    } on ImApiError catch (error) {
      if (mounted && generation == list.generation) {
        setState(() => list.error = error.message);
      }
    } finally {
      if (mounted && generation == list.generation) {
        setState(() => list.loading = false);
      }
    }
  }

  Future<void> _act(String id, Future<void> Function() operation) async {
    if (_pending.contains(id) || _resolved.contains(id)) return;
    setState(() {
      _pending.add(id);
      _actionErrors.remove(id);
    });
    try {
      await operation();
      if (mounted) setState(() => _remove(id));
    } on ImApiError catch (error) {
      if (mounted && !_resolved.contains(id)) {
        setState(() => _actionErrors[id] = error.message);
      }
    } finally {
      if (mounted) setState(() => _pending.remove(id));
    }
  }

  Widget _requestRow(JsonObject row, {required bool outgoing}) {
    final id = stringField(row, 'request_id');
    final username = _usernameLabel(
      row[outgoing ? 'target_username' : 'sender_username'],
    );
    final busy = _pending.contains(id);
    final theme = Theme.of(context);
    return Column(
      key: ValueKey(id),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        ListTile(
          contentPadding: const EdgeInsets.symmetric(horizontal: 4),
          leading: _ChatAvatar(username),
          title: Text(username),
          subtitle: outgoing ? const Text('等待回应') : null,
        ),
        if (busy)
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
            child: Semantics(
              liveRegion: true,
              child: Text(
                '正在处理…',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
        if (_actionErrors[id] case final error?) _Status(error, error: true),
        Align(
          alignment: AlignmentDirectional.centerEnd,
          child: Wrap(
            spacing: 4,
            children: [
              if (outgoing)
                TextButton(
                  onPressed: busy
                      ? null
                      : () => _act(
                          id,
                          () => widget.api.cancelRequest(widget.session, id),
                        ),
                  child: const Text('取消申请'),
                )
              else ...[
                TextButton(
                  onPressed: busy
                      ? null
                      : () => _act(
                          id,
                          () => widget.api.decideRequest(
                            widget.session,
                            id,
                            false,
                          ),
                        ),
                  child: const Text('拒绝'),
                ),
                FilledButton.tonal(
                  style: FilledButton.styleFrom(
                    backgroundColor: theme.colorScheme.primaryContainer,
                    foregroundColor: theme.colorScheme.onPrimaryContainer,
                  ),
                  onPressed: busy
                      ? null
                      : () => _act(
                          id,
                          () => widget.api.decideRequest(
                            widget.session,
                            id,
                            true,
                          ),
                        ),
                  child: const Text('接受'),
                ),
              ],
            ],
          ),
        ),
        const Divider(height: 1),
      ],
    );
  }

  Widget _footer(_FriendRequestList list) {
    if (list.error case final error?) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _Status(error, error: true),
          TextButton(
            onPressed: () => _load(list, more: list.appending),
            child: const Text('重试'),
          ),
        ],
      );
    }
    if (list.loading && list.rows.isEmpty) {
      return const LinearProgressIndicator(semanticsLabel: '正在加载好友申请');
    }
    if (list.nextPage != null) {
      return TextButton(
        onPressed: list.loading ? null : () => _load(list, more: true),
        child: Text(list.loading ? '正在加载…' : '加载更多'),
      );
    }
    if (list.rows.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 24),
        child: Text(
          list.outgoing ? '暂无发出的待处理申请' : '暂无收到的待处理申请',
          textAlign: TextAlign.center,
          style: TextStyle(
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
        ),
      );
    }
    return const SizedBox.shrink();
  }

  @override
  Widget build(BuildContext context) => DefaultTabController(
    length: 2,
    child: Scaffold(
      backgroundColor: Theme.of(context).colorScheme.surface,
      appBar: AppBar(
        title: const Text('好友申请'),
        bottom: const TabBar(
          tabs: [
            Tab(text: '收到的申请'),
            Tab(text: '发出的申请'),
          ],
        ),
      ),
      body: TabBarView(
        children: [
          for (final list in _lists)
            RefreshIndicator(
              onRefresh: () => _load(list),
              child: ListView.builder(
                key: PageStorageKey('requests-${list.outgoing}'),
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.all(12),
                itemCount: list.rows.length + 1,
                findChildIndexCallback: (key) {
                  if (key is! ValueKey<String>) return null;
                  final index = list.rows.indexWhere(
                    (row) => row['request_id'] == key.value,
                  );
                  return index < 0 ? null : index;
                },
                itemBuilder: (_, index) => index == list.rows.length
                    ? _footer(list)
                    : _requestRow(list.rows[index], outgoing: list.outgoing),
              ),
            ),
        ],
      ),
    ),
  );
}

class _FriendRequestList {
  _FriendRequestList(this.outgoing);

  final bool outgoing;
  List<JsonObject> rows = [];
  String? nextPage;
  String? error;
  bool loading = true;
  bool appending = false;
  int generation = 0;
}
