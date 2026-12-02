import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:livekit_client/livekit_client.dart' as lk;

import 'api/im_api.dart';
import 'api/push_notifications.dart';
import 'api/device_identity.dart' show deviceStorage;

import 'package:crypto/crypto.dart' show sha256;

import 'api/fixture_attachment.dart';
import 'api/realtime.dart';
import 'app_theme.dart';
import 'chat_alerts.dart';
import 'chat_surfaces.dart';
import 'appearance_preferences.dart';
import 'brand_launch.dart';
import 'attachment_message.dart';
import 'user_profile.dart';
import 'voice_message.dart';
import 'media_album.dart';
import 'message_media_cache.dart';

part 'group_management.dart';
part 'report_dialog.dart';
part 'recovery_dialog.dart';
part 'navigation_pages.dart';
part 'calls.dart';
part 'servers.dart';

const _videoPosterChannel = MethodChannel('blackhole/video-poster');
const _localStateChannel = MethodChannel('blackhole/local-state');

Future<Uint8List?> _videoPoster(String? path, {bool image = false}) async {
  if (path == null) return null;
  try {
    return await _videoPosterChannel
        .invokeMethod<Uint8List>(image ? 'imageThumbnail' : 'firstFrame', path)
        .timeout(const Duration(seconds: 3));
  } on Exception {
    return null;
  }
}

void main() {
  final binding = WidgetsFlutterBinding.ensureInitialized();
  binding.deferFirstFrame();
  const fixture = !kReleaseMode && bool.fromEnvironment('IM_DEV_FIXTURES');
  const configured = String.fromEnvironment('IM_API_BASE_URL');
  const port = int.fromEnvironment('IM_API_PORT', defaultValue: 8080);
  final localHost = Platform.isAndroid ? '10.0.2.2' : '127.0.0.1';
  final address = configured.isNotEmpty
      ? configured
      : fixture
      ? 'http://$localHost:$port'
      : '';
  runApp(
    BlackHoleApp(
      onNativeHandoff: binding.allowFirstFrame,
      appearancePreferences: const AppearancePreferences(),
      initialServer: address,
      allowLocalFixtures: fixture,
    ),
  );
}

class BlackHoleApp extends StatefulWidget {
  const BlackHoleApp({
    super.key,
    this.api,
    this.appearancePreferences,
    this.initialServer,
    this.onNativeHandoff,
    this.allowLocalFixtures = false,
  });
  final ImApi? api;
  final String? initialServer;
  final VoidCallback? onNativeHandoff;
  final bool allowLocalFixtures;
  final AppearancePreferences? appearancePreferences;

  @override
  State<BlackHoleApp> createState() => _BlackHoleAppState();
}

class _BlackHoleAppState extends State<BlackHoleApp> {
  ThemeMode _themeMode = ThemeMode.system;
  AppSkin _skin = AppSkin.horizon;
  int _appearanceRevision = 0;
  int _skinRevision = 0;
  Future<void> _appearanceWrites = Future.value();

  @override
  void initState() {
    super.initState();
    if (widget.appearancePreferences case final preferences?) {
      unawaited(_restoreAppearance(preferences));
      unawaited(_restoreSkin(preferences));
    }
  }

  Future<void> _restoreAppearance(AppearancePreferences preferences) async {
    final revision = _appearanceRevision;
    try {
      final mode = await preferences.load();
      if (mounted && revision == _appearanceRevision && _themeMode != mode) {
        setState(() => _themeMode = mode);
      }
    } catch (_) {
      // The current appearance remains available if local storage is unavailable.
    }
  }

  Future<void> _restoreSkin(AppearancePreferences preferences) async {
    final revision = _skinRevision;
    try {
      final skin = await preferences.loadSkin();
      if (mounted && revision == _skinRevision && _skin != skin) {
        setState(() => _skin = skin);
      }
    } catch (_) {
      // The default skin is bundled with the app.
    }
  }

  Future<bool> _changeAppearance(ThemeMode mode) async {
    final revision = ++_appearanceRevision;
    if (_themeMode != mode) setState(() => _themeMode = mode);
    final preferences = widget.appearancePreferences;
    if (preferences == null) return true;

    final saved = await _persistAppearance(() => preferences.save(mode));
    return saved || revision != _appearanceRevision;
  }

  Future<bool> _changeSkin(AppSkin skin) async {
    final revision = ++_skinRevision;
    if (_skin != skin) setState(() => _skin = skin);
    final preferences = widget.appearancePreferences;
    if (preferences == null) return true;
    final saved = await _persistAppearance(() => preferences.saveSkin(skin));
    return saved || revision != _skinRevision;
  }

  // Preserve selection order even when the platform store is slow.
  Future<bool> _persistAppearance(Future<void> Function() save) {
    final write = _appearanceWrites.then((_) async {
      try {
        await save();
        return true;
      } catch (_) {
        return false;
      }
    });
    _appearanceWrites = write.then<void>((_) {});
    return write;
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Black Hole IM',
      debugShowCheckedModeBanner: false,
      locale: const Locale('zh', 'CN'),
      supportedLocales: const [Locale('zh', 'CN'), Locale('en')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      theme: _skin == AppSkin.horizon ? horizonLightTheme : lightAppTheme,
      darkTheme: _skin == AppSkin.horizon ? horizonDarkTheme : darkAppTheme,
      themeMode: _themeMode,
      builder: (context, child) => SkinScope(
        skin: _skin,
        change: _changeSkin,
        child: BrandLaunch(
          onNativeHandoff: widget.onNativeHandoff,
          child: child!,
        ),
      ),
      home: widget.api == null
          ? _ServerWorkspaces(
              initial: widget.initialServer ?? '',
              allowLocalFixtures: widget.allowLocalFixtures,
              themeMode: _themeMode,
              onAppearanceChanged: _changeAppearance,
            )
          : _AccountWorkspace(
              api: widget.api!,
              themeMode: _themeMode,
              onAppearanceChanged: _changeAppearance,
            ),
    );
  }
}

class _AccountWorkspace extends StatefulWidget {
  const _AccountWorkspace({
    required this.api,
    required this.themeMode,
    required this.onAppearanceChanged,
  });
  final ImApi api;
  final ThemeMode themeMode;
  final Future<bool> Function(ThemeMode) onAppearanceChanged;
  @override
  State<_AccountWorkspace> createState() => _AccountWorkspaceState();
}

class _AccountWorkspaceState extends State<_AccountWorkspace> {
  Session? _session;
  bool _disabled = false;
  int _sessionRevision = 0;
  late bool _restoringSession = widget.api.supportsOfflineCache;

  @override
  void initState() {
    super.initState();
    widget.api.onAccountDisabled = _accountDisabled;
    if (_restoringSession) unawaited(_restoreSession());
  }

  Future<void> _restoreSession() async {
    final saved = await widget.api.restoreSession();
    if (mounted)
      setState(() {
        _session = saved;
        _restoringSession = false;
      });
  }

  Future<void> _useSession(Session session) async {
    if (_disabled) return;
    final revision = _sessionRevision;
    await widget.api.rememberSession(session);
    if (mounted && !_disabled && revision == _sessionRevision) {
      setState(() => _session = session);
    }
  }

  void _accountDisabled(Session session) {
    if (!mounted || _disabled || _session?.accessToken != session.accessToken) {
      return;
    }
    _sessionRevision++;
    setState(() {
      _session = null;
      _disabled = true;
    });
    unawaited(_discardDisabledSession(session));
    final workspace = Navigator.of(context);
    final root = Navigator.of(context, rootNavigator: true);
    if (root != workspace && (_ServerScope.of(context)?.selected ?? true)) {
      root.popUntil((route) => route.isFirst);
    }
    workspace.popUntil((route) => route.isFirst);
    unawaited(_showDisabledNotice());
  }

  Future<void> _discardDisabledSession(Session session) async {
    try {
      await widget.api.logout(session, localOnly: true);
    } catch (_) {
      // The server has revoked the session. Local storage can be unavailable.
    }
  }

  Future<void> _showDisabledNotice() async {
    await showDialog<void>(
      context: context,
      useRootNavigator: false,
      barrierDismissible: false,
      builder: (dialog) => PopScope(
        canPop: false,
        child: AlertDialog(
          title: const Text('账号已停用'),
          content: const Text('此账号已被本节点管理员停用。点击确定返回登录页。'),
          actions: [
            FilledButton(
              onPressed: () => Navigator.of(dialog).pop(),
              child: const Text('确定'),
            ),
          ],
        ),
      ),
    );
    if (mounted) setState(() => _disabled = false);
  }

  @override
  void dispose() {
    widget.api.onAccountDisabled = null;
    widget.api.close();
    super.dispose();
  }

  Future<void> _logout() async {
    final session = _session;
    if (session == null) return;
    _sessionRevision++;
    final api = widget.api;
    setState(() => _session = null);
    try {
      await api.logout(session);
    } on ImApiError {
      // The local session is already discarded.
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = widget.api;
    final session = _session;
    if (_disabled) return const Scaffold();
    return _restoringSession
        ? const Scaffold(body: Center(child: CircularProgressIndicator()))
        : session == null
        ? _AuthScreen(
            api: api,
            onSession: (value) => unawaited(_useSession(value)),
          )
        : session.status == DeviceStatus.active
        ? _Inbox(
            api: api,
            session: session,
            themeMode: widget.themeMode,
            onAppearanceChanged: widget.onAppearanceChanged,
            onLogout: _logout,
          )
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
          );
  }
}

class _Brand extends StatelessWidget {
  const _Brand();

