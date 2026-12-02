part of 'main.dart';

class _ServerProfile {
  const _ServerProfile(this.origin, this.id, this.name, {this.legacy = false});
  final String origin;
  final String id;
  final String name;
  final bool legacy;

  JsonObject get json => {
    'origin': origin,
    'id': id,
    'name': name,
    'legacy': legacy,
  };
  factory _ServerProfile.parse(JsonObject data) {
    final id = stringField(data, 'id').toLowerCase();
    if (!RegExp(r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
        .hasMatch(id)) {
      throw const ImApiError('INVALID_RESPONSE');
    }
    return _ServerProfile(
      stringField(data, 'origin'),
      id,
      stringField(data, 'name'),
      legacy: data['legacy'] == true,
    );
  }
}

class _ServerWorkspaces extends StatefulWidget {
  const _ServerWorkspaces({
    required this.initial,
    required this.allowLocalFixtures,
    required this.themeMode,
    required this.onAppearanceChanged,
  });
  final String initial;
  final bool allowLocalFixtures;
  final ThemeMode themeMode;
  final Future<bool> Function(ThemeMode) onAppearanceChanged;
  @override
  State<_ServerWorkspaces> createState() => _ServerWorkspacesState();
}

class _ServerWorkspacesState extends State<_ServerWorkspaces> {
  static const catalog = 'blackhole.server-profiles.v1';
  final profiles = <_ServerProfile>[];
  final activity = ValueNotifier<Set<String>>({});
  @override
  void dispose() {
    activity.dispose();
    super.dispose();
  }

  final clients = <String, ImApi>{};
  final failures = <String, String>{};
  final connecting = <String>{};
  final navigators = <String, GlobalKey<NavigatorState>>{};
  String? selected;
  String? startupError;
  bool loading = true;
  bool catalogUnavailable = false;
  bool saving = false;

  @override
  void initState() {
    super.initState();
    unawaited(_restore());
  }

