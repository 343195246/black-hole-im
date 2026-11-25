import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';

import 'api/im_api.dart';
import 'api/fixture_attachment.dart';
import 'attachment_message.dart';

const _ground = Color(0xfffbf7f8);
const _ink = Color(0xff111827);
const _muted = Color(0xff5f6672);
const _border = Color(0xffe5e7eb);
const _accent = Color(0xffb8336a);
const _accentSoft = Color(0xfffdf2f7);
const _accentInk = Color(0xff6b1d3e);
const _videoPosterChannel = MethodChannel('blackhole/video-poster');

Future<Uint8List?> _videoPoster(String? path) async {
  if (path == null) return null;
  try {
    return await _videoPosterChannel
        .invokeMethod<Uint8List>('firstFrame', path)
        .timeout(const Duration(seconds: 3));
  } on Exception {
    return null;
  }
}

void main() {
  const fixture = !kReleaseMode && bool.fromEnvironment('IM_DEV_FIXTURES');
  const configured = String.fromEnvironment('IM_API_BASE_URL');
  const port = int.fromEnvironment('IM_API_PORT', defaultValue: 8080);
  final localHost = Platform.isAndroid ? '10.0.2.2' : '127.0.0.1';
  final address = configured.isNotEmpty
      ? configured
      : fixture
      ? 'http://$localHost:$port'
      : '';
  try {
    runApp(
      BlackHoleApp(
        api: ImApi(baseUri: Uri.parse(address), allowFixture: fixture),
      ),
    );
  } on ImApiError {
    runApp(const BlackHoleApp());
  } on FormatException {
    runApp(const BlackHoleApp());
  }
}

class BlackHoleApp extends StatefulWidget {
  const BlackHoleApp({super.key, this.api});
  final ImApi? api;

  @override
  State<BlackHoleApp> createState() => _BlackHoleAppState();
}

class _BlackHoleAppState extends State<BlackHoleApp> {
  Session? _session;

  @override
  void dispose() {
    widget.api?.close();
    super.dispose();
  }

  Future<void> _logout() async {
    final session = _session;
    final api = widget.api;
    setState(() => _session = null);
    if (session != null && api != null) {
      try {
        await api.logout(session);
      } on ImApiError {
        // The local session is already discarded.
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = widget.api;
    final session = _session;
    return MaterialApp(
      title: 'Black Hole IM',
      debugShowCheckedModeBanner: false,
      locale: const Locale('zh', 'CN'),
      supportedLocales: const [Locale('zh', 'CN'), Locale('en')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      theme: ThemeData(
        colorScheme: const ColorScheme.light(
          primary: _accent,
          secondary: _accentInk,
          surface: Colors.white,
          onSurface: _ink,
          outline: _border,
        ),
        scaffoldBackgroundColor: _ground,
        appBarTheme: const AppBarTheme(
          backgroundColor: _ground,
          foregroundColor: _ink,
          scrolledUnderElevation: 0,
        ),
        dividerColor: _border,
        filledButtonTheme: FilledButtonThemeData(
          style: FilledButton.styleFrom(
            backgroundColor: _ink,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(8),
            ),
            minimumSize: const Size(48, 48),
          ),
        ),
        inputDecorationTheme: InputDecorationTheme(
          filled: true,
          fillColor: Colors.white,
          border: OutlineInputBorder(borderRadius: BorderRadius.circular(8)),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(8),
            borderSide: const BorderSide(color: _border),
          ),
        ),
      ),
      home: api == null
          ? const Scaffold(
              body: SafeArea(
                child: Center(
                  child: Padding(
                    padding: EdgeInsets.all(24),
                    child: Text('请配置 HTTPS 服务地址（IM_API_BASE_URL）。'),
                  ),
                ),
              ),
            )
          : session == null
          ? _AuthScreen(
              api: api,
              onSession: (value) => setState(() => _session = value),
            )
          : session.status == DeviceStatus.active
          ? _Inbox(api: api, session: session, onLogout: _logout)
          : _DeviceGate(
              api: api,
              session: session,
              onStatus: (value) {
                if (value == DeviceStatus.revoked) {
                  unawaited(_logout());
                } else {
                  setState(() => _session = session.withStatus(value));
                }
              },
              onLogout: _logout,
            ),
    );
  }
}

class _Brand extends StatelessWidget {
  const _Brand();

  @override
  Widget build(BuildContext context) => Row(
    children: [
      const Icon(Icons.trip_origin, color: _accent, size: 25),
      const SizedBox(width: 10),
      Flexible(
        child: Text(
          'Black Hole IM',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: Theme.of(context).textTheme.titleLarge
              ?.copyWith(fontWeight: FontWeight.w700),
        ),
      ),
    ],
  );
}

class _AuthScreen extends StatefulWidget {
  const _AuthScreen({required this.api, required this.onSession});

  final ImApi api;
  final ValueChanged<Session> onSession;