  @override
  Widget build(BuildContext context) => Row(
    children: [
      const Image(
        image: horizonMark,
        width: 30,
        height: 30,
        excludeFromSemantics: true,
      ),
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
  final _invite = TextEditingController();
  bool _inviteRequired = false;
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
      _invite,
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
      if (mounted)
        setState(() {
          if (error.code == 'INVITE_REQUIRED') _inviteRequired = true;
          _error = error.message;
        });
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

  Future<void> _loadAdmissionMode() async {
    try {
      final required = await widget.api.requiresRegistrationInvite();
      if (mounted && _register) setState(() => _inviteRequired = required);
    } on ImApiError {
      // Older servers still support public registration.
    }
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
          verification = await widget.api.requestSms(
            phone,
            inviteCode: _invite.text.trim(),
          );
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
          _invite.clear();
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
    return ChatScaffold(
      directory: true,
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(20, 32, 20, 24),
          children: [
            const FrostedPanel(
              child: Padding(
                padding: EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [_Brand(), _ServerLink()],
                ),
              ),
            ),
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
                      if (_inviteRequired) ...[
                        const SizedBox(height: 12),
                        TextFormField(
                          controller: _invite,
                          enabled: !_busy,
                          autocorrect: false,
                          enableSuggestions: false,
                          obscureText: true,
                          decoration: const InputDecoration(
                            labelText: '服务器邀请码',
                          ),
                        ),
                      ],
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
                    if (!_register &&
                        (widget.api.allowFixture || widget.api.signedDevices))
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
                                _invite.clear();
                                _showPassword = false;
                                _showConfirmation = false;
                                _error = null;
                                _notice = null;
                                _password.clear();
                                _confirmPassword.clear();
                              });
                              if (_register) unawaited(_loadAdmissionMode());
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

class _DeviceGateState extends State<_DeviceGate> with WidgetsBindingObserver {
  bool _busy = false;
  bool _polling = false;
  Timer? _statusTimer;
  String? _message;
  String? _verificationId;
  String? _fingerprint;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    if (widget.api.allowFixture) unawaited(_autoActivate());
    if (widget.api.enableRealtime) {
      WidgetsBinding.instance.addObserver(this);
      _watchStatus(WidgetsBinding.instance.lifecycleState);
    }
  }

  void _watchStatus(AppLifecycleState? state) {
    _statusTimer?.cancel();
    if (state == null || state == AppLifecycleState.resumed) {
      _statusTimer = Timer.periodic(
        const Duration(seconds: 5),
        (_) => unawaited(_pollStatus()),
      );
    }
  }

  Future<void> _pollStatus() async {
    if (_busy || _polling) return;
    _polling = true;
    try {
      final verification = await widget.api.verification(widget.session);
      final status = DeviceStatus.fromJson(verification['status']);
      if (mounted && !_busy && status != DeviceStatus.pending)
        widget.onStatus(status);
    } on ImApiError {
      // Authenticated requests deliver account stops to the workspace.
    } finally {
      _polling = false;
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _watchStatus(state);
    if (state == AppLifecycleState.resumed) unawaited(_pollStatus());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _statusTimer?.cancel();
    super.dispose();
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
          _fingerprint = verification['fingerprint'] as String?;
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
    appBar: AppBar(title: const _Brand(), actions: const [_ServerLink()]),
    body: ListView(
      padding: const EdgeInsets.all(20),
      children: [
        Text(
          '设备验证',
          style: Theme.of(context).textTheme.headlineSmall
              ?.copyWith(fontWeight: FontWeight.w700),
        ),
        const SizedBox(height: 12),
        Text(
          '此设备需要完成验证才能访问会话。',
          style: TextStyle(
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
        ),
        if (_message != null) _Status(_message!, error: _failed),
        const SizedBox(height: 20),
        FilledButton(
          onPressed: _busy ? null : () => _check(),
          child: Text(_busy ? '检查中…' : '刷新验证状态'),
        ),
        if (widget.api.allowFixture || widget.api.signedDevices) ...[
          if (widget.api.allowFixture) const _FixtureNotice(),
          if (_verificationId != null) ...[
            Text(widget.api.allowFixture ? '联调授权资料' : '设备授权资料'),
            if (_fingerprint != null) SelectableText('指纹 · $_fingerprint'),
            SelectableText('设备 ID · ${widget.session.deviceId}'),
            SelectableText('验证 ID · $_verificationId'),
            const SizedBox(height: 12),
          ],
          OutlinedButton(
            onPressed: _busy ? null : () => _check(activate: true),
            child: Text(widget.api.allowFixture ? '联调验证此设备' : '提交设备验证'),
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
        color: error
            ? Theme.of(context).colorScheme.errorContainer
            : Theme.of(context).colorScheme.primaryContainer,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        message,
        style: TextStyle(
          color: error
              ? Theme.of(context).colorScheme.onErrorContainer
              : Theme.of(context).colorScheme.onPrimaryContainer,
        ),
      ),
    ),
  );
}

class _Inbox extends StatefulWidget {
  const _Inbox({
    required this.api,
    required this.session,
    required this.themeMode,
    required this.onAppearanceChanged,
    required this.onLogout,
  });
  final ImApi api;
  final Session session;
  final ThemeMode themeMode;
  final Future<bool> Function(ThemeMode) onAppearanceChanged;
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

String _themeModeLabel(ThemeMode mode) => switch (mode) {
  ThemeMode.system => '跟随系统',
  ThemeMode.light => '浅色',
  ThemeMode.dark => '深色',
};

class _InboxState extends State<_Inbox> with WidgetsBindingObserver {
  int _tab = 0;
  late Future<JsonObject> _rows = _load();
  final _query = TextEditingController();
  final _chatSearch = TextEditingController();
  bool _selectedWorkspace = true;
  bool _appResumed = true;
  _ChatFilter _chatFilter = _ChatFilter.all;
  Future<JsonObject>? _results;
  final _invitingContacts = <String>{};
  Future<JsonObject>? _settingsProfile;
  Future<JsonObject>? _pagingSource;
  bool _openingContactChat = false;
  bool _creatingGroup = false;
  bool _checkingRoom = false;
  bool _showingRoomBan = false;
  final _bannedConversations = <String>{};
  int _listGeneration = 0;
  RealtimeSession? _realtime;
  StreamSubscription<RealtimeUpdate>? _realtimeSubscription;
  Timer? _realtimeRefresh;
  _Calls? _calls;
  final _alerts = ChatAlerts();
  final _chatRoutes = <Route<void>, String>{};
  DevicePush? _push;
  OverlayEntry? _callOverlay;

  ImApi get api => widget.api;
  Session get session => widget.session;

  @override
  void initState() {
    super.initState();
    if (api.supportsMls)
      unawaited(api.replenishPackages(session).catchError((Object _) {}));
    if (!api.enableRealtime) return;
    if (api.signedDevices && (Platform.isAndroid || Platform.isIOS)) {
      _push = DevicePush(api, session);
      final state = WidgetsBinding.instance.lifecycleState;
      _push!.setForeground(state == null || state == AppLifecycleState.resumed);
    }
    WidgetsBinding.instance.addObserver(this);
    final calls = _calls = _Calls(api, session, _alerts);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final overlay = _callOverlay = OverlayEntry(
        builder: (_) => _CallOverlay(calls),
      );
      Overlay.of(context).insert(overlay);
      calls.setForeground(_selectedWorkspace && _appResumed);
    });
    final realtime = RealtimeSession(api, session);
    _realtime = realtime;
    _realtimeSubscription = realtime.updates.listen(_onRealtimeUpdate);
    final state = WidgetsBinding.instance.lifecycleState;
    _appResumed = state == null || state == AppLifecycleState.resumed;
    realtime.setForeground(_appResumed);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final selected = _ServerScope.of(context)?.selected ?? true;
    if (selected != _selectedWorkspace) {
      _selectedWorkspace = selected;
      _calls?.setForeground(selected && _appResumed);
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _appResumed = state == AppLifecycleState.resumed;
    _push?.setForeground(_appResumed);
    if (_appResumed && api.supportsMls)
      unawaited(api.replenishPackages(session).catchError((Object _) {}));
    _realtime?.setForeground(state == AppLifecycleState.resumed);
    _calls?.setForeground(_appResumed && _selectedWorkspace);
  }

  void _onRealtimeUpdate(RealtimeUpdate update) {
    _alerts.update(
      update,
      audible: _selectedWorkspace && _appResumed && _calls?.active == null,
      openChat: _chatRoutes.values.lastOrNull,
    );
    if (update.data['conversation'] case final JsonObject summary
        when update.event == 'conversation.updated') {
      _rememberModeration(summary);
    }
    if (!_selectedWorkspace &&
        update.event == 'message.receive' &&
        update.data['is_own'] != true) {
      _ServerScope.of(context)?.newActivity();
    }
    if (const {
          'call.updated',
          'snapshot',
          'group.updated',
          'block.updated',
          'contact.updated',
        }.contains(update.event) &&
        (_selectedWorkspace || _calls?.onDevice == true)) {
      unawaited(_calls?.refresh());
    }
    if (update.event == 'session.unavailable') {
      final message = update.data['message'];
      if (message is String && _selectedWorkspace) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(message)));
      }
      Navigator.of(context).popUntil((route) => route.isFirst);
      widget.onLogout();
      return;
    }
    if (update.data['user_id'] case final String user
        when update.event == 'block.updated') {
      invalidatePeerAvatar(session, user);
    }
    final relevant =
        update.event == 'snapshot' ||
        switch (_tab) {
          0 =>
            update.event.startsWith('message.') ||
                update.event == 'conversation.updated' ||
                update.event == 'block.updated',
          1 => const {
            'friend_request.updated',
            'contact.updated',
            'block.updated',
          }.contains(update.event),
          _ => false,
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
    _ => Future.value({'items': <JsonObject>[]}),
  };

  Future<JsonObject> _loadConversations(int generation) async {
    Future<JsonObject> loadOnline() async {
      final page = await api.conversations(session);
      if (generation == _listGeneration) {
        for (final room in resultItems(page)) {
          _rememberModeration(room);
          _alerts.remember(room);
        }
      }
      return page;
    }

    final saved = await api.cachedConversations(session);
    if (saved == null || resultItems(saved).isEmpty) return loadOnline();
    for (final room in resultItems(saved)) {
      if (room['banned'] == true) _rememberModeration(room);
    }
    unawaited(
      loadOnline().then((online) {
        if (mounted && _tab == 0 && generation == _listGeneration) {
          setState(() {
            _rows = Future.value(online);
          });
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
      if (index == 2) _settingsProfile = api.userProfile(session);
    });
  }

  Future<void> _reload() async {
    final future = _load();
    setState(() {
      _rows = future;
    });
    try {
      await future;
    } on ImApiError {
      // The inline result shows the error.
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _realtimeRefresh?.cancel();
    unawaited(_realtimeSubscription?.cancel());
    _realtime?.close();
    _push?.dispose();
    _callOverlay?.remove();
    _callOverlay?.dispose();
    _calls?.dispose();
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

  void _rememberModeration(JsonObject room) {
    final id = room['conversation_id'];
    if (id is! String) return;
    if (room['banned'] == true) {
      _bannedConversations.add(id);
    } else if (room['banned'] == false) {
      _bannedConversations.remove(id);
    }
  }

  Future<void> _roomBan(JsonObject room, {bool exit = false}) async {
    final id = room['conversation_id'];
    if (id is String) {
      _bannedConversations.add(id);
      unawaited(api.rememberRoomBan(session, id));
    }
    if (_showingRoomBan || !mounted) return;
    _showingRoomBan = true;
    try {
      if (exit) {
        final navigator = Navigator.of(context);
        final root = Navigator.of(context, rootNavigator: true);
        if (root != navigator && _selectedWorkspace) {
          root.popUntil((route) => route.isFirst);
        }
        navigator.popUntil((route) => route.isFirst);
      }
      final label = switch (room['type']) {
        'CHANNEL' => '频道',
        'GROUP' => '群组',
        _ => '会话',
      };
      await showDialog<void>(
        context: context,
        useRootNavigator: false,
        builder: (dialog) => AlertDialog(
          title: Text('${label}已封禁'),
          content: Text('此${label}已被本节点管理员封禁，暂时无法进入。'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialog),
              child: const Text('确定'),
            ),
          ],
        ),
      );
      if (mounted && _tab == 0) await _reload();
    } finally {
      _showingRoomBan = false;
    }
  }

  Future<JsonObject?> _checkRoom(
    BuildContext source,
    JsonObject row, {
    bool exitIfBanned = false,
  }) async {
    if (_checkingRoom) return null;
    _checkingRoom = true;
    final route = ModalRoute.of(source);
    bool current() => mounted && source.mounted && route?.isCurrent != false;
    var room = row;
    try {
      if (room['group_id'] == null) {
        // Older group call records only carry the conversation ID.
        final id = room['conversation_id'];
        String? cursor;
        do {
          final page = await api.conversations(session, page: cursor);
          final match = resultItems(page)
              .where((item) => item['conversation_id'] == id)
              .firstOrNull;
          if (match != null) {
            room = {...room, ...match};
            break;
          }
          cursor = page['next_page_token'] as String?;
        } while (cursor != null && current());
      }
      if (!current()) return null;
      if (room['banned'] == true) {
        await _roomBan(room, exit: exitIfBanned);
        return null;
      }
      final id = room['group_id'];
      if (id is! String) throw const ImApiError('RESOURCE_NOT_FOUND');
      final alreadyBanned = _bannedConversations.contains(
        room['conversation_id'],
      );
      final detail = await api.groupDetail(session, id);
      if (!current()) return null;
      if (detail['banned'] == true ||
          !alreadyBanned &&
              _bannedConversations.contains(room['conversation_id'])) {
        await _roomBan({...room, ...detail}, exit: exitIfBanned);
        return null;
      }
      final checked = {...room, ...detail};
      _rememberModeration(checked);
      return {...checked, 'can_send': _canSendInRoom(checked)};
    } on ImApiError catch (error) {
      if (!current()) return null;
      if (error.code == 'ROOM_BANNED' ||
          error.code == 'NETWORK' &&
              _bannedConversations.contains(room['conversation_id'])) {
        await _roomBan(room, exit: exitIfBanned);
      } else {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(_roomEntryError(error))));
      }
      return null;
    } finally {
      _checkingRoom = false;
    }
  }

  Future<void> _chat(
    String id,
    String title, {
    bool group = false,
    String? peer,
    String encryptionMode = 'E2EE',
    JsonObject? room,
    BuildContext? source,
    bool exitIfBanned = false,
  }) async {
    FocusScope.of(context).unfocus();
    final checked = group
        ? await _checkRoom(
            source ?? context,
            room ?? {'conversation_id': id, 'type': 'GROUP'},
            exitIfBanned: exitIfBanned,
          )
        : null;
    if (!mounted || group && checked == null) return;
    final route = MaterialPageRoute<void>(
      builder: (_) => _Conversation(
        api: api,
        session: session,
        id: id,
        title: title,
        group: group,
        room: checked,
        onBanned: (room, exit) => _roomBan(room, exit: exit),
        openRoom: (source, room, title) => _chat(
          stringField(room, 'conversation_id'),
          title,
          group: true,
          room: room,
          encryptionMode: _chatMode(room),
          source: source,
          exitIfBanned: room['conversation_id'] == id,
        ),
        peer: peer,
        encryptionMode: encryptionMode,
        realtime: _realtime?.updates,
        recordHistory: _realtime?.recordHistory,
        calls: _calls,
      ),
    );
    _chatRoutes[route] = id;
    try {
      await Navigator.of(context).push<void>(route);
    } finally {
      _chatRoutes.remove(route);
    }
    if (mounted && _tab == 0) await _reload();
  }

  String _profileLabel(JsonObject row) => _usernameLabel(
    row['display_name'],
    fallback: _usernameLabel(row['username']),
  );

  Future<void> _openContactChat(JsonObject row, String mode) async {
    if (_openingContactChat) return;
    _openingContactChat = true;
    try {
      final user = stringField(row, 'user_id');
      final id = await api.openDirect(session, user, encryptionMode: mode);
      if (mounted && _tab == 1 && ModalRoute.of(context)?.isCurrent == true) {
        await _chat(id, _profileLabel(row), peer: user, encryptionMode: mode);
      }
    } on ImApiError catch (error) {
      if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
    } finally {
      _openingContactChat = false;
    }
  }

  Future<void> _openProfile([String? user, JsonObject? contact]) async {
    final message = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (route) => UserProfilePage(
          api: api,
          session: session,
          user: user,
          onMessage: contact == null ? null : () => Navigator.pop(route, true),
        ),
      ),
    );
    if (!mounted) return;
    if (message == true && contact != null) {
      await _openContactChat(contact, api.defaultChatMode);
    } else if (user == null && _tab == 2) {
      setState(() {
        _settingsProfile = api.userProfile(session);
      });
    }
  }

  Future<void> _openGroup(
    String id, {
    bool channel = false,
    JsonObject? row,
  }) async {
    FocusScope.of(context).unfocus();
    final checked = await _checkRoom(context, {
      'group_id': id,
      'type': channel ? 'CHANNEL' : 'GROUP',
      ...?row,
    });
    if (!mounted || checked == null) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (route) => _GroupDetails(
          api: api,
          session: session,
          id: id,
          channel: channel,
          onBanned: () => _roomBan(checked, exit: true),
          detail: checked,
          updates: _realtime?.updates,
          openConversation: (room) {
            unawaited(
              _chat(
                stringField(room, 'conversation_id'),
                '${room['topic_title'] ?? room['name']}',
                group: true,
                encryptionMode: _chatMode(room),
                room: {...room, 'can_send': _canSendInRoom(room)},
                source: route,
                exitIfBanned: true,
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
    setState(() => _creatingGroup = true);
    try {
      final result = await Navigator.of(context).push<(JsonObject, String)>(
        MaterialPageRoute(
          builder: (_) => _CreateGroupPage(
            channel: channel,
            create: (name, description) => api.createGroup(
              session,
              name,
              description,
              type: channel ? 'CHANNEL' : 'GROUP',
            ),
          ),
        ),
      );
      if (!mounted || result == null) return;
      final (group, title) = result;
      if (group['conversation_id'] case final String conversation
          when group['encryption_mode'] == 'CLOUD' ||
              group['crypto_protocol'] == 'MLS_1') {
        await _chat(
          conversation,
          title,
          group: true,
          encryptionMode: _chatMode(group),
          room: {...group, 'role': 'OWNER', 'can_send': true},
        );
      } else {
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
    try {
      final token = api.roomInviteToken(query);
      final JsonObject? room = token != null
          ? await api.previewRoomLink(session, token)
          : resultItems(await api.discoverRooms(session, query)).firstOrNull;
      if (!mounted) return;
      if (room == null) {
        ScaffoldMessenger.of(context)
            .showSnackBar(const SnackBar(content: Text('未找到公开会话')));
        return;
      }
      if (room['banned'] == true) {
        await _roomBan(room);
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
          row: room,
        );
      }
    } on ImApiError catch (error) {
      if (mounted && error.code == 'ROOM_BANNED') {
        await _roomBan({});
      } else if (mounted)
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(_roomEntryError(error))));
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

  Future<void> _composeNew() async {
    FocusScope.of(context).unfocus();
    final choice = await _showActions(context, '发起会话', [
      _choice('direct', '发消息', Icons.person_outline),
      _choice('group', '新建群聊', Icons.group_add_outlined),
      _choice('channel', '新建频道', Icons.campaign_outlined),
      _choice('join', '查找或加入', Icons.link_outlined),
      _choice('invites', '群邀请', Icons.mail_outline),
    ]);
    if (!mounted) return;
    switch (choice) {
      case 'direct':
        _selectTab(1);
      case 'group':
        await _createGroup();
      case 'channel':
        await _createGroup(channel: true);
      case 'join':
        await _joinRoom();
      case 'invites':
        await _openGroupInvites();
    }
  }

  Future<void> _contactAction(String user, String operation) async {
    final remove = operation == '移除好友';
    final confirmed = await _confirmOperation(
      context,
      operation,
      action: remove ? '移除' : '拉黑',
      detail: remove ? '移除后，重新建立好友关系需要再次发送好友申请。' : '拉黑后，你们无法互发好友申请或私聊消息。',
      destructive: true,
    );
    if (!confirmed || !mounted) return;
    await _action(() async {
      if (remove) {
        await api.removeContact(session, user);
      } else {
        await api.setBlocked(session, user, true);
        invalidatePeerAvatar(session, user);
      }
    }, '已${operation}');
  }

  Future<void> _loadMoreRows(JsonObject current, String token) async {
    final tab = _tab;
    final source = _rows;
    if (identical(_pagingSource, source)) return;
    setState(() {
      _pagingSource = source;
    });
    try {
      final tail = tab == 0
          ? await api.conversations(session, page: token)
          : await api.contacts(session, page: token);
      if (!mounted || _tab != tab || !identical(source, _rows)) return;
      if (tab == 0) resultItems(tail).forEach(_alerts.remember);
      final key = tab == 0 ? 'conversation_id' : 'user_id';
      final rows = {
        for (final row in [...resultItems(current), ...resultItems(tail)])
          row[key]: row,
      };
      setState(() {
        _rows = Future.value({...tail, 'items': rows.values.toList()});
      });
    } on ImApiError catch (error) {
      if (mounted && _tab == tab && identical(source, _rows)) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.message)));
      }
    } finally {
      if (mounted && identical(_pagingSource, source)) {
        setState(() => _pagingSource = null);
      }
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
  Widget build(BuildContext context) => ChatScaffold(
    directory: true,
    appBar: AppBar(
      primary: false,
      backgroundColor: Colors.transparent,
      surfaceTintColor: Colors.transparent,
      centerTitle: false,
      title: Text(
        ['会话', '联系人', '设置'][_tab],
        style: Theme.of(context).textTheme.titleLarge
            ?.copyWith(fontWeight: FontWeight.w600),
      ),
      actions: [
        const _ServerLink(),
        if (_tab == 0)
          IconButton(
            tooltip: '发起会话',
            onPressed: _creatingGroup ? null : _composeNew,
            icon: const Icon(Icons.edit_outlined),
          ),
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
                enabledBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(24),
                  borderSide: BorderSide(
                    color: Theme.of(context).colorScheme.outlineVariant,
                  ),
                ),
                focusedBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(24),
                  borderSide: BorderSide(
                    color: Theme.of(context).colorScheme.primary,
                    width: 2,
                  ),
                ),
                prefixIcon: const Icon(Icons.search),
                suffixIcon: _chatSearch.text.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清空会话搜索',
                        onPressed: () => setState(_chatSearch.clear),
                        icon: const Icon(Icons.close),
                      ),
                fillColor: Theme.of(context).colorScheme.surface
                    .withValues(alpha: 0.85),
              ),
            ),
            const SizedBox(height: 8),
            DefaultTabController(
              length: _ChatFilter.values.length,
              initialIndex: _chatFilter.index,
              child: TabBar(
                isScrollable: true,
                tabAlignment: TabAlignment.start,
                indicatorSize: TabBarIndicatorSize.label,
                labelColor: Theme.of(context).colorScheme.primary,
                dividerColor: Theme.of(context).colorScheme.outlineVariant,
                unselectedLabelColor: Theme.of(context)
                    .colorScheme
                    .onSurfaceVariant,
                onTap: (index) =>
                    setState(() => _chatFilter = _ChatFilter.values[index]),
                tabs: [
                  for (final filter in _ChatFilter.values)
                    Tab(text: filter.label),
                ],
              ),
            ),
            const SizedBox(height: 4),
          ],
          if (_tab == 1) ...[
            TextField(
              controller: _query,
              textInputAction: TextInputAction.search,
              onChanged: (_) => setState(() => _results = null),
              onSubmitted: (_) => unawaited(_search()),
              decoration: InputDecoration(
                labelText: '搜索用户名或用户 ID',
                suffixIcon: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (_query.text.isNotEmpty)
                      IconButton(
                        tooltip: '清空用户搜索',
                        onPressed: () => setState(() {
                          _query.clear();
                          _results = null;
                        }),
                        icon: const Icon(Icons.close),
                      ),
                    IconButton(
                      tooltip: '搜索',
                      onPressed: _query.text.trim().isEmpty ? null : _search,
                      icon: const Icon(Icons.search),
                    ),
                  ],
                ),
              ),
            ),
            if (_results case final results?) ...[
              _sectionTitle('搜索结果'),
              _Rows(
                key: ObjectKey(results),
                rows: results,
                empty: '未找到用户',
                onRetry: _search,
                builder: (row) => _contactTile(row, search: results),
              ),
            ],
            const SizedBox(height: 6),
            _settingsTile(Icons.mail_outline, '好友申请', () {
              unawaited(
                _openDirectoryPage(
                  _FriendRequestsPage(api, session, _realtime?.updates),
                ),
              );
            }),
            if (_results != null) _sectionTitle('已有联系人'),
          ],
          if (_tab == 2) ..._settings(),
          if (_tab != 2)
            _Rows(
              key: ValueKey(_tab),
              rows: _rows,
              onRetry: _reload,
              transform: _tab == 0 ? _filterChats : null,
              footer: (page) {
                final token = page['next_page_token'];
                if (token is! String || token.isEmpty) {
                  return const SizedBox.shrink();
                }
                final loading = identical(_pagingSource, _rows);
                return TextButton(
                  onPressed: loading ? null : () => _loadMoreRows(page, token),
                  child: Text(loading ? '正在加载…' : '加载更多'),
                );
              },
              empty: [
                _chatFilter != _ChatFilter.all ||
                        _chatSearch.text.trim().isNotEmpty
                    ? '当前列表没有匹配的会话'
                    : '暂无会话，可从联系人发起聊天',
                '暂无联系人',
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
                      key: ValueKey(id),
                      minTileHeight: 68,
                      contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                      leading: _ChatAvatar(
                        title,
                        group: isGroup,
                        channel: row['type'] == 'CHANNEL',
                        photo: _peerPhoto(api, session, row['peer_user_id']),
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
                          else if (row['crypto_protocol'] == 'MLS_1')
                            '端到端加密'
                          else if (row['encryption_mode'] == 'CLOUD')
                            '云聊天'
                          else
                            '秘密聊天（联调）',
                          if (row['pinned'] == true) '已置顶',
                          if (row['muted'] == true) '免打扰',
                          if (row['banned'] == true)
                            '已封禁'
                          else if (row['publishing_paused'] == true)
                            '已暂停发布',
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
                                  color: row['muted'] == true
                                      ? Theme.of(context)
                                            .colorScheme
                                            .surfaceContainerLow
                                      : Theme.of(context).colorScheme.primary,
                                  borderRadius: BorderRadius.circular(16),
                                ),
                                child: Text(
                                  unread > 99 ? '99+' : '$unread',
                                  textAlign: TextAlign.center,
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: row['muted'] == true
                                        ? Theme.of(context)
                                              .colorScheme
                                              .onSurfaceVariant
                                        : Theme.of(context)
                                              .colorScheme
                                              .onPrimary,
                                  ),
                                ),
                              ),
                            ),
                          IconButton(
                            tooltip: '会话设置',
                            onPressed: () => _showChatOptions(row, title),
                            icon: const Icon(Icons.more_horiz, size: 18),
                          ),
                        ],
                      ),
                      onLongPress: () => _showChatOptions(row, title),
                      onTap:
                          groupId is String &&
                              row['encryption_mode'] != 'CLOUD' &&
                              row['crypto_protocol'] != 'MLS_1'
                          ? () => _openGroup(
                              groupId,
                              channel: row['type'] == 'CHANNEL',
                              row: row,
                            )
                          : () => _chat(
                              id,
                              title,
                              group: isGroup,
                              room: isGroup ? row : null,
                              peer: row['peer_user_id'] as String?,
                              encryptionMode: _chatMode(row),
                            ),
                    );
                  case 1:
                    return _contactTile(row);
                  default:
                    return const SizedBox.shrink();
                }
              },
            ),
        ],
      ),
    ),
    bottomNavigationBar: SafeArea(
      top: false,
      minimum: const EdgeInsets.fromLTRB(12, 4, 12, 8),
      child: FrostedPanel(
        child: NavigationBar(
          backgroundColor: Colors.transparent,
          elevation: 0,
          selectedIndex: _tab,
          onDestinationSelected: _selectTab,
          destinations: const [
            NavigationDestination(
              icon: Icon(Icons.chat_bubble_outline),
              selectedIcon: Icon(Icons.chat_bubble),
              label: '会话',
            ),
            NavigationDestination(
              icon: Icon(Icons.people_outline),
              selectedIcon: Icon(Icons.people),
              label: '联系人',
            ),
            NavigationDestination(
              icon: Icon(Icons.settings_outlined),
              selectedIcon: Icon(Icons.settings),
              label: '设置',
            ),
          ],
        ),
      ),
    ),
  );

  Widget _settingsTile(
    IconData icon,
    String title,
    VoidCallback onTap, {
    String? detail,
  }) => ListTile(
    leading: Icon(icon),
    title: Text(title),
    subtitle: detail == null ? null : Text(detail),
    trailing: const Icon(Icons.chevron_right),
    onTap: onTap,
  );

  Widget _sectionTitle(String label) => Padding(
    padding: const EdgeInsets.fromLTRB(4, 12, 4, 4),
    child: Semantics(
      header: true,
      child: Text(label, style: Theme.of(context).textTheme.titleSmall),
    ),
  );

  Widget _contactTile(JsonObject row, {Future<JsonObject>? search}) {
    final user = stringField(row, 'user_id');
    final title = _profileLabel(row);
    final username = row['username'];
    final inviting = _invitingContacts.contains(user);
    return ListTile(
      key: ValueKey(user),
      leading: _ChatAvatar(title, photo: _peerPhoto(api, session, user)),
      title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: username is String && username.isNotEmpty && username != title
          ? Text('@$username', maxLines: 1, overflow: TextOverflow.ellipsis)
          : null,
      trailing: search == null
          ? IconButton(
              tooltip: '联系人操作',
              icon: const Icon(Icons.more_horiz, size: 18),
              onPressed: () => _showContactOptions(row),
            )
          : TextButton(
              onPressed: inviting ? null : () => _inviteContact(user, search),
              child: Text(inviting ? '提交中…' : '添加'),
            ),
      onLongPress: search == null ? () => _showContactOptions(row) : null,
      onTap: search == null
          ? () => _openContactChat(row, api.defaultChatMode)
          : () {
              if (identical(search, _results)) unawaited(_openProfile(user));
            },
    );
  }

  Future<void> _search() async {
    final query = _query.text.trim();
    if (query.isEmpty) return;
    final search = api.searchUser(session, query);
    setState(() {
      _results = search;
    });
    try {
      await search;
    } on Exception {
      // The search results show the error inline.
    }
  }

  Future<void> _inviteContact(String user, Future<JsonObject> search) async {
    if (!identical(search, _results) || _invitingContacts.contains(user))
      return;
    setState(() => _invitingContacts.add(user));
    try {
      await _action(() => api.invite(session, user), '申请已提交');
    } finally {
      if (mounted) setState(() => _invitingContacts.remove(user));
    }
  }

  Future<void> _showChatOptions(JsonObject row, String title) async {
    final choice = await _showActions(context, title, [
      _choice(
        'pin',
        row['pinned'] == true ? '取消置顶' : '置顶',
        Icons.push_pin_outlined,
      ),
      _choice(
        'mute',
        row['muted'] == true ? '关闭免打扰' : '开启免打扰',
        Icons.notifications_off_outlined,
      ),
    ]);
    if (!mounted || choice == null) return;
    await _action(() async {
      final settings = await api.updateConversationSettings(
        session,
        stringField(row, 'conversation_id'),
        pinned: choice == 'pin' ? row['pinned'] != true : null,
        muted: choice == 'mute' ? row['muted'] != true : null,
      );
      if (mounted) _alerts.remember({...row, ...settings});
    }, '会话设置已更新');
  }

  Future<void> _showContactOptions(JsonObject row) async {
    final user = stringField(row, 'user_id');
    final choice = await _showActions(context, _profileLabel(row), [
      _choice('profile', '查看资料', Icons.person_outline),
      if (api.signedDevices) _choice('cloud', '打开云聊天', Icons.cloud_outlined),
      if (api.allowFixture) _choice('secret', '打开秘密聊天（联调）', Icons.lock_outline),
      _choice('report', '举报用户', Icons.flag_outlined),
      _choice('移除好友', '移除好友', Icons.person_remove_outlined, danger: true),
      _choice('拉黑', '拉黑', Icons.block_outlined, danger: true),
    ]);
    if (!mounted || choice == null) return;
    switch (choice) {
      case 'profile':
        await _openProfile(user, row);
      case 'cloud':
        await _openContactChat(row, 'CLOUD');
      case 'secret':
        await _openContactChat(row, 'E2EE');
      case 'report':
        await _openReport(context, api, session, 'USER', user);
      default:
        await _contactAction(user, choice);
    }
  }

  Future<void> _openDirectoryPage(Widget page) async {
    await Navigator.of(context)
        .push<void>(MaterialPageRoute(builder: (_) => page));
    if (mounted) await _reload();
  }

  Future<void> _chooseAppearance() async {
    final selected = await showModalBottomSheet<ThemeMode>(
      context: context,
      showDragHandle: true,
      useSafeArea: true,
      backgroundColor: Theme.of(context).colorScheme.surface,
      builder: (sheet) {
        final theme = Theme.of(sheet);
        return SafeArea(
          top: false,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                  child: Text('外观设置', style: theme.textTheme.titleMedium),
                ),
                for (final mode in ThemeMode.values)
                  ListTile(
                    leading: Icon(switch (mode) {
                      ThemeMode.system => Icons.brightness_auto_outlined,
                      ThemeMode.light => Icons.light_mode_outlined,
                      ThemeMode.dark => Icons.dark_mode_outlined,
                    }),
                    title: Text(_themeModeLabel(mode)),
                    selected: mode == widget.themeMode,
                    selectedTileColor: theme.colorScheme.primaryContainer,
                    selectedColor: theme.colorScheme.onPrimaryContainer,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(8),
                    ),
                    trailing: mode == widget.themeMode
                        ? const Icon(Icons.check)
                        : null,
                    onTap: () => Navigator.pop(sheet, mode),
                  ),
              ],
            ),
          ),
        );
      },
    );
    if (selected == null || !mounted) return;
    final saved = await widget.onAppearanceChanged(selected);
    if (!saved && mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('已切换主题，未能保存本设备的主题偏好。')));
    }
  }

  Future<void> _chooseSkin() async {
    final scope = SkinScope.maybeOf(context)!;
    final selected = await showModalBottomSheet<AppSkin>(
      context: context,
      showDragHandle: true,
      useSafeArea: true,
      builder: (sheet) {
        final theme = Theme.of(sheet);
        return SafeArea(
          top: false,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                  child: Text('选择皮肤', style: theme.textTheme.titleMedium),
                ),
                for (final skin in AppSkin.values)
                  ListTile(
                    minTileHeight: 68,
                    leading: ClipRRect(
                      borderRadius: BorderRadius.circular(8),
                      child: Image.asset(
                        skin.wallpaper(theme.brightness),
                        width: 66,
                        height: 44,
                        fit: BoxFit.cover,
                        excludeFromSemantics: true,
                      ),
                    ),
                    title: Text(skin.label),
                    selected: skin == scope.skin,
                    trailing: skin == scope.skin
                        ? const Icon(Icons.check)
                        : null,
                    onTap: () => Navigator.pop(sheet, skin),
                  ),
              ],
            ),
          ),
        );
      },
    );
    if (selected == null || !mounted) return;
    final saved = await scope.change(selected);
    if (!saved && mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('已切换皮肤，未能保存本设备的皮肤偏好。')));
    }
  }

  Widget _usageSettings(_Calls? calls) {
    final showCalls = calls?.enabled == true;
    if (!showCalls && !api.supportsOfflineCache) {
      return const SizedBox.shrink();
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _sectionTitle('通话与存储'),
        if (calls != null && showCalls)
          _settingsTile(Icons.call_outlined, '通话记录', () {
            Navigator.of(context).push<void>(
              MaterialPageRoute(
                builder: (route) => _CallHistory(
                  calls,
                  (record) => _chat(
                    stringField(record, 'conversation_id'),
                    stringField(record, 'title'),
                    group: record['kind'] == 'GROUP',
                    source: route,
                    peer: record['peer_user_id'] as String?,
                    encryptionMode: 'CLOUD',
                  ),
                ),
              ),
            );
          }),
        if (api.supportsOfflineCache)
          _settingsTile(Icons.storage_outlined, '清理媒体缓存', () {
            unawaited(_action(() => api.clearMediaCache(session), '已清理媒体缓存'));
          }),
      ],
    );
  }

  List<Widget> _settings() => [
    Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Material(
        color: Theme.of(context).colorScheme.primaryContainer,
        borderRadius: BorderRadius.circular(14),
        child: FutureBuilder<JsonObject>(
          future: _settingsProfile,
          builder: (context, snapshot) {
            final profile = snapshot.data;
            final username = profile?['username'];
            return ListTile(
              minTileHeight: 72,
              leading: _ChatAvatar(
                profile == null ? '' : _profileLabel(profile),
                bytes: decodeProfileAvatar(profile?['avatar_png']),
                radius: 24,
              ),
              title: Text(
                profile == null ? '个人资料' : _profileLabel(profile),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontWeight: FontWeight.w700),
              ),
              subtitle: username is String
                  ? Text(
                      '@$username',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    )
                  : null,
              trailing: const Icon(Icons.chevron_right),
              onTap: () => _openProfile(),
            );
          },
        ),
      ),
    ),
    _sectionTitle('外观'),
    _settingsTile(
      Icons.layers_outlined,
      '皮肤',
      _chooseSkin,
      detail: SkinScope.maybeOf(context)!.skin.label,
    ),
    _settingsTile(
      Icons.palette_outlined,
      '主题',
      _chooseAppearance,
      detail: _themeModeLabel(widget.themeMode),
    ),
    if (_push case final push?)
      ListenableBuilder(
        listenable: push,
        builder: (context, _) => SwitchListTile(
          title: const Text('此服务器的系统通知'),
          subtitle: Text(push.status),
          value: push.enabled,
          onChanged: push.busy ? null : (v) => push.refresh(enable: v),
        ),
      ),
    _sectionTitle('账号与安全'),
    _settingsTile(Icons.devices_outlined, '登录设备', () {
      unawaited(
        _openDirectoryPage(_DevicesPage(api, session, _realtime?.updates)),
      );
    }),
    _settingsTile(Icons.block_outlined, '黑名单', () {
      unawaited(
        _openDirectoryPage(
          _BlockedUsers(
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
    if (api.allowFixture || api.signedDevices) ...[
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
    if (_calls case final calls?)
      ListenableBuilder(
        listenable: calls,
        builder: (context, _) => _usageSettings(calls),
      )
    else
      _usageSettings(null),
    const Divider(height: 24),
    ListTile(
      leading: const Icon(Icons.logout),
      textColor: Theme.of(context).colorScheme.error,
      iconColor: Theme.of(context).colorScheme.error,
      title: const Text('退出登录'),
      onTap: () async {
        if (await _confirmOperation(
              context,
              '退出登录',
              action: '退出',
              destructive: true,
              detail: '退出后将清除此设备保存的登录状态和云聊天缓存。',
            ) &&
            mounted)
          widget.onLogout();
      },
    ),
  ];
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
    setState(() {
      _rows = future;
    });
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
      final user = stringField(row, 'user_id');
      await widget.api.setBlocked(widget.session, user, false);
      invalidatePeerAvatar(widget.session, user);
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
    backgroundColor: Theme.of(context).colorScheme.surface,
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
  const _ApprovalDialog({
    this.deviceName,
    this.fingerprint,
    required this.signed,
  });
  final bool signed;
  final String? deviceName;
  final String? fingerprint;

  @override
  State<_ApprovalDialog> createState() => _ApprovalDialogState();
}

class _ApprovalDialogState extends State<_ApprovalDialog> {
  String _verification = '';
  String _fingerprint = '';

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.signed ? '批准设备' : '联调批准设备'),
    scrollable: true,
    content: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (widget.deviceName case final name?)
          Text('批准设备 $name', style: Theme.of(context).textTheme.titleSmall),
        const Text('请在待验证设备上核对授权资料，再输入验证 ID。'),
        if (widget.fingerprint case final fingerprint? when !widget.signed)
          SelectableText('指纹 · $fingerprint'),
        const SizedBox(height: 12),
        TextField(
          autofocus: true,
          decoration: const InputDecoration(labelText: '待验证设备显示的验证 ID'),
          onChanged: (value) => setState(() => _verification = value.trim()),
        ),
        if (widget.signed)
          TextField(
            autocorrect: false,
            decoration: const InputDecoration(labelText: '待验证设备显示的指纹'),
            onChanged: (value) =>
                setState(() => _fingerprint = value.trim().toLowerCase()),
          ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed:
            _verification.isEmpty ||
                (widget.signed &&
                    !RegExp(r'^[0-9a-f]{64}$').hasMatch(_fingerprint))
            ? null
            : () => Navigator.pop(context, (_verification, _fingerprint)),
        child: const Text('批准'),
      ),
    ],
  );
}

String _usernameLabel(Object? value, {String fallback = '用户名暂不可用'}) =>
    value is String && value.isNotEmpty ? value : fallback;

String _roomEntryError(ImApiError error) =>
    error.code == 'NETWORK' ? '无法连接节点确认此会话的状态，请联网后重试。' : error.message;

bool _canSendInRoom(JsonObject room) =>
    room['banned'] != true &&
    room['publishing_paused'] != true &&
    switch (room['role']) {
      'OWNER' || 'ADMIN' => true,
      'MEMBER' => room['type'] == 'GROUP' && room['members_can_send'] == true,
      _ => room['can_send'] == true,
    };

String _chatMode(JsonObject row) => row['crypto_protocol'] == 'MLS_1'
    ? 'MLS_1'
    : row['encryption_mode'] as String? ?? 'E2EE';

String _conversationTitle(JsonObject row) =>
    row['type'] == 'GROUP' || row['type'] == 'CHANNEL'
    ? _usernameLabel(row['group_name'], fallback: '群聊')
    : _usernameLabel(
        row['peer_username'],
        fallback: _usernameLabel(row['title'], fallback: '单聊'),
      );

Future<Uint8List?>? _peerPhoto(ImApi api, Session session, Object? user) =>
    user is String ? loadPeerAvatar(api, session, user) : null;

class _ChatAvatar extends StatelessWidget {
  const _ChatAvatar(
    this.title, {
    this.group = false,
    this.channel = false,
    this.radius = 20,
    this.photo,
    this.bytes,
  });

  final String title;
  final bool group;
  final bool channel;
  final double radius;
  final Future<Uint8List?>? photo;
  final Uint8List? bytes;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final pending = photo;
    if (pending != null) {
      return FutureBuilder<Uint8List?>(
        future: pending,
        builder: (context, snapshot) => _avatar(
          colors,
          snapshot.connectionState == ConnectionState.done
              ? snapshot.data
              : null,
        ),
      );
    }
    return _avatar(colors, bytes);
  }

  Widget _avatar(ColorScheme colors, Uint8List? image) {
    final label = title.trim();
    return ExcludeSemantics(
      child: CircleAvatar(
        radius: radius,
        backgroundColor: group
            ? colors.surfaceContainerLow
            : colors.primaryContainer,
        foregroundColor: group ? colors.onSurface : colors.onPrimaryContainer,
        foregroundImage: image == null ? null : MemoryImage(image),
        onForegroundImageError: image == null ? null : (_, _) {},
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
    this.onRetry,
  });
  final Future<JsonObject> rows;
  final String empty;
  final Widget Function(JsonObject) builder;
  final Widget Function(JsonObject)? footer;
  final Iterable<JsonObject> Function(Iterable<JsonObject>)? transform;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) => FutureBuilder<JsonObject>(
    future: rows,
    builder: (_, state) {
      if (state.connectionState == ConnectionState.waiting && !state.hasData) {
        return const LinearProgressIndicator();
      }
      if (state.hasError) {
        final error = state.error;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _Status(
              error is ImApiError ? error.message : '无法加载，请刷新重试。',
              error: true,
            ),
            if (onRetry != null)
              TextButton(onPressed: onRetry, child: const Text('重试')),
          ],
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
                style: TextStyle(
                  color: Theme.of(context).colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          for (final row in visible) ...[
            builder(row),
            const Divider(height: 1),
          ],
          if (footer != null && state.connectionState == ConnectionState.done)
            footer!(data),
        ],
      );
    },
  );
}

