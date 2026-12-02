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
    required this.onBanned,
    this.detail,
    this.channel = false,
    this.openConversation,
    this.showOpen = true,
  });
  final ImApi api;
  final Session session;
  final String id;
  final bool channel;
  final Stream<RealtimeUpdate>? updates;
  final VoidCallback onBanned;
  final JsonObject? detail;
  final ValueChanged<JsonObject>? openConversation;
  final bool showOpen;

  @override
  State<_GroupDetails> createState() => _GroupDetailsState();
}

class _GroupDetailsState extends State<_GroupDetails> {
  late Future<List<JsonObject>> _group = _load(initial: true);
  StreamSubscription<RealtimeUpdate>? _updates;
  bool _busy = false;
  bool _refreshPending = false;
  bool _accessLost = false;
  int _accessEpoch = 0;

  Future<List<JsonObject>> _load({bool initial = false}) async {
    try {
      final result = await Future.wait([
        initial && widget.detail != null
            ? Future.value(widget.detail!)
            : widget.api.groupDetail(widget.session, widget.id),
        widget.api.groupMembers(widget.session, widget.id),
      ]);
      if (result.first['banned'] == true) {
        throw const ImApiError('ROOM_BANNED', status: 403);
      }
      return result;
    } on ImApiError catch (error) {
      if (error.code == 'ROOM_BANNED' &&
          mounted &&
          ModalRoute.of(context)?.isActive == true)
        widget.onBanned();
      rethrow;
    }
  }

  Future<void> _reload() async {
    final accessEpoch = _accessEpoch;
    final next = _load();
    setState(() {
      _group = next;
    });
    try {
      await next;
      if (mounted &&
          _accessLost &&
          _accessEpoch == accessEpoch &&
          identical(next, _group)) {
        setState(() => _accessLost = false);
      }
    } on ImApiError {
      // The page presents API errors directly.
    }
  }

