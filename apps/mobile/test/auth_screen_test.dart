import 'dart:async';

import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/main.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class _PhoneApi extends ImApi {
  _PhoneApi({this.profile, this.includeHistory = false, bool realtime = false})
    : super(
        baseUri: Uri.parse('https://test.invalid'),
        allowFixture: profile != null,
        enableRealtime: realtime,
      );

  final String? profile;
  final bool includeHistory;
  final historyCursors = <String?>[];
  final olderPage = Completer<void>();
  int activations = 0;
  String? phone;
  String? registeredWith;
  String? loginAccount;
  int? retryAfter;

  @override
  Future<({String id, int resendAfter})> requestSms(String phone) async {
    this.phone = phone;
    if (retryAfter != null) {
      throw ImApiError('RATE_LIMITED', status: 429, retryAfter: retryAfter);
    }
    return (id: 'test_sms_id', resendAfter: 60);
  }

  @override
  Future<void> register(
    String verificationId,
    String code,
    String username,
    String password,
  ) async {
    registeredWith = verificationId;
  }

  @override
  Future<Session> login(String account, String password) async {
    loginAccount = account;
    if (profile != null)
      return const Session('access', 'device', DeviceStatus.pending);
    throw const ImApiError('AUTH_REQUIRED');
  }

  @override
  Future<JsonObject> requireFixtureServer() async => {
    'fixture_mode': true,
    'fixture_profile': profile,
  };

  @override
  Future<JsonObject> activateFixtureDevice(Session session) async {
    activations++;
    return {'status': 'ACTIVE'};
  }

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': <JsonObject>[
      if (includeHistory)
        {
          'conversation_id': 'fixture_chat',
          'peer_user_id': 'usr_fixture_peer',
          'peer_username': '测试好友',
          'type': 'DIRECT',
          'encryption_mode': 'CLOUD',
          'unread_count': 3,
        },
    ],
  };

  @override
  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async {
    historyCursors.add(before);
    if (before != null) await olderPage.future;
    final newest = before == null ? 100 : int.parse(before) - 1;
    return {
      'next_before_seq': before == null ? '51' : null,
      'items': List.generate(50, (index) {
        final seq = newest - index;
        return {
          'message_id': 'message_$seq',
          'sender_user_id': 'usr_fixture_peer',
          'seq': '$seq',
          'cloud_content': '消息 $seq',
        };
      }),
    };
  }

  @override
  Future<void> markRead(
    Session session,
    String conversation,
    String seq,
  ) async {}

  @override
  Future<JsonObject> userProfile(Session session, {String? user}) async => {
    'user_id': 'usr_fixture_peer',
    'username': 'fixture_peer',
    'display_name': '测试好友',
    'bio': '明早确认设计稿。',
    'avatar_png': null,
  };

  @override
  Future<JsonObject> devices(Session session, {String? page}) async => {
    'items': [
      {'device_id': 'device', 'device_name': '联调设备', 'status': 'ACTIVE'},
    ],
  };
}

class _IncomingCallApi extends _PhoneApi {
  _IncomingCallApi() : super(profile: 'development', realtime: true);

  final actions = <String>[];
  JsonObject? call = {
    'id': 'call_widget',
    'title': '林夕',
    'direction': 'INCOMING',
    'kind': 'DIRECT',
    'state': 'RINGING',
    'participation': 'INVITED',
    'media_mode': 'VIDEO',
    'is_this_device': false,
    'generation': 1,
  };

  @override
  Future<JsonObject> activeCall(
    Session session, {
    String? conversation,
  }) async => {'enabled': true, 'call': call};

  @override
  Future<JsonObject> callAction(
    Session session,
    String id,
    String request,
    String action, {
    String? user,
  }) async {
    actions.add(action);
    final next = {...?call};
    switch (action) {
      case 'ACCEPT':
        return call = {
          ...next,
          'state': 'CONNECTING',
          'participation': 'JOINING',
          'is_this_device': true,
        };
      case 'END':
        call = null;
        return {...next, 'state': 'ENDED'};
      default:
        throw StateError('Unexpected call action');
    }
  }