  Future<void> _restore() async {
    try {
      catalogUnavailable = true;
      final raw = await deviceStorage.read(key: catalog);
      if (!mounted) return;
      if (raw != null) {
        final data = jsonDecode(raw) as JsonObject;
        final restored = (data['servers'] as List)
            .cast<JsonObject>()
            .map(_ServerProfile.parse)
            .toList();
        final ids = restored.map((profile) => profile.id).toSet();
        final origins = restored.map((profile) => profile.origin).toSet();
        if (ids.length != restored.length || origins.length != restored.length)
          throw const ImApiError('INVALID_RESPONSE');
        selected = data['selected'] as String?;
        profiles.addAll(restored);
        catalogUnavailable = false;
        if (profiles.isNotEmpty && !profiles.any((p) => p.id == selected))
          selected = profiles.first.id;
        for (final profile in profiles) {
          unawaited(_connect(profile));
        }
      } else {
        catalogUnavailable = false;
        if (widget.initial.isEmpty) return;
        // Only the original configured fixture receives its existing origin-scoped session.
        final server = await _probe(widget.initial, legacy: true);
        if (!mounted) return;
        await _save([server], server.id);
        if (!mounted) return;
        profiles.add(server);
        selected = server.id;
        unawaited(_connect(server));
      }
    } catch (error) {
      if (mounted) startupError = _serverError(error);
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  bool _fixtureUri(Uri uri) =>
      widget.allowLocalFixtures && uri.scheme == 'http';

  String _keySlot(Uri uri, String id) =>
      'blackhole-access-${sha256.convert(utf8.encode('${uri.origin}|$id'))}';

  Future<(_ServerProfile, bool, bool, String?)> _inspect(
    String value, {
    bool legacy = false,
    String? expected,
    String? suppliedKey,
  }) async {
    final uri = Uri.tryParse(value.trim());
    if (uri == null || !uri.hasAuthority)
      throw const ImApiError('CONFIGURATION');
    final pinned =
        expected ??
        profiles.where((s) => s.origin == uri.origin).firstOrNull?.id;
    var api = ImApi(
      baseUri: uri,
      allowFixture: _fixtureUri(uri),
      instanceId: pinned,
    );
    String? key;
    try {
      late final JsonObject meta;
      try {
        meta = await api.discover();
      } on ImApiError catch (error) {
        if (error.code != 'INSTANCE_KEY_REQUIRED' || error.status != 401)
          rethrow;
        if (uri.scheme != 'https') throw const ImApiError('CONFIGURATION');
        final challenged = error.challengedInstance;
        if (challenged == null ||
            !RegExp(r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
                .hasMatch(challenged))
          throw const ImApiError('INVALID_RESPONSE');
        if (pinned != null && challenged != pinned)
          throw const ImApiError('INSTANCE_CHANGED');
        key =
            suppliedKey ??
            (pinned == null
                ? null
                : await deviceStorage.read(key: _keySlot(uri, pinned)));
        if (key == null || !RegExp(r'^[A-Za-z0-9_-]{43}$').hasMatch(key))
          rethrow;
        api.close();
        api = ImApi(
          baseUri: uri,
          allowFixture: false,
          instanceId: challenged,
          accessKey: key,
        );
        meta = await api.discover();
        if (meta['instance_id'] != challenged)
          throw const ImApiError('INSTANCE_CHANGED');
      }
      if (pinned != null && meta['instance_id'] != pinned)
        throw const ImApiError('INSTANCE_CHANGED');
      final signed = meta['device_proof'] == 'ED25519_V1';
      if (!signed && !_fixtureUri(uri)) {
        throw const ImApiError('UNSUPPORTED_SERVER');
      }
      if (signed && uri.scheme != 'https')
        throw const ImApiError('CONFIGURATION');
      return (
        _ServerProfile.parse({
          'origin': uri.origin,
          'id': meta['instance_id'],
          'name': meta['name'],
          'legacy': legacy && _fixtureUri(uri),
        }),
        signed,
        signed &&
            meta['encryption_protocols'] is List &&
            (meta['encryption_protocols'] as List).contains('MLS_1'),
        key,
      );
    } finally {
      api.close();
    }
  }

  Future<_ServerProfile> _probe(String value, {bool legacy = false}) async =>
      (await _inspect(value, legacy: legacy)).$1;

  Future<void> _connect(_ServerProfile profile) async {
    if (!connecting.add(profile.id)) return;
    if (mounted) setState(() => failures.remove(profile.id));
    try {
      final (current, signed, supportsMls, key) = await _inspect(
        profile.origin,
        expected: profile.id,
      );
      if (current.id != profile.id) throw const ImApiError('INSTANCE_CHANGED');
      if (!mounted) return;
      final uri = Uri.parse(profile.origin);
      final owner = sha256.convert(
        utf8.encode('${profile.origin}|${profile.id}'),
      );
      final client = ImApi(
        baseUri: uri,
        allowFixture: _fixtureUri(uri),
        instanceId: profile.id,
        accessKey: key,
        signedDevices: signed,
        supportsMls: supportsMls,
        enableRealtime: true,
        legacyFixtureStorage: profile.legacy && !signed,
        enableOfflineCache: true,
        localState: () async {
          final root = await _localStateChannel.invokeMethod<String>(
            'directory',
          );
          if (root == null) throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
          if (profile.legacy && !signed) return Directory(root);
          return Directory('$root${Platform.pathSeparator}server-$owner')
              .create(recursive: true);
        },
      );
      setState(() => clients[profile.id] = client);
    } catch (error) {
      if (mounted) setState(() => failures[profile.id] = _serverError(error));
    } finally {
      connecting.remove(profile.id);
    }
  }

  String _serverError(Object error) {
    if (error is ImApiError) {
      if (error.code == 'UNSUPPORTED_SERVER') return '此服务器未启用受支持的设备验证协议。';
      return error.message;
    }
    return '无法读取服务器配置，请重试。';
  }

  Future<void> _save(List<_ServerProfile> next, String active) =>
      deviceStorage.write(
        key: catalog,
        value: jsonEncode({
          'selected': active,
          'servers': next.map((s) => s.json).toList(),
        }),
      );

  Future<void> _choose(
    _ServerProfile server, {
    String? discoveredKey,
    bool verified = false,
  }) async {
    if (saving) return;
    saving = true;
    try {
      for (final old in profiles) {
        if ((old.origin == server.origin || old.id == server.id) &&
            (old.origin != server.origin || old.id != server.id)) {
          throw const ImApiError('INSTANCE_CHANGED');
        }
      }
      final added = !profiles.any((p) => p.id == server.id);
      final next = [...profiles, if (added) server];
      if (verified) {
        final slot = _keySlot(Uri.parse(server.origin), server.id);
        if (discoveredKey != null) {
          await deviceStorage.write(key: slot, value: discoveredKey);
        } else {
          await deviceStorage.delete(key: slot);
        }
        clients[server.id]?.updateAccessKey(discoveredKey);
      }
      await _save(next, server.id);
      if (!mounted) return;
      setState(() {
        if (added) profiles.add(server);
        if (activity.value.contains(server.id))
          activity.value = {...activity.value}..remove(server.id);
        selected = server.id;
        startupError = null;
      });
      if (!clients.containsKey(server.id)) unawaited(_connect(server));
    } finally {
      saving = false;
    }
  }

  Future<void> _manage() async {
    await Navigator.of(context, rootNavigator: true).push<void>(
      MaterialPageRoute(
        builder: (_) => _ServerPicker(this, closeOnChoice: true),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (loading)
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    if (catalogUnavailable) {
      return Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(startupError ?? '无法读取服务器配置。'),
              TextButton(
                onPressed: () {
                  setState(() {
                    loading = true;
                    startupError = null;
                  });
                  unawaited(_restore());
                },
                child: const Text('重试读取'),
              ),
            ],
          ),
        ),
      );
    }
    if (profiles.isEmpty) return _ServerPicker(this, closeOnChoice: false);
    return IndexedStack(
      index: profiles.indexWhere((p) => p.id == selected),
      children: [
        for (final profile in profiles)
          _ServerScope(
            key: ValueKey(profile.id),
            profile: profile,
            selected: profile.id == selected,
            manage: _manage,
            newActivity: () {
              if (mounted &&
                  profile.id != selected &&
                  !activity.value.contains(profile.id))
                activity.value = {...activity.value, profile.id};
            },
            themeMode: widget.themeMode,
            child: Builder(
              builder: (context) {
                final api = clients[profile.id];
                final message = failures[profile.id];
                if (api == null)
                  return Scaffold(
                    appBar: AppBar(
                      title: Text(profile.name),
                      actions: const [_ServerLink()],
                    ),
                    body: Center(
                      child: message == null
                          ? const CircularProgressIndicator()
                          : Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(message),
                                TextButton(
                                  onPressed: () => _connect(profile),
                                  child: const Text('重试连接'),
                                ),
                              ],
                            ),
                    ),
                  );
                final nav = navigators.putIfAbsent(
                  profile.id,
                  () => GlobalKey<NavigatorState>(),
                );
                return TickerMode(
                  enabled: profile.id == selected,
                  child: NavigatorPopHandler<Object?>(
                    enabled: profile.id == selected,
                    onPopWithResult: (result) {
                      if (profile.id == selected &&
                          nav.currentState?.canPop() == true)
                        unawaited(nav.currentState!.maybePop(result));
                    },
                    child: Navigator(
                      key: nav,
                      onGenerateRoute: (_) => MaterialPageRoute<void>(
                        builder: (context) => _AccountWorkspace(
                          api: api,
                          themeMode: _ServerScope.of(context)!.themeMode,
                          onAppearanceChanged: widget.onAppearanceChanged,
                        ),
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
      ],
    );
  }
}

class _ServerScope extends InheritedWidget {
  const _ServerScope({
    super.key,
    required this.profile,
    required this.selected,
    required this.manage,
    required this.newActivity,
    required this.themeMode,
    required super.child,
  });
  final _ServerProfile profile;
  final bool selected;
  final VoidCallback manage;
  final VoidCallback newActivity;
  final ThemeMode themeMode;
  static _ServerScope? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<_ServerScope>();
  @override
  bool updateShouldNotify(_ServerScope old) =>
      selected != old.selected || old.themeMode != themeMode;
}

class _ServerLink extends StatelessWidget {
  const _ServerLink();
  @override
  Widget build(BuildContext context) {
    final scope = _ServerScope.of(context);
    if (scope == null) return const SizedBox.shrink();
    return Tooltip(
      message: scope.profile.origin,
      child: Align(
        alignment: AlignmentDirectional.centerStart,
        child: TextButton.icon(
          onPressed: scope.manage,
          icon: const Icon(Icons.dns_outlined, size: 18),
          label: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 115),
            child: Text(
              scope.profile.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
        ),
      ),
    );
  }
}

class _ServerPicker extends StatefulWidget {
  const _ServerPicker(this.host, {required this.closeOnChoice});
  final _ServerWorkspacesState host;
  final bool closeOnChoice;
  @override
  State<_ServerPicker> createState() => _ServerPickerState();
}

class _ServerPickerState extends State<_ServerPicker> {
  late final address = TextEditingController(
    text: widget.host.profiles.isEmpty ? widget.host.widget.initial : '',
  );
  final keyInput = TextEditingController();
  String? challenged;
  String? discoveredKey;
  _ServerProfile? discovered;
  String? error;
  bool busy = false;

  @override
  void dispose() {
    address.dispose();
    keyInput.dispose();
    super.dispose();
  }

  Future<void> _run(Future<void> Function() work) async {
    if (busy) return;
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await work();
    } catch (e) {
      if (mounted)
        setState(() {
          error = widget.host._serverError(e);
          if (e is ImApiError && e.code == 'INSTANCE_KEY_REQUIRED')
            challenged = e.challengedInstance;
        });
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> _select(_ServerProfile server) => _run(() async {
    await widget.host._choose(
      server,
      verified: identical(discovered, server),
      discoveredKey: discoveredKey,
    );
    if (mounted && widget.closeOnChoice) Navigator.of(context).pop();
  });

  @override
  Widget build(BuildContext context) {
    final host = widget.host;
    return ChatScaffold(
      directory: true,
      appBar: AppBar(
        primary: false,
        backgroundColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        title: const Text('服务器'),
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            for (final s in host.profiles)
              ListTile(
                title: Text(s.name),
                subtitle: Text(s.origin),
                selected: s.id == host.selected,
                trailing: ValueListenableBuilder<Set<String>>(
                  valueListenable: host.activity,
                  builder: (_, active, __) => s.id == host.selected
                      ? const Icon(Icons.check)
                      : active.contains(s.id)
                      ? const Badge(label: Text('新消息'))
                      : const SizedBox.shrink(),
                ),
                onTap: busy ? null : () => _select(s),
              ),
            if (host.profiles.isNotEmpty) const Divider(),
            TextField(
              controller: address,
              enabled: !busy,
              autocorrect: false,
              keyboardType: TextInputType.url,
              enableSuggestions: false,
              decoration: const InputDecoration(
                labelText: '服务器地址',
                hintText: 'https://chat.example.com',
              ),
              onChanged: (_) => setState(() {
                discovered = null;
                discoveredKey = null;
                challenged = null;
                keyInput.clear();
                error = null;
              }),
            ),
            if (challenged != null && discovered == null)
              TextField(
                controller: keyInput,
                enabled: !busy,
                obscureText: true,
                autocorrect: false,
                enableSuggestions: false,
                decoration: const InputDecoration(labelText: '服务器访问密钥'),
              ),
            const SizedBox(height: 12),
            if (discovered case final server?) ...[
              ListTile(title: Text(server.name), subtitle: Text(server.origin)),
              FilledButton(
                onPressed: busy ? null : () => _select(server),
                child: const Text('连接服务器'),
              ),
            ] else
              FilledButton(
                onPressed: busy
                    ? null
                    : () => _run(() async {
                        final (server, _, _, key) = await host._inspect(
                          address.text,
                          expected: challenged,
                          suppliedKey:
                              challenged == null || keyInput.text.isEmpty
                              ? null
                              : keyInput.text.trim(),
                        );
                        if (mounted)
                          setState(() {
                            discovered = server;
                            discoveredKey = key;
                            keyInput.clear();
                          });
                      }),
                child: Text(busy ? '正在连接…' : '查找服务器'),
              ),
            if (error ?? host.startupError case final message?)
              _Status(message, error: true),
          ],
        ),
      ),
    );
  }
}
