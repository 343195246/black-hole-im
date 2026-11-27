import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';

import 'api/im_api.dart';
import 'api/fixture_attachment.dart';
import 'api/realtime.dart';
import 'attachment_message.dart';
import 'user_profile.dart';
import 'voice_message.dart';

part 'group_management.dart';
part 'report_dialog.dart';
part 'recovery_dialog.dart';

const _ground = Color(0xfffbf7f8);
const _ink = Color(0xff111827);
const _muted = Color(0xff5f6672);
const _border = Color(0xffe5e7eb);
const _accent = Color(0xffb8336a);
const _accentSoft = Color(0xfffdf2f7);
const _accentInk = Color(0xff6b1d3e);
const _videoPosterChannel = MethodChannel('blackhole/video-poster');
const _localStateChannel = MethodChannel('blackhole/local-state');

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
        api: ImApi(
          baseUri: Uri.parse(address),
          allowFixture: fixture,
          enableRealtime: true,
          enableOfflineCache: fixture,
          localState: fixture
              ? () async {
                  final path = await _localStateChannel.invokeMethod<String>(
                    'directory',
                  );
                  if (path == null)
                    throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
                  return Directory(path);
                }
              : null,
        ),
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
  late bool _restoringSession = widget.api?.supportsOfflineCache == true;

  @override
  void initState() {
    super.initState();
    if (_restoringSession) unawaited(_restoreSession());
  }

  Future<void> _restoreSession() async {
    final saved = await widget.api!.restoreSession();
    if (mounted)
      setState(() {
        _session = saved;
        _restoringSession = false;
      });
  }

  Future<void> _useSession(Session session) async {
    await widget.api?.rememberSession(session);
    if (mounted) setState(() => _session = session);
  }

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
        dividerTheme: const DividerThemeData(color: _border, thickness: 1),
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
          : _restoringSession
          ? const Scaffold(body: Center(child: CircularProgressIndicator()))
          : session == null
          ? _AuthScreen(
              api: api,
              onSession: (value) => unawaited(_useSession(value)),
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
                  unawaited(_useSession(session.withStatus(value)));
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
                    if (!_register && widget.api.allowFixture)
                      TextButton(
                        onPressed: _busy
                            ? null
                            : () => _openRecovery(
                                context,
                                widget.api,
                                prefilledPhone: _phoneAccount(
                                  _loginPrefix,
                                  _loginPhone.text,
                                ),
                              ),
                        child: const Text('忘记密码'),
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

enum _ChatFilter {
  all('全部'),
  unread('未读'),
  direct('单聊'),
  group('群聊'),
  channel('频道');

  const _ChatFilter(this.label);
  final String label;
}

class _InboxState extends State<_Inbox> with WidgetsBindingObserver {
  int _tab = 0;
  late Future<JsonObject> _rows = _load();
  final _query = TextEditingController();
  final _chatSearch = TextEditingController();
  _ChatFilter _chatFilter = _ChatFilter.all;
  Future<JsonObject>? _results;
  late Future<JsonObject> _requests;
  late Future<JsonObject> _outgoingRequests;
  bool _loadingMoreRows = false;
  bool _creatingGroup = false;
  int _listGeneration = 0;
  RealtimeSession? _realtime;
  StreamSubscription<RealtimeUpdate>? _realtimeSubscription;
  Timer? _realtimeRefresh;

  ImApi get api => widget.api;
  Session get session => widget.session;

  @override
  void initState() {
    super.initState();
    if (!api.enableRealtime) return;
    WidgetsBinding.instance.addObserver(this);
    final realtime = RealtimeSession(api, session);
    _realtime = realtime;
    _realtimeSubscription = realtime.updates.listen(_onRealtimeUpdate);
    final state = WidgetsBinding.instance.lifecycleState;
    realtime.setForeground(state == null || state == AppLifecycleState.resumed);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) =>
      _realtime?.setForeground(state == AppLifecycleState.resumed);

  void _onRealtimeUpdate(RealtimeUpdate update) {
    if (update.event == 'session.unavailable') {
      final message = update.data['message'];
      if (message is String) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(message)));
      }
      Navigator.of(context).popUntil((route) => route.isFirst);
      widget.onLogout();
      return;
    }
    final relevant =
        update.event == 'snapshot' ||
        switch (_tab) {
          0 =>
            update.event.startsWith('message.') ||
                update.event == 'conversation.updated',
          1 => const {
            'friend_request.updated',
            'contact.updated',
            'block.updated',
          }.contains(update.event),
          _ => update.event == 'device.updated',
        };
    if (!relevant || _realtimeRefresh != null) return;
    _realtimeRefresh = Timer(const Duration(milliseconds: 350), () {
      _realtimeRefresh = null;
      if (mounted) unawaited(_reload());
    });
  }

  Future<JsonObject> _load() => switch (_tab) {
    0 => _loadConversations(++_listGeneration),
    1 => api.contacts(session),
    _ => api.devices(session),
  };

  Future<JsonObject> _loadConversations(int generation) async {
    final saved = await api.cachedConversations(session);
    if (saved == null || resultItems(saved).isEmpty)
      return api.conversations(session);
    unawaited(
      api.conversations(session).then((online) {
        if (mounted && _tab == 0 && generation == _listGeneration) {
          setState(() => _rows = Future.value(online));
        }
      }, onError: (Object _) {}),
    );
    return saved;
  }

  void _selectTab(int index) {
    if (index == _tab) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _tab = index;
      _rows = _load();
      if (index == 1) _loadFriendRequests();
    });
  }

  Future<void> _reload() async {
    final future = _load();
    setState(() {
      _rows = future;
      if (_tab == 1) _loadFriendRequests();
    });
    try {
      await future;
    } on ImApiError {
      // The inline result shows the error.
    }
  }

  void _loadFriendRequests() {
    _requests = api.requests(session);
    _outgoingRequests = api.requests(session, outgoing: true);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _realtimeRefresh?.cancel();
    unawaited(_realtimeSubscription?.cancel());
    _realtime?.close();
    _query.dispose();
    _chatSearch.dispose();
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

  Future<void> _chat(
    String id,
    String title, {
    bool group = false,
    String? peer,
    String encryptionMode = 'E2EE',
    JsonObject? room,
  }) async {
    FocusScope.of(context).unfocus();
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => _Conversation(
          api: api,
          session: session,
          id: id,
          title: title,
          group: group,
          room: room,
          peer: peer,
          encryptionMode: encryptionMode,
          realtime: _realtime?.updates,
          recordHistory: _realtime?.recordHistory,
        ),
      ),
    );
    if (mounted) await _reload();
  }

  String _profileLabel(JsonObject row) => _usernameLabel(
    row['display_name'],
    fallback: _usernameLabel(row['username']),
  );

  Future<void> _openContactChat(JsonObject row, String mode) =>
      _action(() async {
        final user = stringField(row, 'user_id');
        final id = await api.openDirect(session, user, encryptionMode: mode);
        if (mounted) {
          await _chat(id, _profileLabel(row), peer: user, encryptionMode: mode);
        }
      }, '会话已更新');

  Future<void> _openProfile([String? user]) => Navigator.of(context).push<void>(
    MaterialPageRoute(
      builder: (_) => UserProfilePage(api: api, session: session, user: user),
    ),
  );

  Future<void> _openGroup(String id, {bool channel = false}) async {
    FocusScope.of(context).unfocus();
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => _GroupDetails(
          api: api,
          session: session,
          id: id,
          channel: channel,
          updates: _realtime?.updates,
          openConversation: (room) {
            Navigator.of(context).pop();
            final channel = room['type'] == 'CHANNEL';
            unawaited(
              _chat(
                stringField(room, 'conversation_id'),
                '${room['topic_title'] ?? room['name']}',
                group: true,
                encryptionMode: 'CLOUD',
                room: {
                  ...room,
                  'can_send':
                      room['role'] != 'MEMBER' ||
                      !channel && room['members_can_send'] == true,
                },
              ),
            );
          },
        ),
      ),
    );
    if (mounted) await _reload();
  }

  Future<void> _createGroup({bool channel = false}) async {
    if (_creatingGroup) return;
    final draft = await showDialog<(String, String)>(
      context: context,
      builder: (_) => _CreateGroupDialog(channel: channel),
    );
    if (!mounted || draft == null) return;
    setState(() => _creatingGroup = true);
    try {
      final group = await api.createGroup(
        session,
        draft.$1,
        draft.$2,
        type: channel ? 'CHANNEL' : 'GROUP',
      );
      if (mounted) {
        await _openGroup(stringField(group, 'group_id'), channel: channel);
      }
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    } finally {
      if (mounted) setState(() => _creatingGroup = false);
    }
  }

  Future<void> _joinRoom() async {
    final source = await _roomText(context, '查找或加入', hint: '@公开名称或邀请链接');
    if (!mounted || source == null || source.trim().isEmpty) return;
    final query = source.trim();
    final token = RegExp(r'^(?:blackhole://invite/)?([\w-]{32})$')
        .firstMatch(query)?[1];
    try {
      final JsonObject? room = token != null
          ? await api.previewRoomLink(session, token)
          : resultItems(await api.discoverRooms(session, query)).firstOrNull;
      if (!mounted) return;
      if (room == null) {
        ScaffoldMessenger.of(context)
            .showSnackBar(const SnackBar(content: Text('未找到公开会话')));
        return;
      }
      final join = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text('${room['name']}'),
          content: Text(
            [
                  room['description'],
                  room['full_history'] == true ? '加入后可查看历史消息' : '加入后可查看新消息',
                ]
                .whereType<String>()
                .where((value) => value.isNotEmpty)
                .join('\n\n'),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(room['type'] == 'CHANNEL' ? '订阅' : '加入'),
            ),
          ],
        ),
      );
      if (join != true || !mounted) return;
      final result = await api.joinRoom(
        session,
        group: stringField(room, 'group_id'),
        token: token,
      );
      if (result['pending'] == true) {
        if (mounted)
          ScaffoldMessenger.of(context)
              .showSnackBar(const SnackBar(content: Text('申请已提交，等待管理员审批')));
        return;
      }
      if (mounted) {
        await _openGroup(
          stringField(room, 'group_id'),
          channel: room['type'] == 'CHANNEL',
        );
      }
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  Future<void> _openGroupInvites() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => _GroupInvites(
          api: api,
          session: session,
          updates: _realtime?.updates,
        ),
      ),
    );
    if (mounted) await _reload();
  }

  Future<void> _contactAction(String user, String operation) async {
    final confirmed = await _confirmOperation(context, operation);
    if (!confirmed || !mounted) return;
    await _action(
      () => operation == '移除好友'
          ? api.removeContact(session, user)
          : api.setBlocked(session, user, true),
      '已${operation}',
    );
  }

  Future<void> _loadMoreRows(JsonObject current) async {
    final token = current['next_page_token'];
    if (_loadingMoreRows || token is! String || token.isEmpty) return;
    final source = _rows;
    setState(() => _loadingMoreRows = true);
    try {
      final tail = await api.conversations(session, page: token);
      if (!mounted || _tab != 0 || !identical(source, _rows)) return;
      final rows = {
        for (final row in [...resultItems(current), ...resultItems(tail)])
          row['conversation_id']: row,
      };
      setState(() {
        _rows = Future.value({...tail, 'items': rows.values.toList()});
      });
    } on ImApiError catch (error) {
      if (mounted && _tab == 0 && identical(source, _rows)) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
      }
    } finally {
      if (mounted) setState(() => _loadingMoreRows = false);
    }
  }

  Iterable<JsonObject> _filterChats(Iterable<JsonObject> rows) {
    final query = _chatSearch.text.trim().toLowerCase().replaceFirst(
      RegExp(r'^@'),
      '',
    );
    final matching = rows.where((row) {
      if (!_conversationTitle(row).toLowerCase().contains(query)) return false;
      return switch (_chatFilter) {
        _ChatFilter.all => true,
        _ChatFilter.unread => (row['unread_count'] as num? ?? 0) > 0,
        _ChatFilter.direct => row['type'] == 'DIRECT',
        _ChatFilter.group => row['type'] == 'GROUP',
        _ChatFilter.channel => row['type'] == 'CHANNEL',
      };
    });
    return [
      ...matching.where((row) => row['pinned'] == true),
      ...matching.where((row) => row['pinned'] != true),
    ];
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: Colors.white,
    appBar: AppBar(
      centerTitle: false,
      title: Row(
        children: [
          const Icon(Icons.trip_origin, color: _accent, size: 22),
          const SizedBox(width: 8),
          Text(['会话', '联系人', '设置'][_tab]),
        ],
      ),
      actions: [
        if (_tab == 0) ...[
          IconButton(
            tooltip: '群邀请',
            onPressed: _openGroupInvites,
            icon: const Icon(Icons.mail_outline),
          ),
          IconButton(
            tooltip: '新建群聊',
            onPressed: _creatingGroup ? null : _createGroup,
            icon: const Icon(Icons.group_add_outlined),
          ),
          IconButton(
            tooltip: '发起会话',
            onPressed: () => _selectTab(1),
            icon: const Icon(Icons.edit_outlined),
          ),
          PopupMenuButton<String>(
            tooltip: '群组和频道',
            onSelected: (value) =>
                value == 'channel' ? _createGroup(channel: true) : _joinRoom(),
            itemBuilder: (_) => const [
              PopupMenuItem(value: 'channel', child: Text('新建频道')),
              PopupMenuItem(value: 'join', child: Text('查找或加入')),
            ],
          ),
        ],
      ],
    ),
    body: RefreshIndicator(
      onRefresh: _reload,
      child: ListView(
        key: PageStorageKey('inbox-$_tab'),
        physics: const AlwaysScrollableScrollPhysics(),
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
        children: [
          if (api.allowFixture) const _FixtureNotice(),
          if (_tab == 0) ...[
            TextField(
              controller: _chatSearch,
              textInputAction: TextInputAction.search,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(
                hintText: '搜索会话名称',
                prefixIcon: const Icon(Icons.search),
                suffixIcon: _chatSearch.text.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清空会话搜索',
                        onPressed: () => setState(_chatSearch.clear),
                        icon: const Icon(Icons.close),
                      ),
                fillColor: _ground,
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Wrap(
                spacing: 8,
                children: [
                  for (final filter in _ChatFilter.values)
                    ChoiceChip(
                      label: Text(filter.label),
                      showCheckmark: false,
                      side: const BorderSide(color: _border),
                      shape: const StadiumBorder(),
                      selected: _chatFilter == filter,
                      selectedColor: _accentSoft,
                      onSelected: (_) => setState(() => _chatFilter = filter),
                    ),
                ],
              ),
            ),
          ],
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
                  title: Text(_profileLabel(row)),
                  onTap: () => _openProfile(stringField(row, 'user_id')),
                  trailing: TextButton(
                    onPressed: () => _action(
                      () => api.invite(session, stringField(row, 'user_id')),
                      '申请已提交',
                    ),
                    child: const Text('添加'),
                  ),
                ),
              ),
            const SizedBox(height: 8),
            ExpansionTile(
              key: const PageStorageKey('friend-requests'),
              title: const Text('好友申请'),
              tilePadding: const EdgeInsets.symmetric(horizontal: 8),
              childrenPadding: const EdgeInsets.symmetric(horizontal: 8),
              expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const Text(
                  '收到的申请',
                  style: TextStyle(fontWeight: FontWeight.w700),
                ),
                _Rows(
                  rows: _requests,
                  empty: '暂无待处理申请',
                  builder: (row) => ListTile(
                    title: Text(_usernameLabel(row['sender_username'])),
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
                const Text(
                  '发出的待处理申请',
                  style: TextStyle(fontWeight: FontWeight.w700),
                ),
                _Rows(
                  rows: _outgoingRequests,
                  empty: '暂无发出的待处理申请',
                  footer: (page) => page['next_page_token'] is String
                      ? TextButton(
                          onPressed: () {
                            final token = stringField(page, 'next_page_token');
                            setState(() {
                              _outgoingRequests = api.requests(
                                session,
                                page: token,
                                outgoing: true,
                              );
                            });
                          },
                          child: const Text('下一页'),
                        )
                      : const SizedBox.shrink(),
                  builder: (row) => ListTile(
                    title: Text(_usernameLabel(row['target_username'])),
                    trailing: TextButton(
                      onPressed: () => _action(
                        () => api.cancelRequest(
                          session,
                          stringField(row, 'request_id'),
                        ),
                        '已取消申请',
                      ),
                      child: const Text('取消申请'),
                    ),
                  ),
                ),
              ],
            ),
          ],
          if (_tab == 2) ...[
            _settingsTile(Icons.person_outline, '个人资料', () => _openProfile()),
            if (api.supportsOfflineCache)
              _settingsTile(Icons.storage_outlined, '清理媒体缓存', () {
                unawaited(
                  _action(() => api.clearMediaCache(session), '已清理媒体缓存'),
                );
              }),
            _settingsTile(Icons.block_outlined, '黑名单', () {
              Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => _BlockedUsers(
                    api: api,
                    session: session,
                    updates: _realtime?.updates,
                  ),
                ),
              );
            }),
            _settingsTile(
              Icons.receipt_long_outlined,
              '查询举报',
              () => _lookupReport(context, api, session),
            ),
            if (api.allowFixture) ...[
              _settingsTile(
                Icons.email_outlined,
                '绑定恢复邮箱',
                () => _openRecovery(context, api, session: session),
              ),
              _settingsTile(
                Icons.key_outlined,
                '生成或更换恢复码',
                () => _openRecoveryCode(context, api, session),
              ),
            ],
            const Divider(height: 20),
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Text(
                '登录设备',
                style: TextStyle(fontWeight: FontWeight.w700),
              ),
            ),
          ],
          _Rows(
            key: ValueKey(_tab),
            rows: _rows,
            transform: _tab == 0 ? _filterChats : null,
            footer: _tab == 0
                ? (page) => page['next_page_token'] is String
                      ? TextButton(
                          onPressed: _loadingMoreRows
                              ? null
                              : () => _loadMoreRows(page),
                          child: Text(_loadingMoreRows ? '正在加载…' : '加载更多'),
                        )
                      : const SizedBox.shrink()
                : null,
            empty: [
              _chatFilter != _ChatFilter.all ||
                      _chatSearch.text.trim().isNotEmpty
                  ? '当前列表没有匹配的会话'
                  : '暂无会话，可从联系人发起聊天',
              '暂无联系人',
              '暂无设备记录',
            ][_tab],
            builder: (row) {
              switch (_tab) {
                case 0:
                  final id = stringField(row, 'conversation_id');
                  final groupId = row['group_id'];
                  final isGroup = groupId is String;
                  final title = _conversationTitle(row);
                  final unread = (row['unread_count'] as num? ?? 0).toInt();
                  return ListTile(
                    contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                    leading: _ChatAvatar(
                      title,
                      group: isGroup,
                      channel: row['type'] == 'CHANNEL',
                    ),
                    title: Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontWeight: unread > 0
                            ? FontWeight.w700
                            : FontWeight.w500,
                      ),
                    ),
                    subtitle: Text(
                      [
                        if (row['type'] == 'CHANNEL')
                          '频道'
                        else if (isGroup)
                          '群聊'
                        else if (row['encryption_mode'] == 'CLOUD')
                          '云聊天'
                        else
                          '秘密聊天（联调）',
                        if (row['pinned'] == true) '已置顶',
                        if (row['muted'] == true) '免打扰',
                      ].join(' · '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (unread > 0)
                          Semantics(
                            label: '$unread 条未读',
                            excludeSemantics: true,
                            child: Container(
                              constraints: const BoxConstraints(minWidth: 24),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                                vertical: 3,
                              ),
                              decoration: BoxDecoration(
                                color: row['muted'] == true ? _ground : _accent,
                                borderRadius: BorderRadius.circular(16),
                              ),
                              child: Text(
                                unread > 99 ? '99+' : '$unread',
                                textAlign: TextAlign.center,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: row['muted'] == true
                                      ? _muted
                                      : Colors.white,
                                ),
                              ),
                            ),
                          ),
                        PopupMenuButton<String>(
                          tooltip: '会话设置',
                          onSelected: (value) => _action(() async {
                            await api.updateConversationSettings(
                              session,
                              id,
                              pinned: value == 'pin'
                                  ? row['pinned'] != true
                                  : null,
                              muted: value == 'mute'
                                  ? row['muted'] != true
                                  : null,
                            );
                          }, '会话设置已更新'),
                          itemBuilder: (_) => [
                            PopupMenuItem(
                              value: 'pin',
                              child: Text(
                                row['pinned'] == true ? '取消置顶' : '置顶',
                              ),
                            ),
                            PopupMenuItem(
                              value: 'mute',
                              child: Text(
                                row['muted'] == true ? '关闭免打扰' : '开启免打扰',
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                    onTap:
                        groupId is String && row['encryption_mode'] != 'CLOUD'
                        ? () => _openGroup(groupId)
                        : () => _chat(
                            id,
                            title,
                            group: isGroup,
                            room: isGroup ? row : null,
                            peer: row['peer_user_id'] as String?,
                            encryptionMode:
                                row['encryption_mode'] as String? ?? 'E2EE',
                          ),
                  );
                case 1:
                  final user = stringField(row, 'user_id');
                  return ListTile(
                    leading: _ChatAvatar(_profileLabel(row)),
                    title: Text(_profileLabel(row)),
                    trailing: PopupMenuButton<String>(
                      tooltip: '联系人操作',
                      onSelected: (operation) => switch (operation) {
                        '资料' => _openProfile(user),
                        '秘密聊天' => _openContactChat(row, 'E2EE'),
                        '举报用户' => _openReport(
                          context,
                          api,
                          session,
                          'USER',
                          user,
                        ),
                        _ => _contactAction(user, operation),
                      },
                      itemBuilder: (_) => const [
                        PopupMenuItem(value: '资料', child: Text('查看资料')),
                        PopupMenuItem(value: '秘密聊天', child: Text('打开秘密聊天（联调）')),
                        PopupMenuItem(value: '移除好友', child: Text('移除好友')),
                        PopupMenuItem(value: '拉黑', child: Text('拉黑')),
                        PopupMenuItem(value: '举报用户', child: Text('举报用户')),
                      ],
                    ),
                    onTap: () => _openContactChat(row, 'CLOUD'),
                  );
                default:
                  final id = stringField(row, 'device_id');
                  final here = id == session.deviceId;
                  return ListTile(
                    leading: const Icon(Icons.devices_outlined),
                    title: Text(
                      _usernameLabel(row['device_name'], fallback: id),
                    ),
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
                                  content: Text(
                                    _usernameLabel(
                                      row['device_name'],
                                      fallback: id,
                                    ),
                                  ),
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
      onDestinationSelected: _selectTab,
      destinations: const [
        NavigationDestination(
          icon: Icon(Icons.chat_bubble_outline),
          selectedIcon: Icon(Icons.chat_bubble, color: _accentInk),
          label: '会话',
        ),
        NavigationDestination(
          icon: Icon(Icons.people_outline),
          selectedIcon: Icon(Icons.people, color: _accentInk),
          label: '联系人',
        ),
        NavigationDestination(
          icon: Icon(Icons.settings_outlined),
          selectedIcon: Icon(Icons.settings, color: _accentInk),
          label: '设置',
        ),
      ],
    ),
  );

  Widget _settingsTile(IconData icon, String title, VoidCallback onTap) =>
      ListTile(
        leading: Icon(icon),
        title: Text(title),
        trailing: const Icon(Icons.chevron_right),
        onTap: onTap,
      );

  void _search() {
    final query = _query.text.trim();
    if (query.isNotEmpty) {
      setState(() {
        _results = api.searchUser(session, query);
      });
    }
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

class _BlockedUsers extends StatefulWidget {
  const _BlockedUsers({required this.api, required this.session, this.updates});

  final ImApi api;
  final Session session;
  final Stream<RealtimeUpdate>? updates;

  @override
  State<_BlockedUsers> createState() => _BlockedUsersState();
}

class _BlockedUsersState extends State<_BlockedUsers> {
  late Future<JsonObject> _rows = _load();
  StreamSubscription<RealtimeUpdate>? _subscription;
  bool _loadingMore = false;

  Future<JsonObject> _load({String? page}) =>
      widget.api.blocks(widget.session, page: page);

  @override
  void initState() {
    super.initState();
    _subscription = widget.updates?.listen((update) {
      if (update.event == 'snapshot' || update.event == 'block.updated') {
        unawaited(_refresh());
      }
    });
  }

  @override
  void dispose() {
    unawaited(_subscription?.cancel());
    super.dispose();
  }

  Future<void> _refresh() async {
    final future = _load();
    setState(() => _rows = future);
    try {
      await future;
    } on ImApiError {
      // The list shows the error inline.
    }
  }

  Future<void> _loadMore(JsonObject data, String token) async {
    final source = _rows;
    setState(() => _loadingMore = true);
    try {
      final next = await _load(page: token);
      if (!mounted || !identical(source, _rows)) return;
      final rows = {
        for (final row in [...resultItems(data), ...resultItems(next)])
          row['user_id']: row,
      };
      setState(
        () => _rows = Future.value({...next, 'items': rows.values.toList()}),
      );
    } on ImApiError catch (error) {
      if (mounted && identical(source, _rows)) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
      }
    } finally {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  Future<void> _unblock(JsonObject row) async {
    if (!await _confirmOperation(context, '解除拉黑') || !mounted) return;
    try {
      await widget.api.setBlocked(
        widget.session,
        stringField(row, 'user_id'),
        false,
      );
      if (mounted) await _refresh();
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('黑名单')),
    backgroundColor: Colors.white,
    body: RefreshIndicator(
      onRefresh: _refresh,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.all(16),
        children: [
          _Rows(
            rows: _rows,
            empty: '暂无拉黑的用户',
            footer: (page) => switch (page['next_page_token']) {
              final String token when token.isNotEmpty => TextButton(
                onPressed: _loadingMore ? null : () => _loadMore(page, token),
                child: Text(_loadingMore ? '正在加载…' : '加载更多'),
              ),
              _ => const SizedBox.shrink(),
            },
            builder: (row) {
              final username = _usernameLabel(row['username']);
              return ListTile(
                leading: _ChatAvatar(username),
                title: Text(username),
                trailing: TextButton(
                  onPressed: () => _unblock(row),
                  child: const Text('解除拉黑'),
                ),
              );
            },
          ),
        ],
      ),
    ),
  );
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

String _usernameLabel(Object? value, {String fallback = '用户名暂不可用'}) =>
    value is String && value.isNotEmpty ? value : fallback;

String _conversationTitle(JsonObject row) =>
    row['type'] == 'GROUP' || row['type'] == 'CHANNEL'
    ? _usernameLabel(row['group_name'], fallback: '群聊')
    : _usernameLabel(
        row['peer_username'],
        fallback: _usernameLabel(row['title'], fallback: '单聊'),
      );

class _ChatAvatar extends StatelessWidget {
  const _ChatAvatar(
    this.title, {
    this.group = false,
    this.channel = false,
    this.radius = 20,
  });

  final String title;
  final bool group;
  final bool channel;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final label = title.trim();
    return ExcludeSemantics(
      child: CircleAvatar(
        radius: radius,
        backgroundColor: group
            ? const Color(0xffeeeaf5)
            : const Color(0xfff8e6ee),
        foregroundColor: group ? const Color(0xff584474) : _accentInk,
        child: channel
            ? const Icon(Icons.campaign_outlined, size: 18)
            : group
            ? const Icon(Icons.group_outlined, size: 18)
            : Text(
                label.isEmpty
                    ? '·'
                    : String.fromCharCode(label.runes.first).toUpperCase(),
                maxLines: 1,
              ),
      ),
    );
  }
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
    this.footer,
    this.transform,
  });
  final Future<JsonObject> rows;
  final String empty;
  final Widget Function(JsonObject) builder;
  final Widget Function(JsonObject)? footer;
  final Iterable<JsonObject> Function(Iterable<JsonObject>)? transform;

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
      if (data == null) return const SizedBox.shrink();
      final raw = data['items'];
      final items = raw is List
          ? raw.whereType<JsonObject>()
          : const <JsonObject>[];
      final visible = (transform?.call(items) ?? items).toList();
      return Column(
        children: [
          if (visible.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 24),
              child: Text(
                empty,
                textAlign: TextAlign.center,
                style: const TextStyle(color: _muted),
              ),
            ),
          for (final row in visible) ...[
            builder(row),
            const Divider(height: 1),
          ],
          if (footer != null) footer!(data),
        ],
      );
    },
  );
}

