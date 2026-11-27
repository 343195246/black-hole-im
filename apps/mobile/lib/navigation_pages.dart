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
  backgroundColor: Colors.white,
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
  StreamSubscription<RealtimeUpdate>? _subscription;
  bool _busy = false;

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
    setState(() => _rows = widget.api.devices(widget.session));
    try {
      await _rows;
    } on ImApiError {
      // The list renders its own error state.
    }
  }

  Future<void> _manage(JsonObject row, bool approve) async {
    if (_busy) return;
    setState(() => _busy = true);
    final id = stringField(row, 'device_id');
    try {
      if (approve) {
        final verification = await showDialog<String>(
          context: context,
          builder: (_) => const _ApprovalDialog(),
        );
        if (verification == null || !mounted) return;
        await widget.api.approveFixtureDevice(widget.session, id, verification);
      } else {
        if (!await _confirmOperation(
              context,
              '撤销此设备',
              action: '撤销',
              destructive: true,
            ) ||
            !mounted)
          return;
        await widget.api.revoke(widget.session, id);
      }
      await _reload();
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('登录设备')),
    body: RefreshIndicator(
      onRefresh: _reload,
      child: ListView(
        padding: const EdgeInsets.all(16),
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          _Rows(
            rows: _rows,
            empty: '暂无设备记录',
            builder: (row) {
              final id = stringField(row, 'device_id');
              final here = id == widget.session.deviceId;
              final status = row['status'];
              final approve =
                  status == 'PENDING_VERIFICATION' && widget.api.allowFixture;
              return ListTile(
                leading: const Icon(Icons.devices_outlined),
                title: Text(_usernameLabel(row['device_name'], fallback: id)),
                subtitle: Text(
                  here
                      ? '当前设备 · ${_deviceLabel(status)}'
                      : _deviceLabel(status),
                ),
                trailing: here || status == 'REVOKED'
                    ? null
                    : TextButton(
                        onPressed: _busy ? null : () => _manage(row, approve),
                        child: Text(approve ? '联调批准' : '撤销'),
                      ),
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
  late Future<JsonObject> _incoming = widget.api.requests(widget.session);
  late Future<JsonObject> _outgoing = widget.api.requests(
    widget.session,
    outgoing: true,
  );
  StreamSubscription<RealtimeUpdate>? _subscription;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _subscription = widget.updates?.listen((update) {
      if (update.event == 'friend_request.updated' ||
          update.event == 'snapshot') {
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
    setState(() {
      _incoming = widget.api.requests(widget.session);
      _outgoing = widget.api.requests(widget.session, outgoing: true);
    });
    try {
      await Future.wait([_incoming, _outgoing]);
    } on ImApiError {
      // The lists render their own error state.
    }
  }

  Future<void> _act(Future<void> Function() operation) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await operation();
      await _reload();
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => DefaultTabController(
    length: 2,
    child: Scaffold(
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
          for (final outgoing in [false, true])
            RefreshIndicator(
              onRefresh: _reload,
              child: ListView(
                key: PageStorageKey('requests-$outgoing'),
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.all(12),
                children: [
                  _Rows(
                    rows: outgoing ? _outgoing : _incoming,
                    empty: '暂无待处理申请',
                    footer: outgoing
                        ? (page) => page['next_page_token'] is String
                              ? TextButton(
                                  onPressed: () => setState(() {
                                    _outgoing = widget.api.requests(
                                      widget.session,
                                      page: stringField(
                                        page,
                                        'next_page_token',
                                      ),
                                      outgoing: true,
                                    );
                                  }),
                                  child: const Text('下一页'),
                                )
                              : const SizedBox.shrink()
                        : null,
                    builder: (row) {
                      final id = stringField(row, 'request_id');
                      return ListTile(
                        title: Text(
                          _usernameLabel(
                            row[outgoing
                                ? 'target_username'
                                : 'sender_username'],
                          ),
                        ),
                        trailing: outgoing
                            ? TextButton(
                                onPressed: _busy
                                    ? null
                                    : () => _act(
                                        () => widget.api.cancelRequest(
                                          widget.session,
                                          id,
                                        ),
                                      ),
                                child: const Text('取消申请'),
                              )
                            : Wrap(
                                children: [
                                  TextButton(
                                    onPressed: _busy
                                        ? null
                                        : () => _act(
                                            () => widget.api.decideRequest(
                                              widget.session,
                                              id,
                                              false,
                                            ),
                                          ),
                                    child: const Text('拒绝'),
                                  ),
                                  TextButton(
                                    onPressed: _busy
                                        ? null
                                        : () => _act(
                                            () => widget.api.decideRequest(
                                              widget.session,
                                              id,
                                              true,
                                            ),
                                          ),
                                    child: const Text('接受'),
                                  ),
                                ],
                              ),
                      );
                    },
                  ),
                ],
              ),
            ),
        ],
      ),
    ),
  );
}
