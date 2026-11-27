part of 'main.dart';

class _CreateGroupPage extends StatefulWidget {
  const _CreateGroupPage({required this.create, this.channel = false});
  final Future<JsonObject> Function(String name, String description) create;
  final bool channel;

  @override
  State<_CreateGroupPage> createState() => _CreateGroupPageState();
}

class _CreateGroupPageState extends State<_CreateGroupPage> {
  String _name = '';
  String _description = '';
  bool _busy = false;
  String? _error;

  Future<void> _submit() async {
    if (_busy || _name.isEmpty) return;
    FocusScope.of(context).unfocus();
    final name = _name;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final group = await widget.create(name, _description);
      if (!mounted) return;
      Navigator.pop(context, (group, name));
    } on ImApiError catch (error) {
      if (mounted)
        setState(() {
          _busy = false;
          _error = error.message;
        });
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: Text(widget.channel ? '新建频道' : '新建群聊')),
    body: ListView(
      padding: const EdgeInsets.all(20),
      children: [
        TextField(
          autofocus: true,
          enabled: !_busy,
          maxLength: 80,
          decoration: InputDecoration(
            labelText: widget.channel ? '频道名称' : '群名称',
          ),
          onChanged: (value) => setState(() => _name = value.trim()),
        ),
        TextField(
          enabled: !_busy,
          maxLength: 500,
          maxLines: 3,
          decoration: const InputDecoration(labelText: '简介（选填）'),
          onChanged: (value) => _description = value.trim(),
        ),
        const SizedBox(height: 12),
        if (_error case final error?) _Status(error, error: true),
        FilledButton(
          onPressed: _busy || _name.isEmpty ? null : _submit,
          child: Text(_busy ? '正在创建…' : '创建'),
        ),
      ],
    ),
  );
}

class _GroupDetails extends StatefulWidget {
  const _GroupDetails({
    required this.api,
    required this.session,
    required this.id,
    required this.updates,
    this.channel = false,
    this.openConversation,
    this.showOpen = true,
  });
  final ImApi api;
  final Session session;
  final String id;
  final bool channel;
  final Stream<RealtimeUpdate>? updates;
  final ValueChanged<JsonObject>? openConversation;
  final bool showOpen;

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

