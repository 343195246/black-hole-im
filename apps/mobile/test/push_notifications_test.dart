import 'dart:async';

import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/api/push_notifications.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

class _PushApi extends ImApi {
  _PushApi(String id)
    : super(
        baseUri: Uri.parse('https://example.test'),
        instanceId: id,
        allowFixture: false,
        signedDevices: true,
      );
  final registrations = <String>[];
  @override
  Future<void> registerPush(
    Session session, {
    required String platform,
    required String token,
  }) async {
    registrations.add('$platform/$token');
  }

  @override
  Future<void> unregisterPush(Session session) async {
    registrations.add('delete');
  }
}

void main() {
  test('push consent is bound to each instance, rotates tokens, and removes denied registration', () async {
    FlutterSecureStorage.setMockInitialValues({});
    const session = Session('access', 'device', DeviceStatus.active);
    final a = _PushApi('A'), b = _PushApi('B');
    var response = <String, String>{'state': 'ready', 'token': 'token1'};
    final event = StreamController<void>.broadcast(sync: true);
    final prompts = <bool>[];
    Future<Map<String, String>> token(bool prompt) async {
      prompts.add(prompt);
      return response;
    }

    final first = DevicePush(
      a,
      session,
      token: token,
      changes: event.stream,
      platform: 'IOS',
    );
    final second = DevicePush(
      b,
      session,
      token: token,
      changes: event.stream,
      platform: 'IOS',
    );
    addTearDown(() async {
      first.dispose();
      second.dispose();
      await event.close();
      a.close();
      b.close();
    });
    await first.refresh();
    await second.refresh();
    expect(prompts, isEmpty);
    await first.refresh(enable: true);
    expect(a.registrations, ['IOS/token1']);
    response = {'state': 'ready', 'token': 'token2'};
    event.add(null);
    await first.refresh();
    await second.refresh();
    expect(a.registrations, contains('IOS/token2'));
    expect(b.registrations, isEmpty);
    response = {'state': 'denied'};
    await first.refresh();
    expect(a.registrations.last, 'delete');
    expect(prompts.where((p) => p), hasLength(1));
    await first.refresh(enable: false);
    await first.refresh();
    expect(first.enabled, false);
  });
}
