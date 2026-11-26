part of 'main.dart';

class _CreateGroupDialog extends StatefulWidget {
  const _CreateGroupDialog();

  @override
  State<_CreateGroupDialog> createState() => _CreateGroupDialogState();
}

class _CreateGroupDialogState extends State<_CreateGroupDialog> {
  String _name = '';
  String _description = '';

  @override
  Widget build(BuildContext context) => AlertDialog(
    scrollable: true,
    title: const Text('新建群聊'),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        TextField(
          autofocus: true,
          maxLength: 80,
          decoration: const InputDecoration(labelText: '群名称'),
          onChanged: (value) => setState(() => _name = value.trim()),
        ),
        TextField(
          maxLength: 500,
          maxLines: 3,
          decoration: const InputDecoration(labelText: '群简介（选填）'),
          onChanged: (value) => _description = value.trim(),
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed: _name.isEmpty
            ? null
            : () => Navigator.pop(context, (_name, _description)),
        child: const Text('创建'),
      ),
    ],
  );
}

class _GroupDetails extends StatefulWidget {
  const _GroupDetails({
    required this.api,
    required this.session,
    required this.id,
    required this.updates,
  });
  final ImApi api;
  final Session session;
  final String id;
  final Stream<RealtimeUpdate>? updates;

  @override
  State<_GroupDetails> createState() => _GroupDetailsState();
}

class _GroupDetailsState extends State<_GroupDetails> {
  late Future<List<JsonObject>> _group = _load();
  StreamSubscription<RealtimeUpdate>? _updates;
  bool _busy = false;
  bool _refreshPending = false;

  Future<List<JsonObject>> _load() => Future.wait([
    widget.api.groupDetail(widget.session, widget.id),
    widget.api.groupMembers(widget.session, widget.id),
  ]);

  Future<void> _reload() async {
    final next = _load();
    setState(() {
      _group = next;
    });
    try {
      await next;
    } on ImApiError {
      // The page presents API errors directly.
    }
  }

  @override
  void initState() {
    super.initState();
    _updates = widget.updates?.listen((update) {
      if (update.event != 'snapshot' &&
          (update.event != 'group.updated' ||
              update.data['group_id'] != widget.id))
        return;
      if (_busy) {
        _refreshPending = true;
      } else {
        unawaited(_reload());
      }
    });
  }

  @override
  void dispose() {
    unawaited(_updates?.cancel());
    super.dispose();
  }