  @override
  void initState() {
    super.initState();
    _updates = widget.updates?.listen((update) {
      if (update.event == 'group.updated' &&
          update.data['group_id'] == widget.id &&
          update.data['banned'] == true) {
        if (ModalRoute.of(context)?.isActive == true) widget.onBanned();
        return;
      }
      if (update.event != 'snapshot' &&
          (update.event != 'group.updated' ||
              update.data['group_id'] != widget.id))
        return;
      if (update.event == 'group.updated' && update.data['visible'] == false) {
        _accessEpoch++;
        setState(() => _accessLost = true);
        return;
      }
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
    if (_busy || _accessLost) return;
    setState(() => _busy = true);
    try {
      await action();
      if (!mounted) return;
      if (leaving) {
        Navigator.of(context).pop();
        return;
      }
      _refreshPending = false;
      if (!_accessLost) await _reload();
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
        if (_refreshPending && !leaving) unawaited(_reload());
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
    bool channel = false,
  }) async {
    final label = leaving && channel ? '取消订阅' : operation;
    final detail = switch (operation) {
      '移除成员' => '移除后，此成员将无法继续查看会话或发送消息。',
      '退出群聊' => channel ? '取消订阅后，你将失去频道访问权限。' : '退出后，你将失去群聊访问权限。',
      '转让群主' => '转让后，对方将成为群主，当前账号将成为普通成员。',
      _ => null,
    };
    final action = switch (operation) {
      '退出群聊' => channel ? '取消订阅' : '退出',
      '移除成员' => '移除',
      '转让群主' => '转让',
      _ => '确认',
    };
    if (!await _confirmOperation(
          context,
          label,
          action: action,
          detail: detail,
          destructive: leaving || operation == '转让群主' || operation == '移除成员',
        ) ||
        !mounted)
      return;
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

  String _role(Object? value, {bool channel = false}) => switch (value) {
    'OWNER' => '群主',
    'ADMIN' => '管理员',
    'MEMBER' => channel ? '订阅者' : '成员',
    _ => '身份未确认',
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
        if (_accessLost || snapshot.hasError) {
          final error = snapshot.error;
          final message = _accessLost
              ? (widget.channel ? '你已无法访问此频道。' : '你已无法访问此群聊。')
              : error is ImApiError
              ? error.message
              : '无法加载资料。';
          return ListView(
            padding: const EdgeInsets.all(16),
            children: [
              _Status(message, error: true),
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: TextButton(
                  onPressed: _busy ? null : _reload,
                  child: const Text('重试'),
                ),
              ),
            ],
          );
        }
        final result = snapshot.data;
        if (result == null) {
          return const Align(
            alignment: Alignment.topCenter,
            child: LinearProgressIndicator(semanticsLabel: '正在加载资料'),
          );
        }
        final group = result[0];
        final members = resultItems(result[1]);
        final count = group['member_count'] ?? members.length;
        final role = group['role'];
        final owner = role == 'OWNER';
        final manager = owner || role == 'ADMIN';
        final self = group['self_user_id'];
        final channel = group['type'] == 'CHANNEL';
        final cloud = group['encryption_mode'] == 'CLOUD';
        final mls = group['crypto_protocol'] == 'MLS_1';
        final enabled =
            !_busy && snapshot.connectionState == ConnectionState.done;
        return ListView(
          key: PageStorageKey('group-details-${widget.id}'),
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
          children: [
            _identity(group, count, channel: channel, cloud: cloud),
            if (group['description'] case final String description
                when description.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Text(description),
              ),
            if (!enabled)
              const Padding(
                padding: EdgeInsets.only(top: 12),
                child: LinearProgressIndicator(semanticsLabel: '正在更新资料'),
              ),
            if (!cloud && !mls)
              _Status(
                group['crypto_state'] == 'READY'
                    ? '当前版本提供群成员管理，群消息收发尚未开放。'
                    : '正在等待群密钥。当前可管理群成员。',
              ),
            if ((cloud || mls) &&
                widget.showOpen &&
                widget.openConversation != null)
              FilledButton(
                onPressed: enabled
                    ? () => widget.openConversation!(group)
                    : null,
                child: Text(channel ? '打开频道' : '打开聊天'),
              ),
            if ((cloud || mls) && manager) ...[
              _sectionTitle('邀请与审批'),
              ListTile(
                title: const Text('加入审批'),
                onTap: !enabled ? null : _requests,
              ),
              if (cloud && !channel)
                ListTile(
                  title: const Text('新建话题'),
                  onTap: !enabled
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
                onTap: !enabled
                    ? null
                    : () => _run(() async {
                        final link = await widget.api.createRoomLink(
                          widget.session,
                          widget.id,
                        );
                        await Clipboard.setData(
                          ClipboardData(
                            text: widget.api.roomInviteLink(
                              stringField(link, 'token'),
                            ),
                          ),
                        );
                      }, notice: '已复制邀请链接，有效期 24 小时'),
              ),
              ListTile(
                title: const Text('撤销邀请链接'),
                onTap: !enabled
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
            if (owner) ...[
              _sectionTitle(channel ? '频道设置' : '群设置'),
              SwitchListTile(
                title: const Text('允许下载媒体'),
                value: group['media_allow_download'] != false,
                onChanged: !enabled
                    ? null
                    : (value) => _run(
                        () => widget.api.configureRoom(
                          widget.session,
                          widget.id,
                          {'media_allow_download': value},
                        ),
                      ),
              ),
              for (final type in mediaShareTargets)
                SwitchListTile(
                  title: Text('允许分享至${mediaTargetLabel(type)}'),
                  value:
                      (group['media_share_targets'] as List? ??
                              mediaShareTargets)
                          .contains(type),
                  onChanged: !enabled
                      ? null
                      : (value) {
                          final targets = Set<String>.from(
                            group['media_share_targets'] as List? ??
                                mediaShareTargets,
                          );
                          if (value) {
                            targets.add(type);
                          } else {
                            targets.remove(type);
                          }
                          _run(
                            () => widget.api.configureRoom(
                              widget.session,
                              widget.id,
                              {
                                'media_share_targets': mediaShareTargets
                                    .where(targets.contains)
                                    .toList(),
                              },
                            ),
                          );
                        },
                ),
            ],
            if ((cloud || mls) && owner) ...[
              ListTile(
                title: const Text('更换头像'),
                onTap: !enabled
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
                onChanged: !enabled
                    ? null
                    : (value) => _run(
                        () => widget.api.configureRoom(
                          widget.session,
                          widget.id,
                          {'join_approval': value},
                        ),
                      ),
              ),
              if (cloud && channel)
                ListTile(
                  title: const Text('绑定讨论群'),
                  onTap: !enabled ? null : _bindDiscussion,
                ),
              ListTile(
                title: const Text('公开名称'),
                subtitle: Text(
                  group['public_name'] == null
                      ? '私有'
                      : '@${group['public_name']}',
                ),
                onTap: !enabled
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
                if (cloud)
                  SwitchListTile(
                    title: const Text('新成员可查看历史'),
                    value: group['full_history'] == true,
                    onChanged: !enabled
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
                  onChanged: !enabled
                      ? null
                      : (value) => _run(
                          () => widget.api.configureRoom(
                            widget.session,
                            widget.id,
                            {'members_can_send': value},
                          ),
                        ),
                ),
                if (cloud)
                  ListTile(
                    title: const Text('慢速模式'),
                    subtitle: Text('${group['slow_seconds'] ?? 0} 秒'),
                    onTap: !enabled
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
                onTap: !enabled ? null : () => _topics(group),
              ),
            if (!channel || manager) ...[
              _sectionTitle('${channel ? '订阅者' : '群成员'} · $count'),
              if (manager)
                Align(
                  alignment: AlignmentDirectional.centerStart,
                  child: TextButton.icon(
                    onPressed: enabled ? () => _invite(members) : null,
                    icon: const Icon(Icons.person_add_outlined, size: 20),
                    label: const Text('邀请好友'),
                  ),
                ),
              if (members.isEmpty) Text(channel ? '暂无订阅者' : '暂无群成员'),
              for (final member in members)
                _memberTile(
                  member,
                  owner: owner,
                  manager: manager,
                  channel: channel,
                  enabled: enabled,
                  self: self,
                ),
            ],
            if (!owner && self is String)
              OutlinedButton(
                onPressed: !enabled
                    ? null
                    : () => _memberAction(
                        self,
                        '退出群聊',
                        leaving: true,
                        channel: channel,
                      ),
                child: Text(channel ? '取消订阅' : '退出群聊'),
              ),
          ],
        );
      },
    ),
  );

  Widget _identity(
    JsonObject group,
    Object count, {
    required bool channel,
    required bool cloud,
  }) {
    final theme = Theme.of(context);
    final name = '${group['name'] ?? widget.id}';
    final metadata = theme.textTheme.bodyMedium?.copyWith(
      color: theme.colorScheme.onSurfaceVariant,
    );
    return Row(
      children: [
        _ChatAvatar(
          name,
          radius: 32,
          group: !channel,
          channel: channel,
          bytes: decodeProfileAvatar(group['avatar_png']),
        ),
        const SizedBox(width: 16),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Semantics(
                header: true,
                child: Text(name, style: theme.textTheme.titleLarge),
              ),
              const SizedBox(height: 4),
              Text(
                '${channel
                    ? '频道'
                    : cloud
                    ? '云群聊'
                    : '群聊'} · $count ${channel ? '位订阅者' : '位成员'}',
                style: metadata,
              ),
              Text(
                '你的身份：${_role(group['role'], channel: channel)}',
                style: metadata,
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _sectionTitle(String title) => Padding(
    padding: const EdgeInsets.only(top: 16, bottom: 4),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Divider(),
        const SizedBox(height: 8),
        Semantics(
          header: true,
          child: Text(title, style: Theme.of(context).textTheme.titleSmall),
        ),
      ],
    ),
  );

  Widget _memberTile(
    JsonObject member, {
    required bool owner,
    required bool manager,
    required bool channel,
    required bool enabled,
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
      key: ValueKey(user),
      contentPadding: EdgeInsets.zero,
      leading: _ChatAvatar(_usernameLabel(member['username'])),
      title: Text(
        _usernameLabel(
          member['username'],
          fallback: user == self ? '我' : '用户名暂不可用',
        ),
      ),
      subtitle: Text(
        '${_role(role, channel: channel)}${user == self ? ' · 我' : ''}',
      ),
      trailing: operations.isEmpty
          ? null
          : PopupMenuButton<String>(
              tooltip: '群成员操作',
              enabled: enabled,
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
  bool _loadingMore = false;
  String? _moreError;

  Future<void> _loadMore(JsonObject current, String token) async {
    if (_loadingMore) return;
    setState(() {
      _loadingMore = true;
      _moreError = null;
    });
    try {
      final page = await widget.api.contacts(widget.session, page: token);
      if (mounted) {
        setState(() {
          _page = Future.value(_mergeGroupPages(current, page, 'user_id'));
        });
      }
    } on ImApiError catch (error) {
      if (mounted) _moreError = error.message;
    } finally {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    scrollable: true,
    title: const Text('邀请好友'),
    content: SizedBox(
      width: 300,
      child: _Rows(
        rows: _page,
        empty: '暂无联系人。',
        onRetry: () => setState(() {
          _page = widget.api.contacts(widget.session);
        }),
        builder: (row) {
          final id = stringField(row, 'user_id');
          final excluded = widget.excluded.contains(id);
          return ListTile(
            key: ValueKey(id),
            title: Text(
              _usernameLabel(
                row['display_name'],
                fallback: _usernameLabel(row['username']),
              ),
            ),
            subtitle: excluded ? const Text('已是成员') : null,
            enabled: !excluded,
            onTap: excluded ? null : () => Navigator.pop(context, id),
          );
        },
        footer: (page) {
          final token = page['next_page_token'];
          return token is String && token.isNotEmpty
              ? Column(
                  children: [
                    if (_moreError case final error?)
                      _Status(error, error: true),
                    TextButton(
                      onPressed: _loadingMore
                          ? null
                          : () => _loadMore(page, token),
                      child: Text(_loadingMore ? '正在加载…' : '加载更多'),
                    ),
                  ],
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

JsonObject _mergeGroupPages(JsonObject current, JsonObject next, String key) {
  final items = {
    for (final row in [...resultItems(current), ...resultItems(next)])
      row[key]: row,
  };
  return {...next, 'items': items.values.toList()};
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
  Future<JsonObject>? _pagingSource;
  String? _moreError;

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

  void _load() => setState(() {
    _page = widget.api.groupInvites(widget.session);
    _moreError = null;
  });

  Future<void> _loadMore(JsonObject current, String token) async {
    final source = _page;
    if (identical(_pagingSource, source)) return;
    setState(() {
      _pagingSource = source;
      _moreError = null;
    });
    try {
      final next = await widget.api.groupInvites(widget.session, page: token);
      if (mounted && identical(_page, source)) {
        setState(() {
          _page = Future.value(_mergeGroupPages(current, next, 'invite_id'));
        });
      }
    } on ImApiError catch (error) {
      if (mounted && identical(_page, source)) _moreError = error.message;
    } finally {
      if (mounted && identical(_pagingSource, source)) {
        setState(() => _pagingSource = null);
      }
    }
  }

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
          onRetry: _load,
          builder: (invite) {
            final id = stringField(invite, 'invite_id');
            final state = invite['state'];
            final name = '${invite['group_name'] ?? invite['group_id']}';
            return Column(
              key: ValueKey(id),
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: _ChatAvatar(name, group: true),
                  title: Text(name),
                  subtitle: Text(switch (state) {
                    'PENDING' => '等待回复',
                    'ACCEPTED' => '已接受。群密钥就绪后可进入会话。',
                    'REJECTED' => '已拒绝',
                    'CANCELED' => '已取消',
                    'EXPIRED' => '已过期',
                    _ => '状态未知',
                  }),
                ),
                if (state == 'PENDING')
                  Align(
                    alignment: AlignmentDirectional.centerEnd,
                    child: Wrap(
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
                  ),
              ],
            );
          },
          footer: (page) {
            final token = page['next_page_token'];
            final loading = identical(_pagingSource, _page);
            return token is String && token.isNotEmpty
                ? Column(
                    children: [
                      if (_moreError case final error?)
                        _Status(error, error: true),
                      TextButton(
                        onPressed: _busy || loading
                            ? null
                            : () => _loadMore(page, token),
                        child: Text(loading ? '正在加载…' : '加载更多'),
                      ),
                    ],
                  )
                : const SizedBox.shrink();
          },
        ),
      ],
    ),
  );
}