Future<bool> _confirmOperation(
  BuildContext context,
  String operation, {
  String action = '确认',
  String? detail,
  bool destructive = false,
}) async =>
    await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text('确认${operation}？'),
        content: detail == null ? null : Text(detail),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog, false),
            child: const Text('取消'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(dialog, true),
            style: destructive
                ? TextButton.styleFrom(
                    foregroundColor: Theme.of(dialog).colorScheme.error,
                  )
                : null,
            child: Text(action),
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
    required this.onBanned,
    required this.openRoom,
    this.room,
    this.peer,
    this.realtime,
    this.recordHistory,
    this.calls,
  });
  final ImApi api;
  final Session session;
  final String id;
  final String title;
  final bool group;
  final String encryptionMode;
  final Future<void> Function(JsonObject, bool exit) onBanned;
  final Future<void> Function(BuildContext, JsonObject, String) openRoom;
  final JsonObject? room;
  final String? peer;
  final Stream<RealtimeUpdate>? realtime;
  final void Function(List<JsonObject>)? recordHistory;
  final _Calls? calls;

  @override
  State<_Conversation> createState() => _ConversationState();
}

class _ConversationState extends State<_Conversation>
    with WidgetsBindingObserver {
  final _composer = TextEditingController();
  final _selection = <AlbumSelection>[];
  bool _picking = false;
  final _composerFocus = FocusNode();
  String? _mentionQuery;
  Future<JsonObject?>? _mentionMembers;
  bool _composerHasText = false;
  late JsonObject? _room = widget.room;
  int _roomRefreshGeneration = 0;
  bool _banned = false;
  JsonObject? _reply;
  bool get _channel => _room?['type'] == 'CHANNEL';
  bool get _manager => const {'OWNER', 'ADMIN'}.contains(_room?['role']);
  bool get _mlsChat => widget.encryptionMode == 'MLS_1';
  String? _mlsStatus;
  bool _mlsPreparing = false;
  List<MlsPeer> _unverified = [];
  final _cleartext = <String, String>{};
  bool get _canSend =>
      !widget.group ||
      !_banned &&
          _room?['publishing_paused'] != true &&
          _room?['can_send'] == true;
  String? get _groupId => _room?['group_id'] as String?;
  String? get _topicId => widget.room?['topic_id'] as String?;
  String? get _discussionPost => widget.room?['reply_to'] as String?;
  String? get _draftScope => _topicId ?? _discussionPost;
  final _historyScroll = ScrollController();
  final _ownMessages = <String, String>{};
  final _inlinePlayback = InlineVideoPlayback();
  VoidCallback? _checkOpenGallery;
  final _voicePlayback = ValueNotifier<Object?>(null);
  final _messageIndex = <String, JsonObject>{};
  final _mediaCache = MessageMediaCache();
  final _messageChanges = <String, JsonObject?>{};
  bool _changingMessage = false;
  final _forwardRequests = <(String, String), String>{};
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
  bool _composerReady = false;
  bool _showLatest = false;
  bool _inCall = false;
  bool _workspaceVisible = true;
  bool get _viewed =>
      _workspaceVisible &&
      ModalRoute.of(context)?.isCurrent == true &&
      (WidgetsBinding.instance.lifecycleState == null ||
          WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed);

  @override
  void initState() {
    super.initState();
    _composer.addListener(_updateComposeMode);
    _composerFocus.addListener(_updateComposeMode);
    _inCall = widget.calls?.onDevice == true;
    if (_inCall) _inlinePlayback.setForeground(false);
    widget.calls?.addListener(_callActivity);
    WidgetsBinding.instance.addObserver(this);
    _realtimeSubscription = widget.realtime?.listen(_onRealtimeUpdate);
    _composerReady =
        widget.api.hasCachedSession(widget.session) &&
        (widget.api.allowFixture || widget.encryptionMode == 'CLOUD');
    unawaited(_refresh());
    if (_mlsChat) unawaited(_prepareEncrypted());
    if (widget.api.allowFixture ||
        widget.api.signedDevices && widget.encryptionMode == 'CLOUD')
      unawaited(_restoreComposer());
  }

  Future<void> _prepareEncrypted({bool confirm = false}) async {
    if (_mlsPreparing) return;
    setState(() {
      _mlsPreparing = true;
      _mlsStatus = null;
    });
    final api = widget.api;
    try {
      if (confirm && _unverified.isNotEmpty) {
        final reviewed = List<MlsPeer>.of(_unverified);
        final allow = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('核对设备指纹'),
            scrollable: true,
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('请通过可信渠道与成员核对以下设备。'),
                for (final peer in reviewed)
                  Padding(
                    padding: const EdgeInsets.only(top: 12),
                    child: SelectableText(
                      '${peer.userId} · ${peer.deviceId}\n${peer.fingerprint}',
                    ),
                  ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(context, true),
                child: const Text('已核对全部指纹'),
              ),
            ],
          ),
        );
        if (allow != true || !mounted) return;
        await api.trustPeers(widget.session, widget.id, reviewed);
      }
      await api.replenishPackages(widget.session);
      final peers = await api.unverifiedPeers(widget.session, widget.id);
      if (!mounted) return;
      setState(() => _unverified = peers);
      if (peers.isNotEmpty) throw const ImApiError('MLS_TRUST_REQUIRED');
      await api.prepareMls(widget.session, widget.id);
      if (!mounted) return;
      await _restoreComposer();
      if (mounted) await _refresh();
    } on ImApiError catch (error) {
      if (_handleBan(error)) return;
      if (mounted)
        setState(() {
          _mlsStatus = error.message;
          _composerReady = false;
        });
    } finally {
      if (mounted) setState(() => _mlsPreparing = false);
    }
  }

  void _updateComposeMode() {
    final hasText = _composer.text.trim().isNotEmpty;
    final query = _mentionToken()?.query;
    if (!mounted || (_composerHasText == hasText && _mentionQuery == query))
      return;
    setState(() {
      _composerHasText = hasText;
      _mentionQuery = query;
      if (query != null) _mentionMembers ??= _loadMentionMembers(_groupId!);
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final selected = _ServerScope.of(context)?.selected ?? true;
    if (_workspaceVisible == selected) return;
    _workspaceVisible = selected;
    if (!selected) _voicePlayback.value = null;
    _syncPlayback();
    if (selected) _queueRealtimeRead();
  }

  void _syncPlayback() {
    final state = WidgetsBinding.instance.lifecycleState;
    _inlinePlayback.setForeground(
      !_inCall &&
          _workspaceVisible &&
          (state == null || state == AppLifecycleState.resumed),
    );
  }

  void _callActivity() {
    final inCall = widget.calls?.onDevice == true;
    if (!mounted || inCall == _inCall) return;
    setState(() => _inCall = inCall);
    if (inCall) _voicePlayback.value = null;
    _syncPlayback();
  }

  Future<void> _chooseAttachment() async {
    if (_picking || _sending || _pending != null) return;
    _picking = true;
    try {
      final choice = await _showActions(context, '添加附件', [
        _choice('media', '图片和视频', Icons.photo_library_outlined),
        if (_selection.isEmpty)
          _choice('file', '文件', Icons.insert_drive_file_outlined),
      ]);
      if (choice == null || !mounted) return;
      if (choice == 'file') {
        await _send(pick: FileType.any);
        return;
      }
      final files = await FilePicker.pickFiles(type: FileType.media);
      if (!mounted ||
          files.isEmpty ||
          _sending ||
          _pending != null ||
          !_canSend)
        return;
      if (files.length + _selection.length > maxAlbumItems) {
        _attachmentNotice('每条消息最多可添加 9 张图片或视频。');
        return;
      }
      for (final file in files) {
        if (attachmentMediaType(file.name) == null) {
          _attachmentNotice('此媒体格式暂不支持，请选择其他文件。');
          return;
        }
        if ((await file.length() ?? 0) > maxAttachmentSize) {
          if (mounted) _attachmentNotice('每个媒体文件不能超过 100 MB。');
          return;
        }
      }
      if (mounted && !_sending && _pending == null && _canSend) {
        setState(() => _selection.addAll(files.map(AlbumSelection.new)));
      }
    } on Exception {
      if (mounted) _attachmentNotice('无法读取所选媒体，请重试。');
    } finally {
      _picking = false;
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _inlinePlayback.setForeground(
      !_inCall && _workspaceVisible && state == AppLifecycleState.resumed,
    );
    if (state == AppLifecycleState.paused) _voicePlayback.value = null;
  }

  @override
  void didChangeMetrics() => _inlinePlayback.viewportChanged();

  Future<void> _restoreComposer() async {
    try {
      if (!_composerReady)
        await widget.api.requireMessageMode(widget.encryptionMode);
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
          } else if (draft != null) {
            final album = MediaAlbum.parse(
              widget.api.fixtureDraftText(draft),
              draft['attachment_ids'],
            );
            if (album != null) _composer.text = album.caption;
          }
          _composerReady = true;
        });
      }
    } on ImApiError catch (error) {
      if (_mlsChat && mounted) setState(() => _mlsStatus = error.message);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.calls?.removeListener(_callActivity);
    unawaited(_realtimeSubscription?.cancel());
    _readTimer?.cancel();
    _inlinePlayback.dispose();
    _voicePlayback.dispose();
    _composer.dispose();
    _composerFocus.dispose();
    _historyScroll.dispose();
    super.dispose();
  }

  Future<void> _refresh() => _loadHistory(older: false);

  Future<void> _loadHistory({required bool older}) async {
    if (_banned) return;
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
        if (!mounted || _banned) return;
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
      if (!mounted || _banned || (older && _before != before)) return;
      final items = resultItems(page);
      if (_mlsChat) {
        for (final row in items) {
          final id = row['message_id'];
          if (id is! String ||
              row['content_state'] != 'AVAILABLE' ||
              _cleartext.containsKey(id))
            continue;
          try {
            final text = await widget.api.decryptText(
              widget.session,
              widget.id,
              row,
            );
            if (!mounted) return;
            _cleartext[id] = text;
          } on ImApiError catch (e) {
            if (e.code != 'MLS_INVALID' && e.code != 'MLS_PENDING') break;
          }
        }
      }
      if (!mounted) return;
      widget.recordHistory?.call(
        _mlsChat
            ? items
                  .where((row) => _cleartext.containsKey(row['message_id']))
                  .toList()
            : items,
      );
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
          _viewed &&
          items.isNotEmpty &&
          (!_mlsChat || _cleartext.containsKey(items.first['message_id'])) &&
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
      if (_handleBan(error)) return;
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

  bool _handleBan(Object error) {
    if (!mounted ||
        error is! ImApiError ||
        error.code != 'ROOM_BANNED' ||
        !widget.group) {
      return false;
    }
    _leaveBannedRoom();
    return true;
  }

  void _leaveBannedRoom() {
    if (!mounted || _banned || ModalRoute.of(context)?.isActive != true) return;
    setState(() => _banned = true);
    _voicePlayback.value = null;
    _inlinePlayback.setForeground(false);
    unawaited(widget.onBanned({...?_room, 'conversation_id': widget.id}, true));
  }

  void _forgetMessageMedia(String id, JsonObject? row) {
    _mediaCache.forget(id);
    if (row?['attachment_ids'] case final List ids) {
      _inlinePlayback.thumbnails.forgetAttachments(ids.whereType<String>());
    }
  }

  void _onRealtimeUpdate(RealtimeUpdate update) {
    if (_banned) return;
    if (update.data['conversation'] case final JsonObject row
        when update.event == 'conversation.updated' &&
            update.data['conversation_id'] == widget.id &&
            widget.group) {
      if (row['banned'] == true) {
        _leaveBannedRoom();
      } else {
        _roomRefreshGeneration++;
        setState(() => _room = {...?_room, ...row});
        _checkOpenGallery?.call();
      }
      return;
    }
    if (update.event == 'snapshot') {
      _reloadSnapshotHistory();
      if (_groupId != null) unawaited(_refreshRoom());
      return;
    }
    final data = update.data;
    if (update.event == 'group.updated' &&
        _groupId != null &&
        data['group_id'] == _groupId) {
      if (data['banned'] == true) {
        _leaveBannedRoom();
      } else if (data['visible'] == false) {
        setState(() {
          _roomRefreshGeneration++;
          _room = {...?_room, 'can_send': false, 'pinned_message_id': null};
          _messageIndex.clear();
          _messageChanges.clear();
          _rebuildMessageList();
          _historyError = '已退出此会话';
        });
      } else {
        if (data['publishing_paused'] case final bool paused) {
          setState(() => _room = {...?_room, 'publishing_paused': paused});
        }
        unawaited(_refreshRoom());
        if (_mlsChat) unawaited(_prepareEncrypted());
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
        if (_mlsChat) {
          _reloadSnapshotHistory();
          return;
        }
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
        _forgetMessageMedia(id, message);
        final recalled =
            <String, dynamic>{...?message, ...data, 'content_state': 'RECALLED'}
              ..remove('attachment_ids')
              ..remove('cloud_content')
              ..remove('envelope');
        setState(() {
          _cleartext.remove(id);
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
        _forgetMessageMedia(id, _messageIndex[id]);
        setState(() {
          _cleartext.remove(id);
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
    final generation = ++_roomRefreshGeneration;
    try {
      final room = await widget.api.groupDetail(widget.session, id);
      if (!mounted || generation != _roomRefreshGeneration) return;
      if (room['banned'] == true) {
        _leaveBannedRoom();
        return;
      }
      setState(() {
        _mentionMembers = _mentionToken() == null
            ? null
            : _loadMentionMembers(id);
        final updated = {...?_room, ...room};
        _room = {...updated, 'can_send': _canSendInRoom(updated)};
      });
      _checkOpenGallery?.call();
    } on ImApiError catch (error) {
      if (generation == _roomRefreshGeneration && _handleBan(error)) return;
      if (mounted &&
          generation == _roomRefreshGeneration &&
          error.status == 404)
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
      if (_mlsChat && message['content_state'] == 'AVAILABLE') {
        _cleartext[id] = await widget.api.decryptText(
          widget.session,
          widget.id,
          message,
        );
      }
      if (mounted && !_banned && ModalRoute.of(context)?.isCurrent == true)
        await showDialog<void>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('消息'),
            content: SelectableText(_summary(message)),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('关闭'),
              ),
            ],
          ),
        );
    } on ImApiError catch (error) {
      if (!mounted) return;
      if (error.code == 'ROOM_BANNED' && id == _discussionPost) {
        await _blockedReference('CHANNEL');
      } else if (!_handleBan(error)) {
        _attachmentNotice(error.message);
      }
    }
  }

  void _queueRealtimeRead() {
    if (_topicId != null || _discussionPost != null) return;
    if (_readTimer != null) return;
    _readTimer = Timer(const Duration(milliseconds: 750), () {
      _readTimer = null;
      if (!mounted ||
          _messages.isEmpty ||
          !_viewed ||
          _mlsChat && !_cleartext.containsKey(_messages.first['message_id']))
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
    if (_messageIndex.isEmpty) {
      _mediaCache.clear();
      _inlinePlayback.thumbnails.clear();
    }
    _messages = _messageIndex.values.toList()
      ..sort((a, b) => _sequence(b).compareTo(_sequence(a)));
    _messagePositions = {
      for (final (index, row) in _messages.indexed) row['message_id']!: index,
    };
    _checkOpenGallery?.call();
  }

  Future<bool> _send({FileType? pick, VoiceDraft? voice}) async {
    final message = _composer.text.trim();
    if (!_composerReady ||
        !_canSend ||
        _sending ||
        (_pending == null &&
            message.isEmpty &&
            _selection.isEmpty &&
            pick == null &&
            voice == null))
      return false;
    setState(() => _sending = true);
    try {
      if (_pending == null && _selection.isNotEmpty) {
        if (message.runes.length > maxAlbumCaption) {
          _attachmentNotice('媒体说明最多 2000 个字符。');
          return false;
        }
        final items = <JsonObject>[];
        for (final (index, selected) in _selection.indexed) {
          if (!mounted || !_canSend) return false;
          final file = selected.file;
          setState(() {
            _uploadKind = '媒体 ${index + 1}/${_selection.length}';
            _uploadPercent = null;
          });
          selected.metadata ??= await widget.api.uploadAttachment(
            widget.session,
            widget.id,
            await file.readAsBytes(),
            file.name,
            poster: await _videoPoster(
              file.path,
              image:
                  attachmentMediaType(file.name)?.startsWith('image/') == true,
            ),
            encryptionMode: widget.encryptionMode,
            onProgress: (loaded, total) {
              final percent = total > 0 ? loaded * 100 ~/ total : 0;
              if (mounted && _uploadPercent != percent)
                setState(() => _uploadPercent = percent);
            },
          );
          items.add(selected.metadata!);
        }
        if (!mounted || !_canSend) return false;
        _pending = await widget.api.fixtureMessage(
          widget.session,
          widget.id,
          albumMarker + jsonEncode({'caption': message, 'items': items}),
          attachmentIds: items.map((item) => stringField(item, 'id')).toList(),
          encryptionMode: widget.encryptionMode,
          replyTo: _discussionPost ?? _reply?['message_id'] as String?,
          topicId: _topicId ?? _reply?['topic_id'] as String?,
        );
      }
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
      final sentText = widget.api.fixtureDraftText(body);
      _ownMessages[stringField(ack, 'message_id')] = sentText;
      setState(() {
        _pending = null;
        _reply = null;
        if (sentText.startsWith(albumMarker) || body['attachment_ids'] == null)
          _composer.clear();
        _selection.clear();
      });
      await _refresh();
      return true;
    } on ImApiError catch (error) {
      if (!mounted) return false;
      if (_handleBan(error)) return false;
      if (error.code == 'ATTACHMENT_NOT_READY') {
        for (final selected in _selection) {
          selected.metadata = null;
        }
      }
      if (widget.group && error.code == 'FORBIDDEN') unawaited(_refreshRoom());
      if (_mlsChat &&
          (error.code.startsWith('MLS_') || error.code == 'STATE_CONFLICT')) {
        unawaited(_prepareEncrypted());
      }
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
    if (!await _confirmOperation(
          context,
          verb,
          action: recall ? '撤回' : '删除',
          destructive: true,
          detail: recall ? null : '对方的消息记录仍会保留。',
        ) ||
        !mounted ||
        _changingMessage)
      return;
    _changingMessage = true;
    final id = stringField(row, 'message_id');
    try {
      JsonObject? updated;
      if (recall) {
        await widget.api.recallMessage(widget.session, id);
        updated = {...row, 'content_state': 'RECALLED'}
          ..remove('attachment_ids')
          ..remove('cloud_content')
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
      _forgetMessageMedia(id, row);
      setState(() {
        _cleartext.remove(id);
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
      if (mounted && !_handleBan(error)) _attachmentNotice(error.message);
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

  bool _canDownload(JsonObject row) =>
      _room?['media_allow_download'] != false &&
      row['media_allow_download'] != false;

  Future<void> _saveMedia(JsonObject row, List<FixtureAttachment> items) async {
    final selected = items.length == 1
        ? items.single
        : await showDialog<FixtureAttachment>(
            context: context,
            builder: (context) => AlertDialog(
              title: const Text('选择要保存的媒体'),
              scrollable: true,
              content: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  for (final (i, item) in items.indexed)
                    ListTile(
                      title: Text('${i + 1}. ${item.name}'),
                      onTap: () => Navigator.pop(context, item),
                    ),
                ],
              ),
            ),
          );
    if (!mounted || selected == null) return;
    try {
      final current = _messageIndex[row['message_id']];
      if (current == null ||
          current['content_state'] == 'RECALLED' ||
          !_canDownload(current))
        throw const ImApiError('MEDIA_DOWNLOAD_FORBIDDEN');
      final bytes = await widget.api.downloadFixtureAttachment(
        widget.session,
        selected,
        export: true,
      );
      if (!mounted) return;
      final result = await FilePicker.saveFile(
        fileName: selected.name,
        bytes: bytes,
      );
      if (mounted && result != null) _attachmentNotice('媒体已保存。');
    } on ImApiError catch (error) {
      if (mounted) _attachmentNotice(error.message);
    } on Exception {
      if (mounted) _attachmentNotice('无法保存此媒体，请重试。');
    }
  }

  List<String> _shareTargets(JsonObject row) => mediaShareTargets.where((type) {
    final room = _room?['media_share_targets'];
    final message = row['media_share_targets'];
    return (room == null || room is List && room.contains(type)) &&
        (message == null || message is List && message.contains(type));
  }).toList();

  Future<void> _forwardMedia(JsonObject row, String type) async {
    if (_changingMessage || !_shareTargets(row).contains(type)) return;
    _changingMessage = true;
    try {
      final target = await showDialog<JsonObject>(
        context: context,
        builder: (_) => MediaDestinationPicker(
          api: widget.api,
          session: widget.session,
          type: type,
          currentId: widget.id,
          titleFor: _conversationTitle,
          canSend: (row) =>
              row['type'] == 'DIRECT' ||
              row['publishing_paused'] != true &&
                  (row['can_send'] as bool? ?? _canSendInRoom(row)),
        ),
      );
      if (!mounted || target == null || _banned) return;
      final sourceId = stringField(row, 'message_id');
      final current = _messageIndex[sourceId];
      if (current == null ||
          current['content_state'] == 'RECALLED' ||
          !_shareTargets(current).contains(type)) {
        throw const ImApiError('MEDIA_SHARE_FORBIDDEN');
      }
      final targetId = stringField(target, 'conversation_id');
      final key = (sourceId, targetId);
      final request = _forwardRequests.putIfAbsent(key, fixtureUuid);
      await widget.api.forwardMedia(
        widget.session,
        sourceMessage: sourceId,
        target: targetId,
        mode: _chatMode(target),
        requestId: request,
        content: _message(current),
        sourceIds: (current['attachment_ids'] as List).cast<String>(),
      );
      _forwardRequests.remove(key);
      if (mounted) _attachmentNotice('已分享到${_conversationTitle(target)}。');
    } on ImApiError catch (error) {
      if (mounted) _attachmentNotice(error.message);
    } finally {
      _changingMessage = false;
    }
  }

  Future<void> _showMessageActions(JsonObject row) async {
    final available = row['content_state'] != 'RECALLED';
    final content = _message(row);
    final parsed = _mediaContent(row, content);
    final legacy = parsed.attachment;
    final items =
        parsed.album?.items ??
        [if (legacy != null && (legacy.isImage || legacy.isVideo)) legacy];
    final media = available && items.isNotEmpty;
    final timestamp = _messageTimestamp(row);
    final recall =
        (_isOwnMessage(row) || _manager) &&
        available &&
        (_manager ||
            timestamp == null ||
            DateTime.now().difference(timestamp) < const Duration(minutes: 2));
    final choice = await _showActions(context, '消息操作', [
      if (media && _canDownload(row))
        _choice('save', '下载媒体', Icons.download_outlined),
      if (media)
        for (final type in _shareTargets(row))
          _choice(type, '分享至${mediaTargetLabel(type)}', Icons.forward_outlined),
      if (!_mlsChat &&
          !_channel &&
          _discussionPost == null &&
          _groupId != null &&
          _composerReady &&
          _canSend &&
          _pending == null &&
          !_sending &&
          available)
        _choice('reply', '回复', Icons.reply),
      if (_manager && available) ...[
        _choice(
          'pin',
          _room?['pinned_message_id'] == row['message_id'] ? '取消置顶' : '置顶消息',
          Icons.push_pin_outlined,
        ),
        if (_canSend &&
            !_mlsChat &&
            _channel &&
            (row['attachment_ids'] is! List ||
                (row['attachment_ids'] as List).isEmpty))
          _choice('edit', '编辑帖子', Icons.edit_outlined),
      ],
      if (recall) _choice('recall', '撤回', Icons.undo, danger: true),
      _choice('delete', '为自己删除', Icons.delete_outline, danger: true),
      _choice('report', '举报消息', Icons.flag_outlined),
    ]);
    if (!mounted || choice == null) return;
    switch (choice) {
      case 'save':
        await _saveMedia(row, items);
      case 'DIRECT' || 'GROUP' || 'CHANNEL':
        await _forwardMedia(row, choice);
      case 'reply':
        setState(() => _reply = row);
        _composerFocus.requestFocus();
      case 'pin':
      case 'edit':
        await _manageRoomMessage(row, choice);
      case 'report':
        final message = _message(row);
        final preview =
            _composerReady &&
                (row['content_state'] == 'AVAILABLE' ||
                    row['content_state'] == 'LOCAL_ONLY') &&
                !isAttachmentPayload(message)
            ? message
            : null;
        await _openReport(
          context,
          widget.api,
          widget.session,
          'MESSAGE',
          stringField(row, 'message_id'),
          preview: preview,
        );
      case 'delete':
      case 'recall':
        await _mutateMessage(row, choice == 'recall');
    }
  }

  Future<void> _openScopedRoom(JsonObject room, String title) =>
      widget.openRoom(context, room, title);

  Future<void> _blockedReference(String type) async {
    await _refreshRoom();
    if (mounted && !_banned && ModalRoute.of(context)?.isCurrent == true) {
      await widget.onBanned({'type': type}, false);
    }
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
      if (!mounted) return;
      if (error.code == 'ROOM_BANNED') {
        await _blockedReference('GROUP');
      } else {
        _attachmentNotice(_roomEntryError(error));
      }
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
        if (content == null || content.trim().isEmpty || !mounted || !_canSend)
          return;
        await widget.api.editChannelPost(widget.session, id, content.trim());
        await _refresh();
      }
    } on ImApiError catch (error) {
      if (mounted && !_handleBan(error)) _attachmentNotice(error.message);
    }
  }

  ({int start, int end, String query})? _mentionToken() {
    final value = _composer.value;
    if (!widget.group ||
        _channel ||
        _groupId == null ||
        !_composerFocus.hasFocus ||
        _sending ||
        _pending != null ||
        !value.selection.isValid ||
        !value.selection.isCollapsed ||
        !value.composing.isCollapsed)
      return null;
    final caret = value.selection.start;
    if (caret > value.text.length) return null;
    final match = RegExp(
      r'(?:^|[^a-z0-9_@])@([a-z0-9_]*)$',
      caseSensitive: false,
    ).firstMatch(value.text.substring(0, caret));
    if (match == null) return null;
    final query = match.group(1)!;
    final tail = RegExp(
      r'^[a-z0-9_]*',
      caseSensitive: false,
    ).firstMatch(value.text.substring(caret))!.group(0)!;
    return (
      start: caret - query.length - 1,
      end: caret + tail.length,
      query: query.toLowerCase(),
    );
  }

  void _chooseMention(String username) {
    final token = _mentionToken();
    if (token == null) return;
    final text = _composer.text;
    final hasSeparator = RegExp(r'^\s').hasMatch(text.substring(token.end));
    final mention = '@$username${hasSeparator ? '' : ' '}';
    _composer.value = TextEditingValue(
      text: text.replaceRange(token.start, token.end, mention),
      selection: TextSelection.collapsed(
        offset: token.start + mention.length + (hasSeparator ? 1 : 0),
      ),
    );
  }

  Future<JsonObject?> _loadMentionMembers(String group) async {
    try {
      return await widget.api.groupMembers(widget.session, group);
    } on ImApiError {
      return null;
    }
  }

  Widget _mentionOptions(String query) => Material(
    color: Theme.of(context).colorScheme.surface,
    child: ConstrainedBox(
      constraints: const BoxConstraints(maxHeight: 156),
      child: FutureBuilder<JsonObject?>(
        future: _mentionMembers,
        builder: (context, snapshot) {
          if (snapshot.connectionState != ConnectionState.done) {
            return const ListTile(dense: true, title: Text('正在加载成员…'));
          }
          final members = snapshot.data;
          if (members == null) {
            return TextButton(
              onPressed: () => setState(() {
                _mentionMembers = _loadMentionMembers(_groupId!);
              }),
              child: const Text('无法加载成员，点击重试'),
            );
          }
          final names =
              resultItems(members)
                  .map((row) => row['username'])
                  .whereType<String>()
                  .where((name) => name.toLowerCase().startsWith(query))
                  .toList()
                ..sort((a, b) => a.toLowerCase().compareTo(b.toLowerCase()));
          if (names.isEmpty)
            return const ListTile(dense: true, title: Text('没有匹配的成员'));
          return ListView.builder(
            padding: EdgeInsets.zero,
            shrinkWrap: true,
            itemCount: names.length,
            itemBuilder: (context, index) => ListTile(
              dense: true,
              title: Text('@${names[index]}'),
              onTap: () => _chooseMention(names[index]),
            ),
          );
        },
      ),
    ),
  );

  DateTime? _messageTimestamp(JsonObject row) {
    final value = row['committed_at'];
    return value is String ? DateTime.tryParse(value)?.toLocal() : null;
  }

  String _messageAuthor(JsonObject row, {required bool own}) {
    final sender = row['sender_user_id'];
    return _usernameLabel(
      row['sender_username'],
      fallback: own
          ? '我'
          : !widget.group && sender != null && sender == widget.peer
          ? widget.title
          : '用户名暂不可用',
    );
  }

  Future<void> _openGallery(
    JsonObject selectedRow,
    FixtureAttachment selected,
  ) async {
    final items = <MediaGalleryItem>[];
    final sources = <String, ({List ids, bool download})>{};
    final work = Stopwatch()..start();
    var initialIndex = -1;
    // History is stored newest first. Swiping left advances in reading order.
    for (final row in _messages.reversed) {
      final ids = row['attachment_ids'];
      if (ids is! List || ids.isEmpty || row['content_state'] == 'RECALLED')
        continue;
      // Decoding many older album descriptors can otherwise occupy a full frame.
      if (work.elapsedMicroseconds >= 5000) {
        await WidgetsBinding.instance.endOfFrame;
        if (!mounted || _banned || !_viewed) return;
        work.reset();
      }
      final media = _mediaContent(row, _message(row));
      final attachments =
          media.album?.items ?? [if (media.attachment case final item?) item];
      final allow = _canDownload(row);
      final id = row['message_id'] as String;
      for (final attachment in attachments) {
        if (!attachment.canPreview) continue;
        if (id == selectedRow['message_id'] && attachment.id == selected.id) {
          initialIndex = items.length;
        }
        sources[id] ??= (ids: ids, download: allow);
        items.add((attachment: attachment, allowDownload: allow));
      }
    }
    bool sourcesAvailable() {
      for (final source in sources.entries) {
        final row = _messageIndex[source.key];
        final ids = row?['attachment_ids'];
        if (row == null ||
            row['content_state'] == 'RECALLED' ||
            row['content_state'] == 'KEY_UNAVAILABLE' ||
            ids is! List ||
            !listEquals(ids, source.value.ids) ||
            _canDownload(row) != source.value.download) {
          return false;
        }
      }
      return true;
    }

    if (initialIndex < 0 || _banned || !sourcesAvailable()) return;
    _voicePlayback.value = null;
    try {
      await showMediaGallery(
        context,
        items: items,
        initialIndex: initialIndex,
        api: widget.api,
        session: widget.session,
        onOpened: (route) {
          _checkOpenGallery = () {
            if (route.isActive && !sourcesAvailable()) {
              route.navigator?.removeRoute(route);
            }
          };
        },
      );
    } finally {
      _checkOpenGallery = null;
    }
  }

  Widget _messageTile(JsonObject row, DateTime? timestamp) {
    final content = _message(row);
    final own = !_channel && _isOwnMessage(row);
    final sender = row['sender_user_id'];
    final author = _messageAuthor(row, own: own);
    final groupAuthor = widget.group && !_channel && !own && sender is String;
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final width = MediaQuery.sizeOf(context).width;
    final bubbleWidth = min(
      max(0.0, width - 28) * (width < 760 ? 0.82 : 0.72),
      560.0,
    );
    String? receipt;
    if (own && row['content_state'] != 'RECALLED') {
      final seq = _sequence(row);
      if (row['read_by_peer'] == true ||
          (seq > BigInt.zero && seq <= _peerReadThrough)) {
        receipt = '已读';
      } else if (row['delivered_at'] != null) {
        receipt = '已送达';
      }
    }
    final parsed = _composerReady
        ? _mediaContent(row, content)
        : emptyMessageMedia;
    final attachment = parsed.attachment;
    final album = parsed.album;
    final time = timestamp == null
        ? null
        : MaterialLocalizations.of(context).formatTimeOfDay(
            TimeOfDay.fromDateTime(timestamp),
            alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
          );
    final actions = IconButton(
      tooltip: '消息操作',
      onPressed: () => _showMessageActions(row),
      icon: const Icon(Icons.more_horiz, size: 20),
      color: colors.onSurfaceVariant,
    );
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Row(
        mainAxisAlignment: own
            ? MainAxisAlignment.end
            : MainAxisAlignment.start,
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          if (own) actions,
          if (groupAuthor) ...[
            _ChatAvatar(
              author,
              radius: 14,
              photo: _peerPhoto(widget.api, widget.session, sender),
            ),
            const SizedBox(width: 6),
          ],
          Flexible(
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: bubbleWidth),
              child: GestureDetector(
                onLongPress: () => _showMessageActions(row),
                excludeFromSemantics: true,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: own ? colors.primaryContainer : colors.surface,
                    border: Border.all(color: colors.outlineVariant),
                    borderRadius: BorderRadius.only(
                      topLeft: const Radius.circular(18),
                      topRight: const Radius.circular(18),
                      bottomLeft: Radius.circular(own ? 18 : 5),
                      bottomRight: Radius.circular(own ? 5 : 18),
                    ),
                  ),
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (groupAuthor)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: Text(
                              author,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.labelLarge?.copyWith(
                                color: colors.primary,
                              ),
                            ),
                          ),
                        if (row['reply_message_id'] case final String reply)
                          TextButton(
                            onPressed: () => _showRoomMessage(reply),
                            child: const Text('查看原消息'),
                          ),
                        if (album != null)
                          AlbumMessage(
                            album: album,
                            api: widget.api,
                            session: widget.session,
                            allowDownload: _canDownload(row),
                            playback: _inlinePlayback,
                            openMedia: (item) => _openGallery(row, item),
                          )
                        else if (attachment?.voiceDurationMs
                            case final duration?)
                          VoiceMessagePlayer(
                            key: ValueKey(attachment!.id),
                            durationMs: duration,
                            waveform: attachment.waveform,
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
                            allowDownload: _canDownload(row),
                            api: widget.api,
                            session: widget.session,
                            inlinePlayback: _inlinePlayback,
                            onOpenGallery: () => _openGallery(row, attachment),
                          )
                        else
                          Text(
                            isAttachmentPayload(content) ? '附件详情不可用' : content,
                            style: theme.textTheme.bodyLarge?.copyWith(
                              height: 1.5,
                            ),
                          ),
                        if (!groupAuthor ||
                            time != null ||
                            receipt != null ||
                            row['edited_at'] != null)
                          Padding(
                            padding: const EdgeInsets.only(top: 4),
                            child: DefaultTextStyle(
                              style: theme.textTheme.bodySmall!.copyWith(
                                color: colors.onSurfaceVariant,
                              ),
                              child: Wrap(
                                spacing: 8,
                                children: [
                                  if (!groupAuthor && receipt == null)
                                    Text(author),
                                  if (time != null) Text(time),
                                  if (receipt != null) Text(receipt),
                                  if (row['edited_at'] != null)
                                    const Text('已编辑'),
                                ],
                              ),
                            ),
                          ),
                        if (_channel &&
                            _room?['discussion_group_id'] != null &&
                            row['content_state'] != 'RECALLED')
                          TextButton.icon(
                            onPressed: () =>
                                _openDiscussion(stringField(row, 'message_id')),
                            icon: const Icon(
                              Icons.chat_bubble_outline,
                              size: 16,
                            ),
                            label: const Text('评论'),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
          if (!own) actions,
        ],
      ),
    );
  }

  Widget _historyList() {
    if (!_historyLoaded) {
      return SliverToBoxAdapter(
        child: _historyError == null
            ? const LinearProgressIndicator(semanticsLabel: '正在加载消息')
            : Column(
                children: [
                  _Status(_historyError!, error: true),
                  TextButton(onPressed: _refresh, child: const Text('重试加载消息')),
                ],
              ),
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
        final timestamp = _messageTimestamp(row);
        final previous = index + 1 < _messages.length
            ? _messageTimestamp(_messages[index + 1])
            : null;
        return KeyedSubtree(
          key: ValueKey(row['message_id'] as String),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (timestamp != null &&
                  !DateUtils.isSameDay(timestamp, previous))
                _messageDateSeparator(context, timestamp),
              _messageTile(row, timestamp),
            ],
          ),
        );
      },
    );
  }

  Widget _messageDateSeparator(BuildContext context, DateTime date) {
    final theme = Theme.of(context);
    return Center(
      child: Container(
        margin: const EdgeInsets.only(top: 4, bottom: 12),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
        decoration: BoxDecoration(
          color: theme.colorScheme.surfaceContainerLow,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Text(
          MaterialLocalizations.of(context).formatFullDate(date),
          textAlign: TextAlign.center,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
      ),
    );
  }

  Widget _replyPreview(JsonObject selection) {
    final row = _messageIndex[selection['message_id']];
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final summary = row == null ? '原消息不可用' : _summary(row);
    final author = row == null
        ? null
        : _messageAuthor(row, own: _isOwnMessage(row));
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: colors.surfaceContainerLow,
          borderRadius: BorderRadius.circular(8),
        ),
        child: Padding(
          padding: const EdgeInsetsDirectional.only(start: 12),
          child: Row(
            children: [
              Icon(Icons.reply, size: 20, color: colors.primary),
              const SizedBox(width: 8),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        author == null ? '回复消息' : '回复 $author',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.labelLarge,
                      ),
                      Text(
                        summary,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              IconButton(
                tooltip: '取消回复',
                onPressed: _sending || _pending != null
                    ? null
                    : () {
                        setState(() => _reply = null);
                        _composerFocus.requestFocus();
                      },
                icon: const Icon(Icons.close),
              ),
            ],
          ),
        ),
      ),
    );
  }

  MessageMedia _mediaContent(JsonObject row, String text) => _mediaCache.read(
    row['message_id'],
    text,
    row['attachment_ids'],
    cloudMessage: row['encryption_mode'] == 'CLOUD'
        ? "${widget.id}|${row['message_id']}"
        : null,
  );

  String _summary(JsonObject row) {
    final text = _message(row);
    if (!isAttachmentPayload(text)) return text;
    final album = _mediaContent(row, text).album;
    if (album == null) return '附件消息';
    return album.caption.isEmpty ? '${album.items.length} 个媒体' : album.caption;
  }

  String _message(JsonObject row) {
    switch (row['content_state']) {
      case 'RECALLED':
        return '消息已撤回';
      case 'KEY_UNAVAILABLE':
        return '此设备无法读取历史消息';
    }
    if (_mlsChat)
      return _cleartext[row['message_id']] ??
          _ownMessages[row['message_id']] ??
          '等待加密消息同步';
    if (row['cloud_content'] case final String content) return content;
    if (_composerReady && widget.api.allowFixture) {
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

  Future<void> _openChatDetails() async {
    _voicePlayback.value = null;
    if (_groupId case final id?) {
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (routeContext) => _GroupDetails(
            api: widget.api,
            session: widget.session,
            id: id,
            channel: _channel,
            onBanned: _leaveBannedRoom,
            updates: widget.realtime,
            showOpen: false,
            openConversation: (room) => unawaited(
              widget.openRoom(
                routeContext,
                room,
                stringField(room, 'topic_title'),
              ),
            ),
          ),
        ),
      );
      if (mounted && !_banned) await _refreshRoom();
    } else if (widget.peer case final peer?) {
      final calls = widget.calls;
      final mode = await Navigator.of(context).push<String>(
        MaterialPageRoute(
          builder: (route) => UserProfilePage(
            api: widget.api,
            session: widget.session,
            user: peer,
            onMessage: () => Navigator.pop(route),
            onCall: calls?.enabled == true && widget.encryptionMode == 'CLOUD'
                ? (video) => Navigator.pop(route, video ? 'VIDEO' : 'AUDIO')
                : null,
          ),
        ),
      );
      if (mounted && mode != null && calls != null) {
        await _ConversationCalls.startCall(
          context,
          calls,
          widget.id,
          false,
          mode == 'VIDEO',
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) =>
      _banned ? const Scaffold() : _buildConversation();

  Widget _buildConversation() => ChatScaffold(
    appBar: AppBar(
      primary: false,
      backgroundColor: Colors.transparent,
      surfaceTintColor: Colors.transparent,
      toolbarHeight: max(56, MediaQuery.textScalerOf(context).scale(26) + 27),
      centerTitle: false,
      titleSpacing: 0,
      title: Tooltip(
        message: _channel
            ? '频道资料'
            : widget.group
            ? '群资料'
            : '用户资料',
        child: InkWell(
          onTap: widget.peer != null || _groupId != null
              ? _openChatDetails
              : null,
          borderRadius: BorderRadius.circular(10),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 5, horizontal: 4),
            child: Row(
              children: [
                _ChatAvatar(
                  widget.title,
                  group: widget.group,
                  channel: _channel,
                  radius: 17,
                  photo: _peerPhoto(widget.api, widget.session, widget.peer),
                ),
                const SizedBox(width: 9),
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
                        [
                          if (_ServerScope.of(context) case final server?)
                            server.profile.name,
                          _mlsChat
                              ? '端到端加密'
                              : _channel
                              ? '频道'
                              : widget.group
                              ? '群聊'
                              : widget.encryptionMode == 'CLOUD'
                              ? '云聊天'
                              : '秘密聊天（联调）',
                        ].join(' · '),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.labelSmall?.copyWith(
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
      actions: [
        if (widget.calls case final calls? when !_channel)
          _ConversationCalls(
            calls: calls,
            id: widget.id,
            group: widget.group,
            isCloud: widget.encryptionMode == 'CLOUD',
            canStart:
                !widget.group ||
                const {'OWNER', 'ADMIN'}.contains(_room?['role']),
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
        if (widget.calls case final calls?
            when widget.group && !_channel && widget.encryptionMode == 'CLOUD')
          _GroupCallBar(calls: calls, conversation: widget.id),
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
                      if (widget.api.allowFixture && _composerReady)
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
                  child: FrostedPanel(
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
                      : Theme.of(context).colorScheme.primary,
                ),
              ],
            ),
          ),
        if (_reply case final reply? when _canSend) _replyPreview(reply),
        if (_pending != null && !_sending && _canSend)
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
            child: Semantics(
              liveRegion: true,
              child: const Text('消息待确认，可使用原请求重试。'),
            ),
          ),
        if (_mentionQuery case final query?
            when _composerReady && _canSend && _mentionToken() != null)
          _mentionOptions(query),
        if (_mlsChat && !_composerReady)
          Padding(
            padding: const EdgeInsets.all(12),
            child: Column(
              children: [
                if (_mlsStatus != null) Text(_mlsStatus!),
                TextButton(
                  onPressed: _mlsPreparing
                      ? null
                      : () =>
                            _prepareEncrypted(confirm: _unverified.isNotEmpty),
                  child: Text(
                    _mlsPreparing
                        ? '正在同步密钥…'
                        : _unverified.isNotEmpty
                        ? '核对设备指纹'
                        : '同步加密会话',
                  ),
                ),
              ],
            ),
          ),
        if (_composerReady && _canSend)
          if (_selection.isNotEmpty)
            AlbumSelectionBar(
              items: _selection,
              enabled: !_sending && _pending == null,
              onRemove: (index) => setState(() => _selection.removeAt(index)),
              onMove: (from, to) => setState(
                () => _selection.insert(to, _selection.removeAt(from)),
              ),
            ),
        if (_composerReady && _canSend)
          SafeArea(
            top: false,
            minimum: const EdgeInsets.fromLTRB(10, 4, 10, 8),
            child: FrostedPanel(
              child: Padding(
                padding: const EdgeInsets.all(4),
                child: VoiceComposer(
                  enabled: !_sending && _pending == null && !_inCall,
                  showMicrophone:
                      !_composerHasText &&
                      _selection.isEmpty &&
                      _pending == null &&
                      !_sending &&
                      !_inCall,
                  playback: _voicePlayback,
                  onSend: (voice) => _send(voice: voice),
                  controls: Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      IconButton(
                        tooltip: '添加媒体或文件',
                        onPressed:
                            _sending ||
                                _pending != null ||
                                _selection.length >= maxAlbumItems
                            ? null
                            : _chooseAttachment,
                        icon: const Icon(Icons.attach_file),
                      ),
                      Expanded(
                        child: TextField(
                          controller: _composer,
                          focusNode: _composerFocus,
                          enabled: !_sending && _pending == null,
                          minLines: 1,
                          maxLines: 5,
                          maxLength: 2000,
                          decoration: InputDecoration(
                            hintText: _selection.isEmpty ? '输入消息' : '添加媒体说明',
                            filled: false,
                            contentPadding: EdgeInsets.symmetric(
                              horizontal: 6,
                              vertical: 12,
                            ),
                            border: InputBorder.none,
                            enabledBorder: InputBorder.none,
                            focusedBorder: InputBorder.none,
                            counterText: '',
                          ),
                        ),
                      ),
                      if (_composerHasText ||
                          _selection.isNotEmpty ||
                          _pending != null ||
                          _sending) ...[
                        const SizedBox(width: 6),
                        FilledButton(
                          style: FilledButton.styleFrom(
                            shape: const StadiumBorder(),
                          ),
                          onPressed: _sending ? null : () => _send(),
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
                    ],
                  ),
                ),
              ),
            ),
          )
        else if (!_canSend)
          SafeArea(
            top: false,
            minimum: const EdgeInsets.fromLTRB(16, 8, 16, 12),
            child: FrostedPanel(
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 16,
                  vertical: 10,
                ),
                child: Text(
                  _room?['publishing_paused'] == true
                      ? (_channel ? '此频道已暂停发布' : '此群组已暂停发布')
                      : _channel
                      ? '你可以阅读此频道的消息'
                      : '当前无法在此群聊发送消息',
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            ),
          ),
      ],
    ),
  );
}