  @override
  Future<JsonObject> callMediaToken(Session session, String call) async =>
      throw const ImApiError('CALL_MEDIA_PENDING');
}

class _CloudGroupCallApi extends _IncomingCallApi {
  _CloudGroupCallApi({this.callsEnabled = true}) {
    call = null;
  }

  final bool callsEnabled;

  @override
  Future<JsonObject> activeCall(
    Session session, {
    String? conversation,
  }) async => {'enabled': callsEnabled, 'call': call};

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': [
      {
        'conversation_id': 'conv_direct_cloud',
        'peer_user_id': 'usr_cloud_peer',
        'peer_username': '联调联系人',
        'type': 'DIRECT',
        'encryption_mode': 'CLOUD',
      },
      {
        'conversation_id': 'conv_cloud',
        'group_id': 'grp_cloud',
        'group_name': '联调群',
        'type': 'GROUP',
        'encryption_mode': 'CLOUD',
        'role': 'OWNER',
        'can_send': true,
      },
    ],
  };

  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    'group_id': group,
    'name': '联调群',
    'type': 'GROUP',
    'role': 'OWNER',
  };

  @override
  Future<JsonObject> groupMembers(Session session, String group) async => {
    'items': [
      {'username': 'Alice'},
      {'username': 'Bob'},
    ],
  };
}

class _GroupApi extends _PhoneApi {
  _GroupApi() : super(profile: 'development');

  String? groupName;
  String? invitedUser;
  final reports = <String?>[];

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': <JsonObject>[
      if (groupName != null)
        {
          'conversation_id': 'conv_grp',
          'group_id': 'grp_demo',
          'group_name': groupName,
          'type': 'GROUP',
        },
    ],
  };

  @override
  Future<JsonObject> createGroup(
    Session session,
    String name,
    String description, {
    String type = 'GROUP',
  }) async {
    groupName = name;
    return {'group_id': 'grp_demo'};
  }

  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    'group_id': group,
    'name': groupName,
    'role': 'OWNER',
    'self_user_id': 'self_user',
    'crypto_state': 'REKEY_PENDING',
  };

  @override
  Future<JsonObject> groupMembers(Session session, String group) async => {
    'items': [
      {'user_id': 'self_user', 'role': 'OWNER'},
    ],
  };

  @override
  Future<JsonObject> contacts(Session session, {String? page}) async => {
    'items': [
      {'user_id': 'usr_friend', 'username': '邀请测试好友'},
    ],
  };

  @override
  Future<JsonObject> inviteGroupMember(
    Session session,
    String group,
    String user,
  ) async {
    invitedUser = user;
    return {'invite_id': 'inv_test'};
  }

  @override
  Future<JsonObject> report(
    Session session,
    String targetType,
    String targetId,
    String reason, {
    String? consentedEvidence,
  }) async {
    expect(targetType, 'GROUP');
    expect(targetId, 'grp_demo');
    reports.add(consentedEvidence);
    return {'report_id': 'rpt_id', 'status': 'PENDING'};
  }
}

class _ChannelApi extends _GroupApi {
  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': [
      {
        'conversation_id': 'conv_grp',
        'group_id': 'grp_demo',
        'group_name': '发布频道',
        'type': 'CHANNEL',
        'encryption_mode': 'CLOUD',
        'can_send': false,
      },
    ],
  };

  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    'group_id': group,
    'name': '发布频道',
    'type': 'CHANNEL',
    'encryption_mode': 'CLOUD',
    'role': 'MEMBER',
    'self_user_id': 'self_user',
    'member_count': 2,
    'crypto_state': 'CLOUD',
  };

  @override
  Future<JsonObject> groupMembers(Session session, String group) async => {
    'items': [],
  };
}