Future<bool> _confirmOperation(BuildContext context, String operation) async =>
    await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text('确认${operation}？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog, false),
            child: const Text('取消'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(dialog, true),
            child: const Text('确认'),
          ),
        ],
      ),
    ) ??
    false;

class _Conversation extends StatefulWidget {
  const _Conversation({
    required this.api,
    required this.session,
    required this.id,
    required this.title,
    required this.group,
    required this.encryptionMode,
    this.room,
    this.peer,
    this.realtime,
    this.recordHistory,
  });
  final ImApi api;
  final Session session;
  final String id;
  final String title;
  final bool group;
  final String encryptionMode;
  final JsonObject? room;
  final String? peer;
  final Stream<RealtimeUpdate>? realtime;
  final void Function(List<JsonObject>)? recordHistory;

  @override
  State<_Conversation> createState() => _ConversationState();
}

class _ConversationState extends State<_Conversation>
    with WidgetsBindingObserver {
  final _composer = TextEditingController();
  late JsonObject? _room = widget.room;
  JsonObject? _reply;
  bool get _channel => _room?['type'] == 'CHANNEL';
  bool get _manager => const {'OWNER', 'ADMIN'}.contains(_room?['role']);
  bool get _canSend => !widget.group || _room?['can_send'] == true;
  String? get _groupId => _room?['group_id'] as String?;
  String? get _topicId => widget.room?['topic_id'] as String?;
  String? get _discussionPost => widget.room?['reply_to'] as String?;
  String? get _draftScope => _topicId ?? _discussionPost;
  final _historyScroll = ScrollController();
  final _ownMessages = <String, String>{};
  final _inlinePlayback = InlineVideoPlayback();
  final _voicePlayback = ValueNotifier<Object?>(null);
  final _messageIndex = <String, JsonObject>{};
  final _messageChanges = <String, JsonObject?>{};
  bool _changingMessage = false;
  bool _snapshotPending = false;
  StreamSubscription<RealtimeUpdate>? _realtimeSubscription;
  Timer? _readTimer;
  BigInt _peerReadThrough = BigInt.zero;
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
  bool _showLatest = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _realtimeSubscription = widget.realtime?.listen(_onRealtimeUpdate);
    _fixture = widget.api.hasCachedSession(widget.session);
    unawaited(_refresh());
    if (widget.api.allowFixture) unawaited(_checkFixture());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _inlinePlayback.setForeground(state == AppLifecycleState.resumed);
    if (state == AppLifecycleState.paused) _voicePlayback.value = null;
  }

  @override
  void didChangeMetrics() => _inlinePlayback.viewportChanged();

  Future<void> _checkFixture() async {
    try {
      if (!_fixture) await widget.api.requireFixtureServer();
      final draft = await widget.api.pendingFixtureMessage(
        widget.session,
        widget.id,
        scope: _draftScope,
      );
      if (mounted) {
        setState(() {
          _pending = draft;
          if (draft != null && draft['attachment_ids'] == null) {
            _composer.text = widget.api.fixtureDraftText(draft);
          }
          _fixture = true;
        });
      }
    } on ImApiError {
      // Sending requires an explicitly configured fixture server.
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_realtimeSubscription?.cancel());
    _readTimer?.cancel();
    _inlinePlayback.dispose();
    _voicePlayback.dispose();
    _composer.dispose();
    _historyScroll.dispose();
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
      if (!older &&
          !_historyLoaded &&
          widget.encryptionMode == 'CLOUD' &&
          _topicId == null &&
          _discussionPost == null) {
        final cached = await widget.api.cachedHistory(
          widget.session,
          widget.id,
        );
        if (!mounted) return;
        if (cached != null && _messageIndex.isEmpty && !_snapshotPending) {
          final rows = resultItems(cached);
          setState(() {
            for (final row in rows) {
              final id = row['message_id'] as String;
              if (!_messageChanges.containsKey(id)) _messageIndex[id] = row;
            }
            _rebuildMessageList();
            _historyLoaded = true;
          });
        }
      }
      final page = await widget.api.history(
        widget.session,
        widget.id,
        before: before,
        topicId: _topicId,
        replyTo: _discussionPost,
      );
      if (!mounted || (older && _before != before)) return;
      final items = resultItems(page);
      widget.recordHistory?.call(items);
      setState(() {
        if (!older && items.isEmpty) _messageIndex.clear();
        // A disjoint latest page starts a new contiguous history window.
        if (!older &&
            _historyLoaded &&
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
          if (row['message_id'] case final String id) {
            final message = _messageChanges.containsKey(id)
                ? _messageChanges[id]
                : row;
            if (message != null) _messageIndex[id] = message;
          }
        }
        _rebuildMessageList();
        _historyLoaded = true;
      });
      if (!older &&
          _topicId == null &&
          _discussionPost == null &&
          items.isNotEmpty &&
          items.first['seq'] is String) {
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
        if (!older &&
            error is ImApiError &&
            (error.status == 403 || error.status == 404)) {
          _messageIndex.clear();
          _rebuildMessageList();
        }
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
        if (_snapshotPending && !_loadingHistory && !_loadingOlder) {
          _reloadSnapshotHistory();
        }
      }
    }
  }

  void _reloadSnapshotHistory() {
    if (_loadingHistory || _loadingOlder) {
      _snapshotPending = true;
      return;
    }
    _snapshotPending = false;
    setState(() {
      _messageIndex.clear();
      _before = null;
      _historyLoaded = false;
      _rebuildMessageList();
    });
    unawaited(_refresh());
  }

  void _onRealtimeUpdate(RealtimeUpdate update) {
    if (update.event == 'snapshot') {
      _reloadSnapshotHistory();
      if (_groupId != null) unawaited(_refreshRoom());
      return;
    }
    final data = update.data;
    if (update.event == 'group.updated' &&
        _groupId != null &&
        data['group_id'] == _groupId) {
      if (data['visible'] == false) {
        setState(() {
          _room = {...?_room, 'can_send': false, 'pinned_message_id': null};
          _messageIndex.clear();
          _messageChanges.clear();
          _rebuildMessageList();
          _historyError = '已退出此会话';
        });
      } else {
        unawaited(_refreshRoom());
      }
      return;
    }
    if (update.event == 'message.delivered') {
      final id = data['message_id'];
      final row = _messageIndex[id];
      if (row != null &&
          row['content_state'] != 'RECALLED' &&
          row['delivered_at'] == null) {
        setState(() {
          _messageIndex[id as String] = {
            ...row,
            'delivered_at': data['delivered_at'],
          };
          _rebuildMessageList();
        });
      }
      return;
    }
    if (data['conversation_id'] != widget.id) return;
    switch (update.event) {
      case 'message.receive':
        if (_topicId != null && data['topic_id'] != _topicId ||
            _discussionPost != null &&
                data['reply_message_id'] != _discussionPost)
          return;
        final id = data['message_id'];
        if (id is! String || _messageChanges.containsKey(id)) return;
        setState(() {
          _messageIndex[id] = data;
          _rebuildMessageList();
        });
        _queueRealtimeRead();
      case 'message.edited':
        final id = data['message_id'];
        if (id is! String ||
            _messageIndex[id] == null ||
            _messageIndex[id]?['content_state'] == 'RECALLED')
          return;
        setState(() {
          _messageIndex[id] = data;
          _messageChanges[id] = data;
          _rebuildMessageList();
        });
      case 'message.recall':
        final id = data['message_id'];
        if (id is! String ||
            _messageChanges.containsKey(id) && _messageChanges[id] == null)
          return;
        final message = _messageIndex[id];
        final recalled =
            <String, dynamic>{...?message, ...data, 'content_state': 'RECALLED'}
              ..remove('attachment_ids')
              ..remove('envelope');
        setState(() {
          _messageChanges[id] = recalled;
          if (_room?['pinned_message_id'] == id) {
            _room = {...?_room, 'pinned_message_id': null};
          }
          _ownMessages.remove(id);
          if (message != null) _messageIndex[id] = recalled;
          _rebuildMessageList();
        });
      case 'message.view_deleted':
        final id = data['message_id'];
        if (id is! String) return;
        setState(() {
          _messageChanges[id] = null;
          _messageIndex.remove(id);
          _ownMessages.remove(id);
          _rebuildMessageList();
        });
      case 'message.read':
        if (widget.peer == null || data['reader_user_id'] != widget.peer)
          return;
        final seq = BigInt.tryParse('${data['read_through_seq']}');
        if (seq != null && seq > _peerReadThrough) {
          setState(() => _peerReadThrough = seq);
        }
    }
  }

  Future<void> _refreshRoom() async {
    final id = _groupId;
    if (id == null) return;
    try {
      final room = await widget.api.groupDetail(widget.session, id);
      if (mounted)
        setState(
          () => _room = {
            ...room,
            'can_send':
                room['role'] != 'MEMBER' ||
                room['type'] == 'GROUP' && room['members_can_send'] == true,
          },
        );
    } on ImApiError catch (error) {
      if (mounted && error.status == 404)
        setState(() {
          _room = {...?_room, 'can_send': false, 'pinned_message_id': null};
          _messageIndex.clear();
          _messageChanges.clear();
          _rebuildMessageList();
        });
    }
  }

  Future<void> _showRoomMessage(String id) async {
    try {
      final message = await widget.api.message(widget.session, id);
      if (mounted)
        await showDialog<void>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('消息'),
            content: SelectableText(_message(message)),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('关闭'),
              ),
            ],
          ),
        );
    } on ImApiError catch (error) {
      _attachmentNotice(error.message);
    }
  }

  void _queueRealtimeRead() {
    if (_topicId != null || _discussionPost != null) return;
    if (_readTimer != null) return;
    _readTimer = Timer(const Duration(milliseconds: 750), () {
      _readTimer = null;
      if (!mounted ||
          _messages.isEmpty ||
          ModalRoute.of(context)?.isCurrent != true)
        return;
      final seq = _messages.first['seq'];
      if (seq is! String) return;
      unawaited(
        widget.api
            .markRead(widget.session, widget.id, seq)
            .catchError((Object _) {}),
      );
    });
  }

  BigInt _sequence(JsonObject row) =>
      BigInt.tryParse('${row['seq']}') ?? BigInt.zero;

  void _rebuildMessageList() {
    _messages = _messageIndex.values.toList()
      ..sort((a, b) => _sequence(b).compareTo(_sequence(a)));
    _messagePositions = {
      for (final (index, row) in _messages.indexed) row['message_id']!: index,
    };
  }

  Future<bool> _send({FileType? pick, VoiceDraft? voice}) async {
    final message = _composer.text.trim();
    if (!_fixture ||
        !_canSend ||
        _sending ||
        (_pending == null && message.isEmpty && pick == null && voice == null))
      return false;
    setState(() => _sending = true);
    try {
      if (_pending == null && (pick != null || voice != null)) {
        final file = pick == null
            ? null
            : await FilePicker.pickFile(type: pick);
        if (!mounted || file == null && voice == null) return false;
        final filename = file?.name ?? '语音.wav';
        final type = attachmentMediaType(filename);
        setState(() {
          _uploadKind = voice != null
              ? '语音'
              : type?.startsWith('image/') == true
              ? '图片'
              : type?.startsWith('video/') == true
              ? '视频'
              : '文件';
          _uploadPercent = null;
        });
        final size = voice?.bytes.length ?? await file!.length();
        if (size != null && size > maxAttachmentSize)
          throw const ImApiError('PAYLOAD_TOO_LARGE');
        final poster = file != null && type?.startsWith('video/') == true
            ? await _videoPoster(file.path)
            : null;
        final bytes = voice?.bytes ?? await file!.readAsBytes();
        _pending = await widget.api.prepareFixtureAttachment(
          widget.session,
          widget.id,
          bytes,
          filename,
          poster: poster,
          voiceDurationMs: voice?.durationMs,
          encryptionMode: widget.encryptionMode,
          replyTo: _discussionPost ?? _reply?['message_id'] as String?,
          topicId: _topicId ?? _reply?['topic_id'] as String?,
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
        encryptionMode: widget.encryptionMode,
        replyTo: _discussionPost ?? _reply?['message_id'] as String?,
        topicId: _topicId ?? _reply?['topic_id'] as String?,
      );
      final body = _pending!;
      final ack = await widget.api.sendFixture(
        widget.session,
        body,
        scope: _draftScope,
      );
      if (!mounted) return true;
      if (body['attachment_ids'] == null)
        _ownMessages[stringField(ack, 'message_id')] = widget.api
            .fixtureDraftText(body);
      setState(() {
        _pending = null;
        _reply = null;
        if (body['attachment_ids'] == null) _composer.clear();
      });
      await _refresh();
      return true;
    } on ImApiError catch (error) {
      if (!mounted) return false;
      if (error.status != null &&
          error.status! < 500 &&
          error.status != 429 &&
          error.status != 401 &&
          error.code != 'DEVICE_REVOKED') {
        setState(() => _pending = null);
      } else {
        setState(() {});
      }
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error.message)));
      return _pending != null;
    } on Exception {
      if (mounted)
        _attachmentNotice(voice == null ? '无法读取或上传所选文件。' : '无法上传语音，请重试。');
      return _pending != null;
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

  Future<void> _mutateMessage(JsonObject row, bool recall) async {
    if (_changingMessage) return;
    final verb = recall ? '撤回消息' : '为自己删除消息';
    if (!await _confirmOperation(context, verb) || !mounted || _changingMessage)
      return;
    _changingMessage = true;
    final id = stringField(row, 'message_id');
    try {
      JsonObject? updated;
      if (recall) {
        await widget.api.recallMessage(widget.session, id);
        updated = {...row, 'content_state': 'RECALLED'}
          ..remove('attachment_ids')
          ..remove('envelope');
      } else {
        await widget.api.deleteMessageView(widget.session, id);
      }
      await widget.api.removeCachedMessage(
        widget.session,
        widget.id,
        id,
        recall: recall,
      );
      if (!mounted) return;
      setState(() {
        _ownMessages.remove(id);
        _messageChanges[id] = updated;
        if (updated == null) {
          _messageIndex.remove(id);
        } else {
          _messageIndex[id] = updated;
        }
        _rebuildMessageList();
      });
    } on ImApiError catch (error) {
      if (mounted) _attachmentNotice(error.message);
    } finally {
      _changingMessage = false;
    }
  }

  bool _isOwnMessage(JsonObject row) {
    if (row['is_own'] case final bool own) return own;
    final sender = row['sender_user_id'];
    return row['sender_device_id'] == widget.session.deviceId ||
        (!widget.group &&
            widget.peer != null &&
            sender is String &&
            sender != widget.peer);
  }

  Widget _messageMenu(JsonObject row) {
    final timestamp = DateTime.tryParse('${row['committed_at']}');
    final recall =
        (_isOwnMessage(row) || _manager) &&
        row['content_state'] != 'RECALLED' &&
        (_manager ||
            timestamp == null ||
            DateTime.now().difference(timestamp) < const Duration(minutes: 2));
    return PopupMenuButton<String>(
      tooltip: '消息操作',
      icon: const Icon(Icons.more_horiz, size: 20),
      onSelected: (value) {
        if (value == 'reply') {
          setState(() => _reply = row);
          return;
        }
        if (value == 'pin' || value == 'edit') {
          unawaited(_manageRoomMessage(row, value));
          return;
        }
        if (value == 'report') {
          final message = _message(row);
          final preview =
              _fixture &&
                  (row['content_state'] == 'AVAILABLE' ||
                      row['content_state'] == 'LOCAL_ONLY') &&
                  !message.startsWith(attachmentMarker)
              ? message
              : null;
          unawaited(
            _openReport(
              context,
              widget.api,
              widget.session,
              'MESSAGE',
              stringField(row, 'message_id'),
              preview: preview,
            ),
          );
        } else {
          unawaited(_mutateMessage(row, value == 'recall'));
        }
      },
      itemBuilder: (_) => [
        if (!_channel &&
            _discussionPost == null &&
            _groupId != null &&
            _canSend &&
            row['content_state'] != 'RECALLED')
          const PopupMenuItem(value: 'reply', child: Text('回复')),
        if (_manager && row['content_state'] != 'RECALLED') ...[
          PopupMenuItem(
            value: 'pin',
            child: Text(
              _room?['pinned_message_id'] == row['message_id']
                  ? '取消置顶'
                  : '置顶消息',
            ),
          ),
          if (_channel &&
              (row['attachment_ids'] is! List ||
                  (row['attachment_ids'] as List).isEmpty))
            const PopupMenuItem(value: 'edit', child: Text('编辑帖子')),
        ],
        if (recall) const PopupMenuItem(value: 'recall', child: Text('撤回')),
        const PopupMenuItem(value: 'delete', child: Text('为自己删除')),
        const PopupMenuItem(value: 'report', child: Text('举报消息')),
      ],
    );
  }

  Future<void> _openScopedRoom(JsonObject room, String title) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => _Conversation(
          api: widget.api,
          session: widget.session,
          id: stringField(room, 'conversation_id'),
          title: title,
          group: true,
          encryptionMode: 'CLOUD',
          room: room,
          realtime: widget.realtime,
          recordHistory: widget.recordHistory,
        ),
      ),
    );
  }

  Future<void> _openDiscussion(String post) async {
    try {
      final room = await widget.api.discussionFor(widget.session, post);
      if (mounted)
        await _openScopedRoom({
          ...room,
          'reply_to': post,
        }, '${widget.title} · 评论');
    } on ImApiError catch (error) {
      _attachmentNotice(error.message);
    }
  }

  Future<void> _manageRoomMessage(JsonObject row, String action) async {
    final id = stringField(row, 'message_id');
    try {
      if (action == 'pin') {
        final group = _groupId;
        if (group == null) return;
        await widget.api.pinRoomMessage(
          widget.session,
          group,
          _room?['pinned_message_id'] == id ? '' : id,
        );
        await _refreshRoom();
      } else {
        final content = await _roomText(
          context,
          '编辑帖子',
          initial: _message(row),
        );
        if (content == null || content.trim().isEmpty || !mounted) return;
        await widget.api.editChannelPost(widget.session, id, content.trim());
        await _refresh();
      }
    } on ImApiError catch (error) {
      _attachmentNotice(error.message);
    }
  }

  Future<void> _mentionMember() async {
    final group = _groupId;
    if (group == null) return;
    final rows = widget.api.groupMembers(widget.session, group);
    final username = await showModalBottomSheet<String>(
      context: context,
      builder: (sheet) => SafeArea(
        child: ListView(
          children: [
            const ListTile(title: Text('提及成员')),
            _Rows(
              rows: rows,
              empty: '暂无可选成员',
              transform: (items) =>
                  items.where((row) => row['username'] is String),
              builder: (row) {
                final name = row['username'] as String;
                return ListTile(
                  title: Text('@$name'),
                  onTap: () => Navigator.of(sheet).pop(name),
                );
              },
            ),
          ],
        ),
      ),
    );
    if (!mounted || username == null) return;
    final selection = _composer.selection;
    final text = _composer.text;
    final start = selection.isValid ? selection.start : text.length;
    final end = selection.isValid ? selection.end : text.length;
    final mention = '@$username ';
    _composer.value = TextEditingValue(
      text: text.replaceRange(start, end, mention),
      selection: TextSelection.collapsed(offset: start + mention.length),
    );
  }

  Widget _messageTile(JsonObject row) {
    final content = _message(row);
    final own = !_channel && _isOwnMessage(row);
    String? receipt;
    if (row['content_state'] != 'RECALLED') {
      if (row['read_by_peer'] == true ||
          (own && _sequence(row) <= _peerReadThrough)) {
        receipt = '已读';
      } else if (row['delivered_at'] != null) {
        receipt = '已送达';
      }
    }
    final sender = row['sender_user_id'];
    final caption =
        receipt ??
        _usernameLabel(
          row['sender_username'],
          fallback: own
              ? '我'
              : !widget.group && sender != null && sender == widget.peer
              ? widget.title
              : '用户名暂不可用',
        );
    final attachment = _fixture
        ? FixtureAttachment.fromPayload(
            content,
            row['attachment_ids'],
            cloudMessage: row['encryption_mode'] == 'CLOUD'
                ? "${widget.id}|${row['message_id']}"
                : null,
          )
        : null;
    final timestamp = DateTime.tryParse('${row['committed_at']}')?.toLocal();
    final time = timestamp == null
        ? null
        : MaterialLocalizations.of(context).formatTimeOfDay(
            TimeOfDay.fromDateTime(timestamp),
            alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
          );
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Row(
        mainAxisAlignment: own
            ? MainAxisAlignment.end
            : MainAxisAlignment.start,
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          if (own) _messageMenu(row),
          Flexible(
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: own ? const Color(0xfff8e6ee) : Colors.white,
                border: Border.all(color: const Color(0xffeee6ea)),
                borderRadius: BorderRadius.only(
                  topLeft: Radius.circular(own ? 14 : 4),
                  topRight: Radius.circular(own ? 4 : 14),
                  bottomLeft: const Radius.circular(14),
                  bottomRight: const Radius.circular(14),
                ),
              ),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (row['reply_message_id'] case final String reply)
                      TextButton(
                        onPressed: () => _showRoomMessage(reply),
                        child: const Text('查看原消息'),
                      ),
                    if (attachment?.voiceDurationMs case final duration?)
                      VoiceMessagePlayer(
                        key: ValueKey(attachment!.id),
                        durationMs: duration,
                        playback: _voicePlayback,
                        load: () => widget.api.downloadFixtureAttachment(
                          widget.session,
                          attachment,
                        ),
                      )
                    else if (attachment != null)
                      AttachmentMessage(
                        key: ValueKey(attachment.id),
                        attachment: attachment,
                        api: widget.api,
                        session: widget.session,
                        inlinePlayback: _inlinePlayback,
                      )
                    else
                      Text(
                        content.startsWith(attachmentMarker)
                            ? '附件详情不可用'
                            : content,
                      ),
                    const SizedBox(height: 4),
                    DefaultTextStyle(
                      style: Theme.of(context).textTheme.labelSmall!
                          .copyWith(color: _muted),
                      child: Wrap(
                        spacing: 6,
                        children: [
                          Text(caption),
                          if (time != null) Text(time),
                          if (row['edited_at'] != null) const Text('已编辑'),
                        ],
                      ),
                    ),
                    if (_channel &&
                        _room?['discussion_group_id'] != null &&
                        row['content_state'] != 'RECALLED')
                      TextButton.icon(
                        onPressed: () =>
                            _openDiscussion(stringField(row, 'message_id')),
                        icon: const Icon(Icons.chat_bubble_outline, size: 16),
                        label: const Text('评论'),
                      ),
                  ],
                ),
              ),
            ),
          ),
          if (!own) _messageMenu(row),
        ],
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
      return const SliverToBoxAdapter(child: Center(child: Text('暂无消息')));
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
        return KeyedSubtree(
          key: ValueKey(row['message_id'] as String),
          child: _messageTile(row),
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
    if (row['cloud_content'] case final String content) return content;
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
      centerTitle: false,
      titleSpacing: 0,
      title: Row(
        children: [
          _ChatAvatar(
            widget.title,
            group: widget.group,
            channel: _channel,
            radius: 16,
          ),
          const SizedBox(width: 8),
          Flexible(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  widget.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                Text(
                  _channel
                      ? '频道'
                      : widget.group
                      ? '云群聊'
                      : widget.encryptionMode == 'CLOUD'
                      ? '云聊天 · 历史按账号同步'
                      : '秘密聊天（联调）',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.labelSmall
                      ?.copyWith(color: _muted),
                ),
              ],
            ),
          ),
        ],
      ),
      actions: [
        if (_groupId case final id?)
          IconButton(
            tooltip: _channel ? '频道资料' : '群资料',
            icon: const Icon(Icons.info_outline),
            onPressed: () async {
              await Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => _GroupDetails(
                    api: widget.api,
                    session: widget.session,
                    id: id,
                    channel: _channel,
                    updates: widget.realtime,
                    showOpen: false,
                    openConversation: (room) {
                      Navigator.of(context).pop();
                      unawaited(
                        _openScopedRoom({
                          ...room,
                          'can_send':
                              room['role'] != 'MEMBER' ||
                              room['members_can_send'] == true,
                        }, '${room['topic_title']}'),
                      );
                    },
                  ),
                ),
              );
              if (mounted) await _refreshRoom();
            },
          ),
        if (widget.peer case final peer?)
          IconButton(
            tooltip: '用户资料',
            icon: const Icon(Icons.person_outline),
            onPressed: () {
              _voicePlayback.value = null;
              Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => UserProfilePage(
                    api: widget.api,
                    session: widget.session,
                    user: peer,
                  ),
                ),
              );
            },
          ),
        IconButton(
          tooltip: '刷新消息',
          onPressed: _refresh,
          icon: const Icon(Icons.refresh),
        ),
      ],
    ),
    body: Column(
      children: [
        if (_discussionPost case final post?)
          TextButton(
            onPressed: () => _showRoomMessage(post),
            child: const Text('查看频道帖子'),
          ),
        if (_room?['pinned_message_id'] case final String pin)
          TextButton.icon(
            onPressed: () => _showRoomMessage(pin),
            icon: const Icon(Icons.push_pin_outlined),
            label: const Text('查看置顶消息'),
          ),
        Expanded(
          child: Stack(
            fit: StackFit.expand,
            children: [
              NotificationListener<ScrollNotification>(
                onNotification: (event) {
                  if (event.depth != 0) return false;
                  final showLatest = event.metrics.extentBefore > 240;
                  if (_showLatest != showLatest) {
                    scheduleMicrotask(() {
                      if (mounted && _historyScroll.hasClients) {
                        final visible =
                            _historyScroll.position.extentBefore > 240;
                        if (_showLatest != visible)
                          setState(() => _showLatest = visible);
                      }
                    });
                  }
                  if (event is ScrollEndNotification &&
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
                    controller: _historyScroll,
                    reverse: true,
                    keyboardDismissBehavior:
                        ScrollViewKeyboardDismissBehavior.onDrag,
                    physics: const AlwaysScrollableScrollPhysics(),
                    slivers: [
                      SliverPadding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 14,
                          vertical: 12,
                        ),
                        sliver: _historyList(),
                      ),
                      if (_fixture)
                        const SliverPadding(
                          padding: EdgeInsets.fromLTRB(14, 12, 14, 0),
                          sliver: SliverToBoxAdapter(child: _FixtureNotice()),
                        ),
                    ],
                  ),
                ),
              ),
              if (_showLatest)
                PositionedDirectional(
                  end: 16,
                  bottom: 12,
                  child: Material(
                    shape: const CircleBorder(side: BorderSide(color: _border)),
                    color: Colors.white,
                    child: IconButton(
                      tooltip: '回到最新消息',
                      onPressed: () => _historyScroll.jumpTo(0),
                      icon: const Icon(Icons.arrow_downward),
                    ),
                  ),
                ),
            ],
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
        if (_reply case final reply?)
          TextButton(
            onPressed: () => setState(() => _reply = null),
            child: Text('回复 ${reply['sender_username'] ?? '消息'} · 取消'),
          ),
        if (_fixture && _canSend)
          DecoratedBox(
            decoration: const BoxDecoration(
              color: Colors.white,
              border: Border(top: BorderSide(color: _border)),
            ),
            child: SafeArea(
              top: false,
              minimum: const EdgeInsets.fromLTRB(6, 8, 12, 8),
              child: VoiceComposer(
                enabled: !_sending && _pending == null,
                playback: _voicePlayback,
                onSend: (voice) => _send(voice: voice),
                controls: Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    if (widget.group && !_channel)
                      IconButton(
                        tooltip: '提及成员',
                        onPressed: _sending || _pending != null
                            ? null
                            : _mentionMember,
                        icon: const Icon(Icons.alternate_email),
                      ),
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
                        minLines: 1,
                        maxLines: 5,
                        maxLength: 2000,
                        decoration: const InputDecoration(
                          hintText: '输入消息',
                          fillColor: _ground,
                          counterText: '',
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    FilledButton(
                      onPressed: _sending ? null : () => _send(),
                      style: FilledButton.styleFrom(backgroundColor: _accent),
                      child: Text(
                        _sending
                            ? '发送中…'
                            : _pending != null
                            ? '重试'
                            : _channel
                            ? '发布'
                            : '发送',
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
      ],
    ),
  );
}