  Future<void> _run(
    Future<void> Function() action, {
    bool leaving = false,
    String? notice,
  }) async {
    if (_busy) return;
    setState(() => _busy = true);
    var refreshed = false;
    try {
      await action();
      if (!mounted) return;
      if (leaving) {
        Navigator.of(context).pop();
        return;
      }
      await _reload();
      refreshed = true;
      if (mounted && notice != null) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(notice)));
      }
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    } finally {
      if (mounted) {
        setState(() => _busy = false);
        if (_refreshPending && !leaving && !refreshed) unawaited(_reload());
        _refreshPending = false;
      }
    }
  }

  Future<void> _invite(List<JsonObject> members) async {
    final user = await showDialog<String>(
      context: context,
      builder: (context) => _GroupContactPicker(
        api: widget.api,
        session: widget.session,
        excluded: members
            .map((member) => member['user_id'])
            .whereType<String>()
            .toSet(),
      ),
    );
    if (!mounted || user == null) return;
    await _run(() async {
      await widget.api.inviteGroupMember(widget.session, widget.id, user);
    }, notice: '已发送邀请');
  }

  Future<void> _memberAction(
    String user,
    String operation, {
    bool leaving = false,
  }) async {
    if (!await _confirmOperation(context, operation) || !mounted) return;
    await _run(() async {
      switch (operation) {
        case '移除成员':
        case '退出群聊':
          await widget.api.removeGroupMember(widget.session, widget.id, user);
        case '任命管理员':
        case '取消管理员':
          await widget.api.setGroupMemberRole(
            widget.session,
            widget.id,
            user,
            operation == '任命管理员' ? 'ADMIN' : 'MEMBER',
          );
        case '转让群主':
          await widget.api.transferGroup(widget.session, widget.id, user);
      }
    }, leaving: leaving);
  }

  String _role(Object? value) => switch (value) {
    'OWNER' => '群主',
    'ADMIN' => '管理员',
    _ => '成员',
  };

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('群资料'),
      actions: [
        IconButton(
          tooltip: '举报群聊',
          onPressed: () => _openReport(
            context,
            widget.api,
            widget.session,
            'GROUP',
            widget.id,
          ),
          icon: const Icon(Icons.flag_outlined),
        ),
        IconButton(
          tooltip: '刷新群资料',
          onPressed: _busy ? null : _reload,
          icon: const Icon(Icons.refresh),
        ),
      ],
    ),
    body: FutureBuilder<List<JsonObject>>(
      future: _group,
      builder: (_, snapshot) {
        if (snapshot.hasError)
          return Padding(
            padding: const EdgeInsets.all(20),
            child: _Status(
              snapshot.error is ImApiError
                  ? (snapshot.error! as ImApiError).message
                  : '无法加载群资料。',
              error: true,
            ),
          );
        final result = snapshot.data;
        if (result == null) return const LinearProgressIndicator();
        final group = result[0];
        final members = resultItems(result[1]);
        final role = group['role'];
        final owner = role == 'OWNER';
        final manager = owner || role == 'ADMIN';
        final self = group['self_user_id'];
        return ListView(
          padding: const EdgeInsets.all(20),
          children: [
            Text(
              '${group['name'] ?? widget.id}',
              style: Theme.of(context).textTheme.headlineSmall,
            ),
            if (group['description'] case final String description
                when description.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(description),
              ),
            const SizedBox(height: 12),
            _Status(
              group['crypto_state'] == 'READY'
                  ? '当前版本提供群成员管理，群消息收发尚未开放。'
                  : '正在等待群密钥。当前可管理群成员。',
            ),
            const SizedBox(height: 16),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: Text('群成员 · ${members.length}'),
              trailing: manager
                  ? TextButton.icon(
                      onPressed: _busy ? null : () => _invite(members),
                      icon: const Icon(Icons.person_add_outlined),
                      label: const Text('邀请好友'),
                    )
                  : null,
            ),
            for (final member in members)
              _memberTile(member, owner: owner, manager: manager, self: self),
            if (!owner && self is String)
              OutlinedButton(
                onPressed: _busy
                    ? null
                    : () => _memberAction(self, '退出群聊', leaving: true),
                child: const Text('退出群聊'),
              ),
          ],
        );
      },
    ),
  );

  Widget _memberTile(
    JsonObject member, {
    required bool owner,
    required bool manager,
    Object? self,
  }) {
    final user = stringField(member, 'user_id');
    final role = member['role'];
    final operations = [
      if (manager && role != 'OWNER' && (owner || role == 'MEMBER')) '移除成员',
      if (owner && role != 'OWNER' && user != self) ...[
        role == 'ADMIN' ? '取消管理员' : '任命管理员',
        '转让群主',
      ],
    ];
    return ListTile(
      contentPadding: EdgeInsets.zero,
      title: Text(
        _usernameLabel(
          member['username'],
          fallback: user == self ? '我' : '用户名暂不可用',
        ),
      ),
      subtitle: Text('${_role(role)}${user == self ? ' · 我' : ''}'),
      trailing: operations.isEmpty
          ? null
          : PopupMenuButton<String>(
              tooltip: '群成员操作',
              enabled: !_busy,
              onSelected: (operation) => _memberAction(user, operation),
              itemBuilder: (_) => [
                for (final operation in operations)
                  PopupMenuItem(value: operation, child: Text(operation)),
              ],
            ),
    );
  }
}

