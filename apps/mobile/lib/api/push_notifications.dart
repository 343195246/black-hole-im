import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'device_identity.dart' show deviceStorage;
import 'im_api.dart';

const _pushChannel = MethodChannel('blackhole/push');
final _tokenChanges = StreamController<void>.broadcast();
bool _listening = false;

Stream<void> get _platformChanges {
  if (!_listening) {
    _listening = true;
    _pushChannel.setMethodCallHandler((call) async {
      if (call.method == 'tokenChanged') _tokenChanges.add(null);
    });
  }
  return _tokenChanges.stream;
}

Future<Map<Object?, Object?>> _readToken(bool prompt) async =>
    await _pushChannel.invokeMapMethod<Object?, Object?>('token', prompt) ?? {};

// Consent is per server and device. The platform token never enters the catalog.
class DevicePush extends ChangeNotifier {
  DevicePush(
    this.api,
    this.session, {
    Future<Map<Object?, Object?>> Function(bool)? token,
    Stream<void>? changes,
    String? platform,
  }) : _token = token ?? _readToken,
       _platform = platform ?? (Platform.isIOS ? 'IOS' : 'ANDROID') {
    _changes = (changes ?? _platformChanges).listen((_) => refresh());
  }

  final ImApi api;
  final Session session;
  final String _platform;
  final Future<Map<Object?, Object?>> Function(bool) _token;
  late final StreamSubscription<void> _changes;
  Future<void> _operations = Future.value();
  Timer? _retry;
  int _delay = 2;
  bool _disposed = false;
  bool _foreground = true;
  bool enabled = false;
  bool busy = false;
  String status = '仅为此服务器接收系统通知';

  void setForeground(bool foreground) {
    _foreground = foreground;
    if (foreground) {
      unawaited(refresh());
    } else {
      _retry?.cancel();
    }
  }

  Future<void> refresh({bool? enable}) {
    _operations = _operations.then((_) => _sync(enable));
    return _operations;
  }

  Future<void> _sync(bool? enable) async {
    if (_disposed || !_foreground && enable == null) return;
    final key = api.pushPreferenceKey(session);
    _retry?.cancel();
    busy = true;
    notifyListeners();
    try {
      if (enable != null) {
        await deviceStorage.write(
          key: key,
          value: enable ? 'enabled' : 'disable-pending',
        );
      }
      final setting = await deviceStorage.read(key: key);
      if (_disposed) return;
      enabled = setting == 'enabled';
      if (!enabled) {
        if (setting == 'disable-pending') {
          await api.unregisterPush(session);
          await deviceStorage.delete(key: key);
        }
        status = '仅为此服务器接收系统通知';
        return;
      }
      final result = await _token(enable == true);
      if (_disposed) return;
      switch (result['state']) {
        case 'ready':
          final token = result['token'];
          if (token is! String || token.isEmpty)
            throw const ImApiError('INVALID_RESPONSE');
          await api.registerPush(session, platform: _platform, token: token);
          _delay = 2;
          status = '已为此设备登记';
        case 'denied':
          await api.unregisterPush(session);
          status = '系统通知已关闭，可在系统设置中开启';
        case 'unconfigured':
          status = '此安装包尚未配置推送服务';
        default:
          throw const ImApiError('PUSH_UNAVAILABLE');
      }
    } catch (_) {
      status = '登记状态待同步，请检查网络或推送配置';
      if (_foreground && !_disposed) {
        _retry = Timer(Duration(seconds: _delay), () => refresh());
        _delay = (_delay * 2).clamp(2, 300);
      }
    } finally {
      if (!_disposed) {
        busy = false;
        notifyListeners();
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _retry?.cancel();
    unawaited(_changes.cancel());
    super.dispose();
  }
}