  Future<void> _topics(JsonObject group) async {
    final result = await showDialog<JsonObject>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('群话题'),
        scrollable: true,
        content: _Rows(
          rows: widget.api.roomTopics(widget.session, widget.id),
          empty: '暂无话题',
          builder: (topic) => ListTile(
            title: Text(stringField(topic, 'name')),
            onTap: () => Navigator.pop(context, topic),
          ),
        ),
      ),
    );
    if (result != null && mounted)
      widget.openConversation?.call({
        ...group,
        'topic_id': result['topic_id'],
        'topic_title': '${group['name']} · ${result['name']}',
      });
  }

  Future<void> _requests() async {
    if (_busy) return;
    final choice = await showDialog<(String, String)>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('加入审批'),
        scrollable: true,
        content: _Rows(
          rows: widget.api.roomRequests(widget.session, widget.id),
          empty: '暂无待审核申请',
          builder: (row) => Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(_usernameLabel(row['username'])),
              Wrap(
                children: [
                  TextButton(
                    onPressed: () => Navigator.pop(context, (
                      stringField(row, 'user_id'),
                      'ACCEPT',
                    )),
                    child: const Text('批准'),
                  ),
                  TextButton(
                    onPressed: () => Navigator.pop(context, (
                      stringField(row, 'user_id'),
                      'REJECT',
                    )),
                    child: const Text('拒绝'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    if (choice != null && mounted)
      await _run(
        () => widget.api.decideRoomRequest(
          widget.session,
          widget.id,
          choice.$1,
          choice.$2,
        ),
      );
  }

  Future<void> _bindDiscussion() async {
    final choice = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('选择讨论群'),
        scrollable: true,
        content: Column(
          children: [
            ListTile(
              title: const Text('取消绑定'),
              onTap: () => Navigator.pop(context, ''),
            ),
            _Rows(
              rows: widget.api.conversations(widget.session),
              empty: '暂无可绑定的云群聊',
              transform: (rows) => rows.where(
                (row) =>
                    row['type'] == 'GROUP' &&
                    row['encryption_mode'] == 'CLOUD' &&
                    row['role'] == 'OWNER',
              ),
              builder: (row) => ListTile(
                title: Text(_conversationTitle(row)),
                onTap: () =>
                    Navigator.pop(context, stringField(row, 'group_id')),
              ),
            ),
          ],
        ),
      ),
    );
    if (choice != null && mounted)
      await _run(
        () => widget.api.configureRoom(widget.session, widget.id, {
          'discussion_group_id': choice,
        }),
      );
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: Text(widget.channel ? '频道资料' : '群资料'),
      actions: [
        IconButton(
          tooltip: widget.channel ? '举报频道' : '举报群聊',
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
          tooltip: widget.channel ? '刷新频道资料' : '刷新群资料',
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
        final channel = group['type'] == 'CHANNEL';
        final cloud = group['encryption_mode'] == 'CLOUD';
        return ListView(
          padding: const EdgeInsets.all(20),
          children: [
            if (group['avatar_png'] case final String avatar)
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: ClipOval(
                  child: Image.memory(
                    base64Decode(avatar),
                    width: 52,
                    height: 52,
                    fit: BoxFit.cover,
                    errorBuilder: (_, _, _) => const Icon(Icons.group_outlined),
                  ),
                ),
              ),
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
            if (cloud)
              Text(
                '${channel ? '频道' : '云群聊'} · ${group['member_count'] ?? members.length} ${channel ? '位订阅者' : '位成员'}',
              ),
            if (!cloud)
              _Status(
                group['crypto_state'] == 'READY'
                    ? '当前版本提供群成员管理，群消息收发尚未开放。'
                    : '正在等待群密钥。当前可管理群成员。',
              ),
            if (cloud && widget.showOpen && widget.openConversation != null)
              FilledButton(
                onPressed: () => widget.openConversation!(group),
                child: Text(channel ? '打开频道' : '打开聊天'),
              ),
            if (cloud && manager) ...[
              ListTile(
                title: const Text('加入审批'),
                onTap: _busy ? null : _requests,
              ),
              if (!channel)
                ListTile(
                  title: const Text('新建话题'),
                  onTap: _busy
                      ? null
                      : () async {
                          final value = await _roomText(context, '话题名称');
                          if (value != null &&
                              value.trim().isNotEmpty &&
                              mounted)
                            await _run(
                              () => widget.api.createRoomTopic(
                                widget.session,
                                widget.id,
                                value.trim(),
                              ),
                            );
                        },
                ),
              ListTile(
                title: const Text('复制邀请链接'),
                onTap: _busy
                    ? null
                    : () => _run(() async {
                        final link = await widget.api.createRoomLink(
                          widget.session,
                          widget.id,
                        );
                        await Clipboard.setData(
                          ClipboardData(
                            text:
                                'blackhole://invite/${stringField(link, 'token')}',
                          ),
                        );
                      }, notice: '已复制邀请链接，有效期 24 小时'),
              ),
              ListTile(
                title: const Text('撤销邀请链接'),
                onTap: _busy
                    ? null
                    : () async {
                        if (await _confirmOperation(context, '撤销所有邀请链接') &&
                            mounted) {
                          await _run(
                            () => widget.api.revokeRoomLinks(
                              widget.session,
                              widget.id,
                            ),
                            notice: '已撤销邀请链接',
                          );
                        }
                      },
              ),
            ],
            if (cloud && owner) ...[
              ListTile(
                title: const Text('更换头像'),
                onTap: _busy
                    ? null
                    : () async {
                        final pic = await FilePicker.pickFile(
                          type: FileType.custom,
                          allowedExtensions: ['png'],
                        );
                        if (pic == null || !mounted) return;
                        final size = await pic.length();
                        if (!mounted) return;
                        if (size != null && size > 32768) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(content: Text('请选择 32 KB 以内的 PNG')),
                          );
                          return;
                        }
                        final bytes = await pic.readAsBytes();
                        if (mounted)
                          await _run(
                            () => widget.api.configureRoom(
                              widget.session,
                              widget.id,
                              {'avatar_png': base64Encode(bytes)},
                            ),
                          );
                      },
              ),
              SwitchListTile(
                title: const Text('加入需审批'),
                value: group['join_approval'] == true,
                onChanged: _busy
                    ? null
                    : (value) => _run(
                        () => widget.api.configureRoom(
                          widget.session,
                          widget.id,
                          {'join_approval': value},
                        ),
                      ),
              ),
              if (channel)
                ListTile(
                  title: const Text('绑定讨论群'),
                  onTap: _busy ? null : _bindDiscussion,
                ),
              ListTile(
                title: const Text('公开名称'),
                subtitle: Text(
                  group['public_name'] == null
                      ? '私有'
                      : '@${group['public_name']}',
                ),
                onTap: _busy
                    ? null
                    : () async {
                        final name = await _roomText(
                          context,
                          '公开名称（留空设为私有）',
                          initial: group['public_name'] as String? ?? '',
                        );
                        if (name != null && mounted)
                          await _run(
                            () => widget.api.configureRoom(
                              widget.session,
                              widget.id,
                              {'public_name': name.trim()},
                            ),
                          );
                      },
              ),
              if (!channel) ...[
                SwitchListTile(
                  title: const Text('新成员可查看历史'),
                  value: group['full_history'] == true,
                  onChanged: _busy
                      ? null
                      : (value) => _run(
                          () => widget.api.configureRoom(
                            widget.session,
                            widget.id,
                            {'full_history': value},
                          ),
                        ),
                ),
                SwitchListTile(
                  title: const Text('允许成员发言'),
                  value: group['members_can_send'] == true,
                  onChanged: _busy
                      ? null
                      : (value) => _run(
                          () => widget.api.configureRoom(
                            widget.session,
                            widget.id,
                            {'members_can_send': value},
                          ),
                        ),
                ),
                ListTile(
                  title: const Text('慢速模式'),
                  subtitle: Text('${group['slow_seconds'] ?? 0} 秒'),
                  onTap: _busy
                      ? null
                      : () async {
                          final value = await _roomText(
                            context,
                            '发言间隔秒数（0 为关闭）',
                            initial: '${group['slow_seconds'] ?? 0}',
                          );
                          final seconds = int.tryParse(value ?? '');
                          if (seconds != null && mounted)
                            await _run(
                              () => widget.api.configureRoom(
                                widget.session,
                                widget.id,
                                {'slow_seconds': seconds},
                              ),
                            );
                        },
                ),
              ],
            ],
            if (cloud && !channel && widget.openConversation != null)
              ListTile(
                title: const Text('群话题'),
                onTap: _busy ? null : () => _topics(group),
              ),
            const SizedBox(height: 16),
            if (!channel || manager)
              ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(
                  '${channel ? '订阅者' : '群成员'} · ${group['member_count'] ?? members.length}',
                ),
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
                child: Text(channel ? '取消订阅' : '退出群聊'),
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

Future<String?> _roomText(
  BuildContext context,
  String title, {
  String initial = '',
  String? hint,
}) async {
  var value = initial;
  return showDialog<String>(
    context: context,
    builder: (context) => AlertDialog(
      scrollable: true,
      title: Text(title),
      content: TextFormField(
        initialValue: initial,
        autofocus: true,
        maxLines: 3,
        maxLength: 4000,
        decoration: InputDecoration(hintText: hint),
        onChanged: (text) => value = text,
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: () => Navigator.pop(context, value),
          child: const Text('确认'),
        ),
      ],
    ),
  );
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
                    _page = widget.api.contacts(widget.session, page: token);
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