class _RecoveryApi extends _PhoneApi {
  _RecoveryApi() : super(profile: 'development');

  String? recoveryPhone;
  (String, String, String)? confirmation;

  @override
  Future<String> requestPasswordReset(String phone) async {
    recoveryPhone = phone;
    return 'reset-1';
  }

  @override
  Future<void> confirmPasswordReset(
    String id,
    String code,
    String password,
  ) async {
    confirmation = (id, code, password);
  }
}

void main() {
  Future<_PhoneApi> openAuth(
    WidgetTester tester, {
    String? profile,
    bool includeHistory = false,
    _PhoneApi? source,
  }) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api =
        source ?? _PhoneApi(profile: profile, includeHistory: includeHistory);
    await tester.pumpWidget(BlackHoleApp(api: api));
    await tester.pumpAndSettle();
    return api;
  }

  Future<void> selectPrefix(WidgetTester tester, String prefix) async {
    await tester.tap(find.byType(DropdownButton<String>));
    await tester.pumpAndSettle();
    await tester.tap(find.text(prefix).last);
    await tester.pumpAndSettle();
  }

  testWidgets(
    'video incoming call can answer as audio and return after minimizing',
    (tester) async {
      final api = _IncomingCallApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      expect(find.text('视频接听'), findsOneWidget);
      await tester.tap(find.text('仅语音接听'));
      await tester.pumpAndSettle();
      expect(api.actions, ['ACCEPT']);
      await tester.tap(find.byTooltip('收起通话'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('返回通话'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('挂断'));
      await tester.pumpAndSettle();
      expect(api.actions, ['ACCEPT', 'END']);
      expect(find.text('返回通话'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );

  testWidgets('cloud chats expose calls and groups complete typed mentions', (
    tester,
  ) async {
    await openAuth(tester, source: _CloudGroupCallApi());
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('联调联系人'));
    await tester.pumpAndSettle();
    expect(find.byTooltip('录制语音'), findsOneWidget);
    await tester.tap(find.byTooltip('音视频通话'));
    await tester.pumpAndSettle();
    expect(find.text('语音通话'), findsOneWidget);
    expect(find.text('视频通话'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    await tester.tap(find.text('联调群'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('音视频通话'));
    await tester.pumpAndSettle();
    expect(find.text('语音通话'), findsOneWidget);
    expect(find.text('视频通话'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    final composer = find.widgetWithText(TextField, '输入消息');
    expect(find.byTooltip('提及成员'), findsNothing);
    await tester.enterText(composer, '前文 @');
    await tester.pumpAndSettle();
    expect(find.text('@Alice'), findsOneWidget);
    expect(find.text('@Bob'), findsOneWidget);
    tester.testTextInput.updateEditingValue(
      const TextEditingValue(
        text: '前文 @al 后文',
        selection: TextSelection.collapsed(offset: 6),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('@Bob'), findsNothing);
    await tester.tap(find.text('@Alice'));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(composer).controller!.text, '前文 @Alice 后文');
    expect(find.text('@Alice'), findsNothing);
    await tester.enterText(composer, 'email@example');
    await tester.pumpAndSettle();
    expect(find.text('没有匹配的成员'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets(
    'call menu explains disabled service while voice recording remains available',
    (tester) async {
      await openAuth(tester, source: _CloudGroupCallApi(callsEnabled: false));
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('联调联系人'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('录制语音'), findsOneWidget);
      await tester.tap(find.byTooltip('音视频通话'));
      await tester.pumpAndSettle();
      expect(find.text('通话服务尚未启用，请检查 LiveKit 配置。'), findsOneWidget);
      for (final label in ['语音通话', '视频通话']) {
        final item = find.ancestor(
          of: find.text(label),
          matching: find.byType(PopupMenuItem<bool>),
        );
        expect(tester.widget<PopupMenuItem<bool>>(item).enabled, isFalse);
      }
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );

  testWidgets('registration binds verification to the selected full number', (
    tester,
  ) async {
    final api = await openAuth(tester);
    await tester.tap(find.text('没有账号？手机号注册'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.tap(find.text('发送验证码'));
    await tester.pumpAndSettle();
    expect(api.phone, '+8612345678901');
    expect(find.text('验证码请求已受理，请查看短信。'), findsOneWidget);
    expect(find.text('60s 后重发'), findsOneWidget);
    expect(
      tester
          .widget<OutlinedButton>(
            find.widgetWithText(OutlinedButton, '60s 后重发'),
          )
          .onPressed,
      isNull,
    );
    await tester.pump(const Duration(seconds: 60));
    expect(find.text('重发验证码'), findsOneWidget);

    await selectPrefix(tester, '+1');
    await tester.enterText(
      find.widgetWithText(TextFormField, '短信验证码'),
      '012345',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '用户名'), 'Alice');
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    final confirmation = find.widgetWithText(TextFormField, '确认密码');
    final create = find.text('创建账号');
    await tester.enterText(confirmation, 'abcdeg');
    await tester.ensureVisible(create);
    await tester.tap(create);
    await tester.pumpAndSettle();
    expect(find.text('两次输入的密码不一致'), findsOneWidget);
    expect(api.registeredWith, isNull);
    await tester.enterText(confirmation, 'abcdef');
    await tester.ensureVisible(create);
    await tester.tap(create);
    await tester.pumpAndSettle();
    expect(api.registeredWith, isNull);
    expect(find.text('请向当前手机号发送验证码。'), findsOneWidget);

    await tester.tap(find.text('发送验证码'));
    await tester.pumpAndSettle();
    expect(api.phone, '+112345678901');
    await tester.enterText(
      find.widgetWithText(TextFormField, '短信验证码'),
      '012345',
    );
    await tester.tap(find.text('创建账号'));
    await tester.pumpAndSettle();
    expect(api.registeredWith, 'test_sms_id');
    final loginPhone = find.descendant(
      of: find.widgetWithText(TextFormField, '手机号'),
      matching: find.byType(EditableText),
    );
    expect(
      tester.widget<EditableText>(loginPhone).controller.text,
      '12345678901',
    );
    expect(find.text('+1'), findsOneWidget);
    expect(find.widgetWithText(TextFormField, '用户名'), findsNothing);
  });

  testWidgets('SMS rate-limit countdown follows Retry-After', (tester) async {
    final api = await openAuth(tester);
    api.retryAfter = 2;
    await tester.tap(find.text('没有账号？手机号注册'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.tap(find.text('发送验证码'));
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<OutlinedButton>(find.widgetWithText(OutlinedButton, '2s 后重发'))
          .onPressed,
      isNull,
    );
    await tester.pump(const Duration(seconds: 2));
    expect(
      tester
          .widget<OutlinedButton>(find.widgetWithText(OutlinedButton, '发送验证码'))
          .onPressed,
      isNotNull,
    );
  });

  for (final profile in ['development', 'strict']) {
    testWidgets('device activation follows the $profile fixture profile', (
      tester,
    ) async {
      final api = await openAuth(tester, profile: profile);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      expect(api.activations, profile == 'development' ? 1 : 0);
      expect(
        find.text('联调验证此设备'),
        profile == 'development' ? findsNothing : findsOneWidget,
      );
    });
  }

  testWidgets('login only accepts a phone number', (tester) async {
    final api = await openAuth(tester);
    expect(find.text('用户名登录'), findsNothing);
    await selectPrefix(tester, '+1');
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '5551234567',
    );
    final password = find.widgetWithText(TextFormField, '密码');
    await tester.enterText(password, 'abcde');
    final editable = find.descendant(
      of: password,
      matching: find.byType(EditableText),
    );
    expect(tester.widget<EditableText>(editable).obscureText, isTrue);
    await tester.tap(find.byTooltip('显示密码'));
    await tester.pumpAndSettle();
    expect(tester.widget<EditableText>(editable).obscureText, isFalse);
    expect(tester.widget<EditableText>(editable).controller.text, 'abcde');
    await tester.tap(find.byTooltip('隐藏密码'));
    await tester.pumpAndSettle();
    expect(tester.widget<EditableText>(editable).obscureText, isTrue);
    final submit = find.widgetWithText(FilledButton, '登录');
    await tester.tap(submit);
    await tester.pumpAndSettle();
    expect(api.loginAccount, isNull);
    expect(find.text('至少输入 6 个字符'), findsOneWidget);

    await tester.enterText(password, 'abcdef');
    await tester.tap(submit);
    await tester.pumpAndSettle();
    expect(api.loginAccount, '+15551234567');

    await tester.enterText(find.widgetWithText(TextFormField, '手机号'), 'Alice');
    await tester.tap(submit);
    await tester.pumpAndSettle();
    expect(find.text('请输入有效的手机号'), findsOneWidget);
    expect(api.loginAccount, '+15551234567');
  });

  testWidgets(
    'forgot password uses a phone and waits for matching confirmation',
    (tester) async {
      final api = _RecoveryApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.tap(find.text('忘记密码'));
      await tester.pumpAndSettle();
      expect(find.text('+8612345678901'), findsOneWidget);
      await tester.tap(find.text('申请验证码'));
      await tester.pumpAndSettle();
      expect(api.recoveryPhone, '+8612345678901');
      await tester.enterText(find.widgetWithText(TextField, '邮件验证码'), '123456');
      await tester.enterText(
        find.widgetWithText(TextField, '新密码'),
        'secret-data',
      );
      await tester.enterText(
        find.widgetWithText(TextField, '确认新密码'),
        'different',
      );
      await tester.tap(find.text('确认'));
      await tester.pumpAndSettle();
      expect(api.confirmation, isNull);
      await tester.enterText(
        find.widgetWithText(TextField, '确认新密码'),
        'secret-data',
      );
      await tester.tap(find.text('确认'));
      await tester.pumpAndSettle();
      expect(api.confirmation, ('reset-1', '123456', 'secret-data'));
    },
  );

  testWidgets(
    'chat starts at the latest page and keeps its position on older paging',
    (tester) async {
      final api = await openAuth(
        tester,
        profile: 'development',
        includeHistory: true,
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      expect(find.text('fixture_chat'), findsNothing);
      await tester.tap(find.widgetWithText(Tab, '群聊'));
      await tester.pumpAndSettle();
      expect(find.text('当前列表没有匹配的会话'), findsOneWidget);
      await tester.tap(find.widgetWithText(Tab, '未读'));
      await tester.pumpAndSettle();
      final search = find.widgetWithText(TextField, '搜索会话名称');
      await tester.enterText(search, '无匹配');
      await tester.pumpAndSettle();
      expect(find.text('当前列表没有匹配的会话'), findsOneWidget);
      await tester.enterText(search, '测试');
      await tester.pumpAndSettle();
      await tester.tap(find.text('测试好友'));
      await tester.pumpAndSettle();
      expect(api.historyCursors, [null]);
      expect(find.text('云聊天'), findsOneWidget);
      expect(find.text('消息 100'), findsOneWidget);
      final latest = find.byKey(const ValueKey('message_100'));
      expect(
        find.descendant(of: latest, matching: find.text('测试好友')),
        findsOneWidget,
      );
      expect(find.text('usr_fixture_peer'), findsNothing);
      expect(find.text('消息 51'), findsNothing);
      expect(find.text('消息 50'), findsNothing);
      await tester.tap(find.byTooltip('用户资料'));
      await tester.pumpAndSettle();
      expect(find.text('明早确认设计稿。'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      await tester.longPress(find.text('消息 100'));
      await tester.pumpAndSettle();
      expect(find.text('为自己删除'), findsOneWidget);
      await tester.tapAt(const Offset(5, 100));
      await tester.pumpAndSettle();
      final list = find.byType(CustomScrollView);
      final position = tester
          .state<ScrollableState>(
            find.descendant(of: list, matching: find.byType(Scrollable)),
          )
          .position;
      for (var step = 0; step < 12 && api.historyCursors.length == 1; step++) {
        await tester.drag(list, const Offset(0, 400));
        await tester.pump(const Duration(milliseconds: 250));
      }
      expect(api.historyCursors, [null, '51']);
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
      final oldest = find.text('消息 51');
      final pinned = tester.getTopLeft(oldest).dy;
      api.olderPage.complete();
      await tester.pumpAndSettle();
      expect(api.historyCursors, [null, '51']);
      expect(tester.getTopLeft(oldest).dy, closeTo(pinned, 1));
      expect(position.maxScrollExtent, greaterThan(position.pixels + 500));
      await tester.tap(find.byTooltip('回到最新消息'));
      await tester.pumpAndSettle();
      expect(position.pixels, 0);
      await tester.tap(find.byType(BackButton));
      await tester.pumpAndSettle();
      expect(find.text('测试好友'), findsOneWidget);
      expect(tester.widget<TextField>(search).controller!.text, '测试');
      final unread = tester.element(find.widgetWithText(Tab, '未读'));
      expect(DefaultTabController.of(unread).index, 1);
      await tester.tap(find.text('设置'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('登录设备'));
      await tester.pumpAndSettle();
      expect(find.text('联调设备'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('联调设备'), findsNothing);
      expect(find.text('登录设备'), findsOneWidget);
    },
  );

  testWidgets('channel subscriber reads history without a composer', (
    tester,
  ) async {
    await openAuth(tester, source: _ChannelApi());
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('发布频道'));
    await tester.pumpAndSettle();
    expect(find.text('消息 100'), findsOneWidget);
    expect(find.byTooltip('频道资料'), findsOneWidget);
    expect(find.widgetWithText(TextField, '输入消息'), findsNothing);
    await tester.tap(find.byTooltip('频道资料'));
    await tester.pumpAndSettle();
    expect(find.text('频道 · 2 位订阅者'), findsOneWidget);
    expect(find.text('生成邀请链接'), findsNothing);
  });

  testWidgets(
    'creates a key-pending group, invites a contact and gates report evidence on consent',
    (tester) async {
      final api = _GroupApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('发起会话'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('新建群聊'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '群名称'), '项目讨论群');
      await tester.pump();
      await tester.tap(find.text('创建'));
      await tester.pumpAndSettle();
      expect(find.text('项目讨论群'), findsOneWidget);
      expect(find.textContaining('正在等待群密钥'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
      await tester.tap(find.text('邀请好友'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('邀请测试好友'));
      await tester.pumpAndSettle();
      expect(api.invitedUser, 'usr_friend');
      await tester.tap(find.byTooltip('举报群聊'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '举报原因'), '测试原因');
      await tester.pump();
      expect(find.text('证据预览，可编辑'), findsNothing);
      await tester.tap(find.text('提交举报'));
      await tester.pumpAndSettle();
      expect(api.reports, [null]);
      expect(
        find.byWidgetPredicate(
          (widget) => widget is SelectableText && widget.data == 'rpt_id',
        ),
        findsOneWidget,
      );
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('举报群聊'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '举报原因'), '另一个原因');
      await tester.tap(find.byType(CheckboxListTile));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.widgetWithText(TextField, '证据预览，可编辑'),
        '已预览并授权的证据',
      );
      await tester.pump();
      await tester.tap(find.text('提交举报'));
      await tester.pumpAndSettle();
      expect(api.reports, [null, '已预览并授权的证据']);
    },
  );
}