class _GroupContactPicker extends StatefulWidget {
  const _GroupContactPicker({
    required this.api,
    required this.session,
    required this.excluded,
  });
  final ImApi api;
  final Session session;
  final Set<String> excluded;

  @override
  State<_GroupContactPicker> createState() => _GroupContactPickerState();
}

class _GroupContactPickerState extends State<_GroupContactPicker> {
  late Future<JsonObject> _page = widget.api.contacts(widget.session);

  @override
  Widget build(BuildContext context) => AlertDialog(
    scrollable: true,
    title: const Text('邀请好友'),
    content: SizedBox(
      width: 300,
      child: _Rows(
        rows: _page,
        empty: '暂无联系人。',
        builder: (row) {
          final id = stringField(row, 'user_id');
          return ListTile(
            title: Text(_usernameLabel(row['username'])),
            enabled: !widget.excluded.contains(id),
            onTap: widget.excluded.contains(id)
                ? null
                : () => Navigator.pop(context, id),
          );
        },
        footer: (page) {
          final token = page['next_page_token'];
          return token is String && token.isNotEmpty
              ? TextButton(
                  onPressed: () => setState(() {
                    _page = widget.api.contacts(
                      widget.session,
                      page: token,
                    );
                  }),
                  child: const Text('下一页'),
                )
              : const SizedBox.shrink();
        },
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
    ],
  );
}

class _GroupInvites extends StatefulWidget {
  const _GroupInvites({
    required this.api,
    required this.session,
    required this.updates,
  });
  final ImApi api;
  final Session session;
  final Stream<RealtimeUpdate>? updates;

  @override
  State<_GroupInvites> createState() => _GroupInvitesState();
}

class _GroupInvitesState extends State<_GroupInvites> {
  late Future<JsonObject> _page = widget.api.groupInvites(widget.session);
  StreamSubscription<RealtimeUpdate>? _updates;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _updates = widget.updates?.listen((event) {
      if (event.event == 'snapshot' || event.event == 'group_invite.updated')
        _load();
    });
  }

  @override
  void dispose() {
    unawaited(_updates?.cancel());
    super.dispose();
  }

  void _load([String? token]) => setState(() {
    _page = widget.api.groupInvites(widget.session, page: token);
  });

  Future<void> _decide(String id, bool accept) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await widget.api.decideGroupInvite(widget.session, id, accept);
      if (mounted) _load();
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
    appBar: AppBar(
      title: const Text('群邀请'),
      actions: [
        IconButton(
          tooltip: '刷新群邀请',
          onPressed: _load,
          icon: const Icon(Icons.refresh),
        ),
      ],
    ),
    body: ListView(
      padding: const EdgeInsets.all(20),
      children: [
        _Rows(
          rows: _page,
          empty: '暂无群邀请。',
          builder: (invite) {
            final id = stringField(invite, 'invite_id');
            final state = invite['state'];
            return ListTile(
              contentPadding: EdgeInsets.zero,
              title: Text('${invite['group_name'] ?? invite['group_id']}'),
              subtitle: Text(switch (state) {
                'PENDING' => '等待回复',
                'ACCEPTED' => '已接受。群密钥就绪后可进入会话。',
                'REJECTED' => '已拒绝',
                'CANCELED' => '已取消',
                'EXPIRED' => '已过期',
                _ => '状态未知',
              }),
              trailing: state != 'PENDING'
                  ? null
                  : Wrap(
                      spacing: 4,
                      children: [
                        TextButton(
                          onPressed: _busy ? null : () => _decide(id, false),
                          child: const Text('拒绝'),
                        ),
                        TextButton(
                          onPressed: _busy ? null : () => _decide(id, true),
                          child: const Text('接受'),
                        ),
                      ],
                    ),
            );
          },
          footer: (page) {
            final token = page['next_page_token'];
            return token is String && token.isNotEmpty
                ? TextButton(
                    onPressed: () => _load(token),
                    child: const Text('下一页'),
                  )
                : const SizedBox.shrink();
          },
        ),
      ],
    ),
  );
}