  @override
  State<_AuthScreen> createState() => _AuthScreenState();
}

class _AuthScreenState extends State<_AuthScreen> {
  final _form = GlobalKey<FormState>();
  final _loginPhone = TextEditingController();
  final _phone = TextEditingController();
  final _code = TextEditingController();
  final _username = TextEditingController();
  final _password = TextEditingController();
  final _confirmPassword = TextEditingController();
  static final _phonePattern = RegExp(r'^\+[1-9][0-9]{1,14}$');
  static final _digits = RegExp(r'^[0-9]+$');
  static final _userPattern = RegExp(r'^[A-Za-z][A-Za-z0-9_]{2,31}$');
  static final _codePattern = RegExp(r'^[0-9]{6}$');
  // Calling codes from Google's libphonenumber CountryCodeToRegionCodeMap.
  static final _prefixOptions =
      ('86 1 7 20 27 30 31 32 33 34 36 39 40 41 43 44 45 '
              '46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 '
              '65 66 81 82 84 90 91 92 93 94 95 98 211 212 213 216 218 '
              '220 221 222 223 224 225 226 227 228 229 230 231 232 233 234 235 236 '
              '237 238 239 240 241 242 243 244 245 246 247 248 249 250 251 252 253 '
              '254 255 256 257 258 260 261 262 263 264 265 266 267 268 269 290 291 '
              '297 298 299 350 351 352 353 354 355 356 357 358 359 370 371 372 373 '
              '374 375 376 377 378 380 381 382 383 385 386 387 389 420 421 423 500 '
              '501 502 503 504 505 506 507 508 509 590 591 592 593 594 595 596 597 '
              '598 599 670 672 673 674 675 676 677 678 679 680 681 682 683 685 686 '
              '687 688 689 690 691 692 800 808 850 852 853 855 856 870 878 880 881 '
              '882 883 886 888 960 961 962 963 964 965 966 967 968 970 971 972 973 '
              '974 975 976 977 979 992 993 994 995 996 998')
          .split(' ')
          .map((code) => '+$code')
          .toList();
  String _registerPrefix = '+86';
  String _loginPrefix = '+86';
  bool _register = false;
  bool _busy = false;
  bool _showPassword = false;
  bool _showConfirmation = false;
  String? _verification;
  String? _verificationPhone;
  String? _error;
  String? _notice;
  final _resendTimers = <String, Timer>{};
  final _resendSeconds = <String, int>{};

  @override
  void dispose() {
    for (final timer in _resendTimers.values) {
      timer.cancel();
    }
    for (final controller in [
      _loginPhone,
      _phone,
      _code,
      _username,
      _password,
      _confirmPassword,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  Future<void> _run(Future<void> Function() action) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    try {
      await action();
    } on ImApiError catch (error) {
      if (mounted) setState(() => _error = error.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String? _phoneAccount(String prefix, String value) {
    final number = value.trim();
    final full = '$prefix$number';
    return _digits.hasMatch(number) && _phonePattern.hasMatch(full)
        ? full
        : null;
  }

  void _startCooldown(String phone, int seconds) {
    _resendTimers.remove(phone)?.cancel();
    setState(() => _resendSeconds[phone] = seconds);
    _resendTimers[phone] = Timer.periodic(const Duration(seconds: 1), (timer) {
      setState(() {
        final remaining = seconds - timer.tick;
        if (remaining > 0) {
          _resendSeconds[phone] = remaining;
        } else {
          _resendSeconds.remove(phone);
          _resendTimers.remove(phone)?.cancel();
        }
      });
    });
  }

  void _requestCode() {
    final phone = _phoneAccount(_registerPrefix, _phone.text);
    if (phone == null) {
      setState(() {
        _error = '请选择区号，并输入纯数字手机号。完整号码最多 15 位数字。';
        _notice = null;
      });
      return;
    }
    unawaited(
      _run(() async {
        final ({String id, int resendAfter}) verification;
        try {
          verification = await widget.api.requestSms(phone);
        } on ImApiError catch (error) {
          if (error.code != 'RATE_LIMITED') rethrow;
          if (!mounted) return;
          final retryAfter = error.retryAfter ?? 60;
          _startCooldown(phone, retryAfter > 0 ? retryAfter : 60);
          setState(() => _error = '该手机号暂时无法获取验证码，请在倒计时结束后重试。');
          return;
        }
        if (!mounted) return;
        if (verification.resendAfter > 0)
          _startCooldown(phone, verification.resendAfter);
        setState(() {
          _verification = verification.id;
          _verificationPhone = phone;
          _code.clear();
          _notice = '验证码请求已受理，请查看短信。';
        });
      }),
    );
  }

  Future<void> _submit() async {
    if (!_form.currentState!.validate()) return;
    await _run(() async {
      if (_register) {
        final verification = _verification;
        if (verification == null ||
            _verificationPhone != _phoneAccount(_registerPrefix, _phone.text)) {
          setState(() => _error = '请向当前手机号发送验证码。');
          return;
        }
        final user = _username.text.trim();
        await widget.api.register(
          verification,
          _code.text.trim(),
          user,
          _password.text,
        );
        if (!mounted) return;
        setState(() {
          _register = false;
          _showPassword = false;
          _showConfirmation = false;
          _loginPrefix = _registerPrefix;
          _loginPhone.text = _phone.text.trim();
          _password.clear();
          _confirmPassword.clear();
          _code.clear();
          _verification = null;
          _notice = '注册成功，请登录。';
        });
      } else {
        final phone = _phoneAccount(_loginPrefix, _loginPhone.text)!;
        final session = await widget.api.login(phone, _password.text);
        if (mounted) widget.onSession(session);
      }
    });
  }

  Widget _phoneFields({required bool registration}) {
    final prefix = registration ? _registerPrefix : _loginPrefix;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          width: 100,
          child: DropdownButtonFormField<String>(
            initialValue: prefix,
            isExpanded: true,
            menuMaxHeight: 320,
            decoration: const InputDecoration(labelText: '区号'),
            items: [
              for (final option in _prefixOptions)
                DropdownMenuItem(value: option, child: Text(option)),
            ],
            onChanged: _busy
                ? null
                : (value) => setState(() {
                    if (registration) {
                      _registerPrefix = value!;
                      _notice = null;
                    } else {
                      _loginPrefix = value!;
                    }
                    _error = null;
                  }),
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: TextFormField(
            controller: registration ? _phone : _loginPhone,
            enabled: !_busy,
            keyboardType: TextInputType.number,
            autofillHints: const [AutofillHints.telephoneNumberNational],
            decoration: const InputDecoration(labelText: '手机号'),
            onChanged: registration
                ? (_) => setState(() {
                    _error = null;
                    _notice = null;
                  })
                : null,
            validator: (value) =>
                _phoneAccount(prefix, value ?? '') == null ? '请输入有效的手机号' : null,
          ),
        ),
      ],
    );
  }

  Widget _passwordField({bool confirmation = false}) {
    final visible = confirmation ? _showConfirmation : _showPassword;
    return TextFormField(
      controller: confirmation ? _confirmPassword : _password,
      enabled: !_busy,
      obscureText: !visible,
      autofillHints: [
        _register ? AutofillHints.newPassword : AutofillHints.password,
      ],
      decoration: InputDecoration(
        labelText: confirmation ? '确认密码' : '密码',
        suffixIcon: IconButton(
          tooltip: confirmation
              ? (visible ? '隐藏确认密码' : '显示确认密码')
              : (visible ? '隐藏密码' : '显示密码'),
          onPressed: _busy
              ? null
              : () => setState(() {
                  if (confirmation) {
                    _showConfirmation = !visible;
                  } else {
                    _showPassword = !visible;
                  }
                }),
          icon: Icon(visible ? Icons.visibility_off : Icons.visibility),
        ),
      ),
      validator: (value) {
        if (confirmation) {
          if (value == null || value.isEmpty) return '请再次输入密码';
          return value == _password.text ? null : '两次输入的密码不一致';
        }
        return (value?.runes.length ?? 0) < 6 ? '至少输入 6 个字符' : null;
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final phone = _phoneAccount(_registerPrefix, _phone.text);
    final codeMatchesPhone =
        _verification != null && _verificationPhone == phone;
    final seconds = _resendSeconds[phone] ?? 0;
    final waitToResend = seconds > 0;
    final duration = seconds > 60
        ? '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}'
        : '${seconds}s';
    return Scaffold(
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(20, 32, 20, 24),
          children: [
            const _Brand(),
            const SizedBox(height: 32),
            Text(
              _register ? '注册账号' : '登录',
              style: Theme.of(context).textTheme.headlineSmall
                  ?.copyWith(fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 18),
            if (widget.api.allowFixture) const _FixtureNotice(),
            Form(
              key: _form,
              child: AutofillGroup(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (_register) ...[
                      _phoneFields(registration: true),
                      const SizedBox(height: 12),
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Expanded(
                            child: TextFormField(
                              controller: _code,
                              enabled: !_busy,
                              keyboardType: TextInputType.number,
                              autofillHints: const [AutofillHints.oneTimeCode],
                              inputFormatters: [
                                FilteringTextInputFormatter.digitsOnly,
                                LengthLimitingTextInputFormatter(6),
                              ],
                              decoration: const InputDecoration(
                                labelText: '短信验证码',
                              ),
                              validator: (value) =>
                                  _codePattern.hasMatch(value ?? '')
                                  ? null
                                  : '请输入六位验证码',
                            ),
                          ),
                          const SizedBox(width: 8),
                          SizedBox(
                            height: 56,
                            child: OutlinedButton(
                              onPressed: _busy || waitToResend
                                  ? null
                                  : _requestCode,
                              child: Text(
                                waitToResend
                                    ? '$duration 后重发'
                                    : codeMatchesPhone
                                    ? '重发验证码'
                                    : '发送验证码',
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      TextFormField(
                        controller: _username,
                        enabled: !_busy,
                        autocorrect: false,
                        decoration: const InputDecoration(labelText: '用户名'),
                        validator: (value) =>
                            _userPattern.hasMatch(value?.trim() ?? '')
                            ? null
                            : '3–32 字符，以英文字母开头',
                      ),
                    ] else
                      _phoneFields(registration: false),
                    const SizedBox(height: 12),
                    _passwordField(),
                    if (_register) ...[
                      const SizedBox(height: 12),
                      _passwordField(confirmation: true),
                    ],
                    if (_error != null) _Status(_error!, error: true),
                    if (_notice != null) _Status(_notice!),
                    const SizedBox(height: 20),
                    FilledButton(
                      onPressed: _busy ? null : _submit,
                      child: Text(
                        _busy
                            ? '正在处理…'
                            : _register
                            ? '创建账号'
                            : '登录',
                      ),
                    ),
                    TextButton(
                      onPressed: _busy
                          ? null
                          : () {
                              _form.currentState?.reset();
                              setState(() {
                                _register = !_register;
                                _showPassword = false;
                                _showConfirmation = false;
                                _error = null;
                                _notice = null;
                                _password.clear();
                                _confirmPassword.clear();
                              });
                            },
                      child: Text(_register ? '已有账号？登录' : '没有账号？手机号注册'),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _DeviceGate extends StatefulWidget {
  const _DeviceGate({
    required this.api,
    required this.session,
    required this.onStatus,
    required this.onLogout,
  });
  final ImApi api;
  final Session session;
  final ValueChanged<DeviceStatus> onStatus;
  final VoidCallback onLogout;

  @override
  State<_DeviceGate> createState() => _DeviceGateState();
}

class _DeviceGateState extends State<_DeviceGate> {
  bool _busy = false;
  String? _message;
  String? _verificationId;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    if (widget.api.allowFixture) unawaited(_autoActivate());
  }

  Future<void> _autoActivate() async {
    try {
      final health = await widget.api.requireFixtureServer();
      if (mounted && !_busy && health['fixture_profile'] == 'development') {
        await _check(activate: true);
      }
    } on ImApiError {
      // Manual verification remains available if the development probe fails.
    }
  }

  Future<void> _check({bool activate = false}) async {
    setState(() {
      _busy = true;
      _message = null;
      _failed = false;
    });
    try {
      final verification = activate
          ? await widget.api.activateFixtureDevice(widget.session)
          : await widget.api.verification(widget.session);
      final status = DeviceStatus.fromJson(verification['status']);
      if (!mounted) return;
      if (status != DeviceStatus.pending) {
        widget.onStatus(status);
      } else {
        setState(() {
          _message = '设备仍待验证。';
          _verificationId = verification['verification_id'] as String?;
        });
      }
    } on ImApiError catch (error) {
      if (!mounted) return;
      if (error.code == 'DEVICE_REVOKED') {
        widget.onStatus(DeviceStatus.revoked);
      } else {
        setState(() {
          _message = error.message;
          _failed = true;
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const _Brand()),
    body: ListView(
      padding: const EdgeInsets.all(20),
      children: [
        Text(
          '设备验证',
          style: Theme.of(context).textTheme.headlineSmall
              ?.copyWith(fontWeight: FontWeight.w700),
        ),
        const SizedBox(height: 12),
        const Text('此设备需要完成验证才能访问会话。', style: TextStyle(color: _muted)),
        if (_message != null) _Status(_message!, error: _failed),
        const SizedBox(height: 20),
        FilledButton(
          onPressed: _busy ? null : () => _check(),
          child: Text(_busy ? '检查中…' : '刷新验证状态'),
        ),
        if (widget.api.allowFixture) ...[
          const _FixtureNotice(),
          if (_verificationId != null) ...[
            const Text('联调授权资料'),
            SelectableText('设备 ID · ${widget.session.deviceId}'),
            SelectableText('验证 ID · $_verificationId'),
            const SizedBox(height: 12),
          ],
          OutlinedButton(
            onPressed: _busy ? null : () => _check(activate: true),
            child: const Text('联调验证此设备'),
          ),
        ],
        TextButton(
          onPressed: _busy ? null : widget.onLogout,
          child: const Text('退出登录'),
        ),
      ],
    ),
  );
}

class _FixtureNotice extends StatelessWidget {
  const _FixtureNotice();
  @override
  Widget build(BuildContext context) => const Padding(
    padding: EdgeInsets.only(bottom: 16),
    child: _Status('联调模式 · 请勿使用真实账号或聊天内容。'),
  );
}

class _Status extends StatelessWidget {
  const _Status(this.message, {this.error = false});
  final String message;
  final bool error;
  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: error ? const Color(0xffffedea) : _accentSoft,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        message,
        style: TextStyle(color: error ? const Color(0xff831c1e) : _accentInk),
      ),
    ),
  );
}

class _Inbox extends StatefulWidget {
  const _Inbox({
    required this.api,
    required this.session,
    required this.onLogout,
  });
  final ImApi api;
  final Session session;
  final VoidCallback onLogout;

  @override
  State<_Inbox> createState() => _InboxState();
}

class _InboxState extends State<_Inbox> {
  int _tab = 0;
  late Future<JsonObject> _rows = _load();
  final _query = TextEditingController();
  Future<JsonObject>? _results;
  late Future<JsonObject> _requests;

  ImApi get api => widget.api;
  Session get session => widget.session;

  Future<JsonObject> _load() => switch (_tab) {
    0 => api.conversations(session),
    1 => api.contacts(session),
    _ => api.devices(session),
  };

  Future<void> _reload() async {
    final future = _load();
    setState(() {
      _rows = future;
      if (_tab == 1) _requests = api.requests(session);
    });
    try {
      await future;
    } on ImApiError {
      // The inline result shows the error.
    }
  }

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  Future<void> _action(Future<void> Function() action, String message) async {
    try {
      await action();
      if (!mounted) return;
      await _reload();
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(message)));
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  Future<void> _chat(String id, String title, {bool group = false}) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => _Conversation(
          api: api,
          session: session,
          id: id,
          title: title,
          group: group,
        ),
      ),
    );
    if (mounted) await _reload();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const _Brand(),
      actions: [
        IconButton(
          tooltip: '刷新',
          onPressed: _reload,
          icon: const Icon(Icons.refresh),
        ),
      ],
    ),
    body: RefreshIndicator(
      onRefresh: _reload,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.all(20),
        children: [
          Text(
            ['会话', '联系人', '设备'][_tab],
            style: Theme.of(context).textTheme.headlineSmall
                ?.copyWith(fontWeight: FontWeight.w700),
          ),
          const SizedBox(height: 16),
          if (api.allowFixture) const _FixtureNotice(),
          if (_tab == 1) ...[
            TextField(
              controller: _query,
              textInputAction: TextInputAction.search,
              onSubmitted: (_) => _search(),
              decoration: InputDecoration(
                labelText: '搜索用户名或用户 ID',
                suffixIcon: IconButton(
                  tooltip: '搜索',
                  onPressed: _search,
                  icon: const Icon(Icons.search),
                ),
              ),
            ),
            if (_results != null)
              _Rows(
                rows: _results!,
                empty: '未找到用户',
                builder: (row) => ListTile(
                  title: Text(_name(row, 'user_id')),
                  trailing: TextButton(
                    onPressed: () => _action(
                      () => api.invite(session, stringField(row, 'user_id')),
                      '申请已提交',
                    ),
                    child: const Text('添加'),
                  ),
                ),
              ),
            const SizedBox(height: 16),
            const Text('好友申请', style: TextStyle(fontWeight: FontWeight.w700)),
            _Rows(
              rows: _requests,
              empty: '暂无待处理申请',
              builder: (row) => ListTile(
                title: Text(row['sender_username'] as String? ?? '用户名暂不可用'),
                trailing: Wrap(
                  children: [
                    TextButton(
                      onPressed: () => _action(
                        () => api.decideRequest(
                          session,
                          stringField(row, 'request_id'),
                          true,
                        ),
                        '已接受申请',
                      ),
                      child: const Text('接受'),
                    ),
                    TextButton(
                      onPressed: () => _action(
                        () => api.decideRequest(
                          session,
                          stringField(row, 'request_id'),
                          false,
                        ),
                        '已拒绝申请',
                      ),
                      child: const Text('拒绝'),
                    ),
                  ],
                ),
              ),
            ),
          ],
          _Rows(
            key: ValueKey(_tab),
            rows: _rows,
            empty: ['暂无会话，可以从联系人开启聊天', '暂无联系人', '暂无设备记录'][_tab],
            builder: (row) {
              switch (_tab) {
                case 0:
                  final id = stringField(row, 'conversation_id');
                  final title = _name(row, 'conversation_id');
                  return ListTile(
                    title: Text(title),
                    subtitle: Text(row['type'] == 'GROUP' ? '群聊' : '单聊'),
                    trailing:
                        row['unread_count'] is num &&
                            (row['unread_count'] as num) > 0
                        ? Text(
                            '${row['unread_count']} 条未读',
                            style: const TextStyle(color: _accentInk),
                          )
                        : null,
                    onTap: () =>
                        _chat(id, title, group: row['type'] == 'GROUP'),
                  );
                case 1:
                  return ListTile(
                    title: Text(_name(row, 'user_id')),
                    trailing: const Icon(Icons.chevron_right),
                    onTap: () => _action(() async {
                      final id = await api.openDirect(
                        session,
                        stringField(row, 'user_id'),
                      );
                      if (mounted) await _chat(id, _name(row, 'user_id'));
                    }, '会话已更新'),
                  );
                default:
                  final id = stringField(row, 'device_id');
                  final here = id == session.deviceId;
                  return ListTile(
                    title: Text(_name(row, 'device_id')),
                    subtitle: Text(
                      here
                          ? '当前设备 · ${_deviceLabel(row['status'])}'
                          : _deviceLabel(row['status']),
                    ),
                    trailing: here || row['status'] == 'REVOKED'
                        ? null
                        : row['status'] == 'PENDING_VERIFICATION' &&
                              api.allowFixture
                        ? TextButton(
                            onPressed: () => _approve(id),
                            child: const Text('联调批准'),
                          )
                        : TextButton(
                            onPressed: () async {
                              final confirmed = await showDialog<bool>(
                                context: context,
                                builder: (context) => AlertDialog(
                                  title: const Text('撤销此设备？'),
                                  content: Text(_name(row, 'device_id')),
                                  actions: [
                                    TextButton(
                                      onPressed: () =>
                                          Navigator.pop(context, false),
                                      child: const Text('取消'),
                                    ),
                                    FilledButton(
                                      onPressed: () =>
                                          Navigator.pop(context, true),
                                      child: const Text('撤销'),
                                    ),
                                  ],
                                ),
                              );
                              if (confirmed == true && mounted) {
                                await _action(
                                  () => api.revoke(session, id),
                                  '设备已撤销',
                                );
                              }
                            },
                            child: const Text('撤销'),
                          ),
                  );
              }
            },
          ),
          if (_tab == 2)
            TextButton(onPressed: widget.onLogout, child: const Text('退出登录')),
        ],
      ),
    ),
    bottomNavigationBar: NavigationBar(
      selectedIndex: _tab,
      backgroundColor: Colors.white,
      indicatorColor: _accentSoft,
      onDestinationSelected: (index) => setState(() {
        _tab = index;
        _rows = _load();
        if (index == 1) _requests = api.requests(session);
      }),
      destinations: const [
        NavigationDestination(
          icon: Icon(Icons.chat_bubble_outline),
          label: '会话',
        ),
        NavigationDestination(icon: Icon(Icons.people_outline), label: '联系人'),
        NavigationDestination(icon: Icon(Icons.devices_outlined), label: '设备'),
      ],
    ),
  );

  void _search() {
    final query = _query.text.trim();
    if (query.isNotEmpty)
      setState(() => _results = api.searchUser(session, query));
  }

  Future<void> _approve(String id) async {
    final verification = await showDialog<String>(
      context: context,
      builder: (_) => const _ApprovalDialog(),
    );
    if (verification != null && mounted) {
      await _action(
        () => api.approveFixtureDevice(session, id, verification),
        '设备已授权',
      );
    }
  }
}

class _ApprovalDialog extends StatefulWidget {
  const _ApprovalDialog();
  @override
  State<_ApprovalDialog> createState() => _ApprovalDialogState();
}

class _ApprovalDialogState extends State<_ApprovalDialog> {
  String _verification = '';

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('联调批准设备'),
    content: TextField(
      autofocus: true,
      decoration: const InputDecoration(labelText: '待验证设备显示的验证 ID'),
      onChanged: (value) => setState(() => _verification = value.trim()),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed: _verification.isEmpty
            ? null
            : () => Navigator.pop(context, _verification),
        child: const Text('批准'),
      ),
    ],
  );
}

String _name(JsonObject row, String fallback) {
  for (final key in [
    'display_name',
    'username',
    'title',
    'device_name',
    fallback,
  ]) {
    final value = row[key];
    if (value is String && value.isNotEmpty) return value;
  }
  return '未知';
}

String _deviceLabel(Object? code) => switch (code) {
  'ACTIVE' => '已授权',
  'PENDING_VERIFICATION' => '待验证',
  'REVOKED' => '已撤销',
  _ => '状态未知',
};

class _Rows extends StatelessWidget {
  const _Rows({
    super.key,
    required this.rows,
    required this.empty,
    required this.builder,
  });
  final Future<JsonObject> rows;
  final String empty;
  final Widget Function(JsonObject) builder;

  @override
  Widget build(BuildContext context) => FutureBuilder<JsonObject>(
    future: rows,
    builder: (_, state) {
      if (state.connectionState == ConnectionState.waiting && !state.hasData) {
        return const LinearProgressIndicator();
      }
      if (state.hasError) {
        final error = state.error;
        return _Status(
          error is ImApiError ? error.message : '无法加载，请刷新重试。',
          error: true,
        );
      }
      final data = state.data;
      final items = data?['items'];
      if (items is! List || items.isEmpty) {
        return Padding(
          padding: const EdgeInsets.symmetric(vertical: 18),
          child: Text(empty, style: const TextStyle(color: _muted)),
        );
      }
      return Column(
        children: [
          for (final row in items.whereType<JsonObject>()) ...[
            builder(row),
            const Divider(height: 1),
          ],
        ],
      );
    },
  );
}

class _Conversation extends StatefulWidget {
  const _Conversation({
    required this.api,
    required this.session,
    required this.id,
    required this.title,
    required this.group,
  });
  final ImApi api;
  final Session session;
  final String id;
  final String title;
  final bool group;

  @override
  State<_Conversation> createState() => _ConversationState();
}

class _ConversationState extends State<_Conversation>
    with WidgetsBindingObserver {
  final _composer = TextEditingController();
  final _ownMessages = <String, String>{};
  final _inlinePlayback = InlineVideoPlayback();
  final _messageIndex = <String, JsonObject>{};
  var _messages = <JsonObject>[];
  var _messagePositions = <Object, int>{};
  String? _before;
  String? _historyError;
  String? _olderError;
  bool _historyLoaded = false;
  bool _loadingHistory = false;
  bool _loadingOlder = false;
  JsonObject? _pending;
  bool _sending = false;
  String? _uploadKind;
  int? _uploadPercent;
  bool _fixture = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_refresh());
    if (widget.api.allowFixture) unawaited(_checkFixture());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _inlinePlayback.setForeground(state == AppLifecycleState.resumed);
  }

  @override
  void didChangeMetrics() => _inlinePlayback.viewportChanged();

  Future<void> _checkFixture() async {
    try {
      await widget.api.requireFixtureServer();
      if (mounted) setState(() => _fixture = true);
    } on ImApiError {
      // Sending requires an explicitly configured fixture server.
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _inlinePlayback.dispose();
    _composer.dispose();
    super.dispose();
  }

  Future<void> _refresh() => _loadHistory(older: false);

  Future<void> _loadHistory({required bool older}) async {
    final before = older ? _before : null;
    if (older ? _loadingOlder || before == null : _loadingHistory) return;
    setState(() {
      if (older) {
        _loadingOlder = true;
        _olderError = null;
      } else {
        _loadingHistory = true;
        _historyError = null;
      }
    });
    try {
      final page = await widget.api.history(
        widget.session,
        widget.id,
        before: before,
      );
      if (!mounted || (older && _before != before)) return;
      final items = resultItems(page);
      setState(() {
        // A disjoint latest page starts a new contiguous history window.
        if (!older &&
            _messageIndex.isNotEmpty &&
            items.isNotEmpty &&
            !items.any((row) => _messageIndex.containsKey(row['message_id']))) {
          _messageIndex.clear();
        }
        if (older || _messageIndex.isEmpty) {
          _before = page['next_before_seq'] as String?;
          _olderError = null;
        }
        for (final row in items) {
          if (row['message_id'] case final String id) _messageIndex[id] = row;
        }
        _messages = _messageIndex.values.toList()
          ..sort((a, b) => _sequence(b).compareTo(_sequence(a)));
        _messagePositions = {
          for (final (index, row) in _messages.indexed)
            row['message_id']!: index,
        };
        _historyLoaded = true;
      });
      if (!older && items.isNotEmpty && items.first['seq'] is String) {
        final seq = items.first['seq'] as String;
        unawaited(
          widget.api
              .markRead(widget.session, widget.id, seq)
              .catchError((Object _) {}),
        );
      }
    } on Exception catch (error) {
      if (!mounted) return;
      final message = error is ImApiError ? error.message : '无法加载，请刷新重试。';
      setState(() {
        if (older) {
          _olderError = message;
        } else {
          _historyError = message;
        }
      });
    } finally {
      if (mounted) {
        setState(() {
          if (older) {
            _loadingOlder = false;
          } else {
            _loadingHistory = false;
          }
        });
      }
    }
  }

  BigInt _sequence(JsonObject row) =>
      BigInt.tryParse('${row['seq']}') ?? BigInt.zero;

  Future<void> _send({FileType? pick}) async {
    final message = _composer.text.trim();
    if (!_fixture ||
        _sending ||
        (_pending == null && message.isEmpty && pick == null))
      return;
    setState(() => _sending = true);
    try {
      if (_pending == null && pick != null) {
        final file = await FilePicker.pickFile(type: pick);
        if (file == null || !mounted) return;
        final type = attachmentMediaType(file.name);
        setState(() {
          _uploadKind = type?.startsWith('image/') == true
              ? '图片'
              : type?.startsWith('video/') == true
              ? '视频'
              : '文件';
          _uploadPercent = null;
        });
        final size = await file.length();
        if (size != null && size > maxAttachmentSize)
          throw const ImApiError('PAYLOAD_TOO_LARGE');
        final poster = type?.startsWith('video/') == true
            ? await _videoPoster(file.path)
            : null;
        final bytes = await file.readAsBytes();
        _pending = await widget.api.prepareFixtureAttachment(
          widget.session,
          widget.id,
          bytes,
          file.name,
          poster: poster,
          onProgress: (loaded, total) {
            final percent = loaded * 100 ~/ total;
            if (mounted && _uploadPercent != percent)
              setState(() => _uploadPercent = percent);
          },
        );
      }
      _pending ??= await widget.api.fixtureMessage(
        widget.session,
        widget.id,
        message,
      );
      final body = _pending!;
      final ack = await widget.api.sendFixture(widget.session, body);
      if (!mounted) return;
      if (body['attachment_ids'] == null)
        _ownMessages[stringField(ack, 'message_id')] = message;
      setState(() {
        _pending = null;
        if (body['attachment_ids'] == null) _composer.clear();
      });
      await _refresh();
    } on ImApiError catch (error) {
      if (!mounted) return;
      if (error.status != null && error.status! < 500 && error.status != 429) {
        setState(() => _pending = null);
      } else {
        setState(() {});
      }
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error.message)));
    } on Exception {
      if (mounted) _attachmentNotice('无法读取或上传所选文件。');
    } finally {
      if (mounted)
        setState(() {
          _sending = false;
          _uploadKind = null;
          _uploadPercent = null;
        });
    }
  }

  void _attachmentNotice(String message) {
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }

  Widget _messageTile(JsonObject row) {
    final content = _message(row);
    final attachment = _fixture
        ? FixtureAttachment.fromPayload(content, row['attachment_ids'])
        : null;
    if (attachment != null) {
      return AttachmentMessage(
        key: ValueKey(attachment.id),
        attachment: attachment,
        api: widget.api,
        session: widget.session,
        inlinePlayback: _inlinePlayback,
      );
    }
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 2),
      title: Text(content.startsWith(attachmentMarker) ? '附件详情不可用' : content),
      subtitle: Text(
        '${row['sender_user_id'] ?? ''}',
        style: const TextStyle(color: _muted),
      ),
    );
  }

  Widget _historyList() {
    if (!_historyLoaded) {
      return SliverToBoxAdapter(
        child: _historyError == null
            ? const LinearProgressIndicator()
            : _Status(_historyError!, error: true),
      );
    }
    if (_messages.isEmpty) {
      return const SliverToBoxAdapter(child: Text('暂无消息'));
    }
    return SliverList.builder(
      itemCount: _messages.length + (_before != null ? 1 : 0),
      findChildIndexCallback: (key) =>
          key is ValueKey ? _messagePositions[key.value] : null,
      itemBuilder: (context, index) {
        if (index == _messages.length) {
          return Column(
            children: [
              if (_olderError case final error?) _Status(error, error: true),
              if (_loadingOlder)
                const LinearProgressIndicator()
              else
                TextButton(
                  onPressed: () => _loadHistory(older: true),
                  child: Text(_olderError == null ? '加载更早消息' : '重试加载更早消息'),
                ),
            ],
          );
        }
        final row = _messages[index];
        return Column(
          key: ValueKey(row['message_id']),
          children: [_messageTile(row), const Divider(height: 1)],
        );
      },
    );
  }

  String _message(JsonObject row) {
    switch (row['content_state']) {
      case 'RECALLED':
        return '消息已撤回';
      case 'KEY_UNAVAILABLE':
        return '此设备无法读取历史消息';
    }
    if (_fixture) {
      final own = _ownMessages[row['message_id']];
      if (own != null) return own;
      final envelope = row['envelope'];
      if (envelope is JsonObject && envelope['ciphertext'] is String) {
        try {
          return utf8.decode(base64Decode(envelope['ciphertext'] as String));
        } on FormatException {
          return '此联调消息无法读取';
        }
      }
    }
    return '当前版本无法读取此消息';
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: Text(widget.title, overflow: TextOverflow.ellipsis),
      actions: [
        IconButton(
          tooltip: '刷新消息',
          onPressed: _refresh,
          icon: const Icon(Icons.refresh),
        ),
      ],
    ),
    body: Column(
      children: [
        Expanded(
          child: NotificationListener<ScrollEndNotification>(
            onNotification: (event) {
              if (event.depth == 0 &&
                  event.metrics.pixels > 0 &&
                  event.metrics.extentAfter < 180 &&
                  _olderError == null) {
                scheduleMicrotask(() {
                  if (mounted) unawaited(_loadHistory(older: true));
                });
              }
              return false;
            },
            child: RefreshIndicator(
              onRefresh: _refresh,
              child: CustomScrollView(
                reverse: true,
                physics: const AlwaysScrollableScrollPhysics(),
                slivers: [
                  SliverPadding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 20,
                      vertical: 12,
                    ),
                    sliver: _historyList(),
                  ),
                  if (_fixture)
                    const SliverPadding(
                      padding: EdgeInsets.fromLTRB(20, 20, 20, 0),
                      sliver: SliverToBoxAdapter(child: _FixtureNotice()),
                    ),
                ],
              ),
            ),
          ),
        ),
        if (_historyLoaded && _historyError != null)
          _Status(_historyError!, error: true),
        if (_uploadKind case final kind?)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  _uploadPercent == null
                      ? '准备上传$kind…'
                      : _uploadPercent == 100
                      ? '正在确认$kind…'
                      : '上传$kind $_uploadPercent%',
                ),
                LinearProgressIndicator(
                  value: _uploadPercent == null ? null : _uploadPercent! / 100,
                  color: kind == '文件'
                      ? Theme.of(context).colorScheme.onSurfaceVariant
                      : _accent,
                ),
              ],
            ),
          ),
        if (_fixture && !widget.group)
          SafeArea(
            top: false,
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Row(
                children: [
                  PopupMenuButton<FileType>(
                    tooltip: '添加媒体或文件',
                    enabled: !_sending && _pending == null,
                    icon: const Icon(Icons.attach_file),
                    onSelected: (type) => _send(pick: type),
                    itemBuilder: (context) => const [
                      PopupMenuItem(value: FileType.image, child: Text('图片')),
                      PopupMenuItem(value: FileType.video, child: Text('视频')),
                      PopupMenuItem(value: FileType.any, child: Text('文件')),
                    ],
                  ),
                  Expanded(
                    child: TextField(
                      controller: _composer,
                      enabled: !_sending && _pending == null,
                      maxLength: 2000,
                      decoration: const InputDecoration(
                        labelText: '联调消息',
                        counterText: '',
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: _sending ? null : () => _send(),
                    child: Text(
                      _sending
                          ? '发送中…'
                          : _pending != null
                          ? '重试'
                          : '发送',
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    ),
  );
}
