import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/app_theme.dart';
import 'package:black_hole_im/user_profile.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class _ProfileApi extends ImApi {
  _ProfileApi()
    : super(baseUri: Uri.parse('https://test.invalid'), allowFixture: false);

  final profile = <String, dynamic>{
    'user_id': 'user_profile',
    'username': 'linxi',
    'display_name': '',
    'bio': '',
    'avatar_png': null,
  };
  JsonObject? patch;
  ImApiError? saveError;
  int saveAttempts = 0;

  @override
  Future<JsonObject> userProfile(Session session, {String? user}) async => {
    ...profile,
  };

  @override
  Future<JsonObject> updateProfile(Session session, JsonObject patch) async {
    saveAttempts++;
    this.patch = patch;
    if (saveError case final error?) throw error;
    profile.addAll(patch);
    return {...profile};
  }
}

void main() {
  const session = Session('access', 'device', DeviceStatus.active);

  testWidgets('editing a legacy profile only saves changed fields', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(390, 844);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetPhysicalSize);
    final api = _ProfileApi();
    await tester.pumpWidget(
      MaterialApp(
        home: UserProfilePage(api: api, session: session),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('编辑资料'));
    await tester.pumpAndSettle();
    final fields = find.byType(TextFormField);
    expect(
      tester.widget<TextFormField>(fields.first).controller!.text,
      'linxi',
    );
    await tester.enterText(fields.last, '下周讨论交互稿。');
    await tester.tap(find.text('保存资料'));
    await tester.pumpAndSettle();
    expect(api.patch, {'bio': '下周讨论交互稿。'});
    expect(find.text('资料已保存。'), findsOneWidget);
  });

  testWidgets(
    'another user profile shows an empty bio without editing fields',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: UserProfilePage(
            api: _ProfileApi(),
            session: session,
            user: 'user_profile',
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('@linxi'), findsOneWidget);
      expect(find.text('暂无个人简介'), findsOneWidget);
      expect(find.byType(TextFormField), findsNothing);
    },
  );

  testWidgets(
    'profile actions remain usable at increased text size in dark mode',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(320, 700);
      tester.platformDispatcher.textScaleFactorTestValue = 1.6;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      const name = '一起做设计研究的林夕和正在记录这次研究结果的朋友';
      const bio = '下周讨论交互稿，并整理本次远程协作的记录和需要继续验证的问题。';
      final api = _ProfileApi()
        ..profile['display_name'] = name
        ..profile['bio'] = bio;
      addTearDown(api.close);
      var messages = 0;
      final calls = <bool>[];
      await tester.pumpWidget(
        MaterialApp(
          theme: darkAppTheme,
          home: UserProfilePage(
            api: api,
            session: session,
            user: 'user_profile',
            onMessage: () => messages++,
            onCall: calls.add,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text(name), findsOneWidget);
      expect(find.text(bio), findsOneWidget);
      expect(find.text('@linxi'), findsOneWidget);
      final scrollable = find.byType(Scrollable).first;
      for (final label in ['发消息', '语音通话', '视频通话']) {
        final action = find.text(label);
        await tester.scrollUntilVisible(action, 120, scrollable: scrollable);
        await tester.tap(action);
        await tester.pumpAndSettle();
      }
      expect(messages, 1);
      expect(calls, [false, true]);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('failed profile save preserves both inputs and can be retried', (
    tester,
  ) async {
    const error = ImApiError('NETWORK');
    final api = _ProfileApi()..saveError = error;
    addTearDown(api.close);
    await tester.pumpWidget(
      MaterialApp(
        home: UserProfilePage(api: api, session: session),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('编辑资料'));
    await tester.pumpAndSettle();
    final name = find.widgetWithText(TextFormField, '显示名称');
    final bio = find.widgetWithText(TextFormField, '个人简介');
    const draftName = '林夕';
    const draftBio = '下周讨论交互稿。';
    await tester.enterText(name, draftName);
    await tester.enterText(bio, draftBio);
    final save = find.text('保存资料');
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    final failure = find.text(error.message);
    expect(failure, findsOneWidget);
    expect(tester.getTopLeft(failure).dy, lessThan(tester.getTopLeft(save).dy));
    expect(tester.widget<TextFormField>(name).controller!.text, draftName);
    expect(tester.widget<TextFormField>(bio).controller!.text, draftBio);
    expect(api.saveAttempts, 1);
    expect(api.profile['display_name'], isEmpty);
    expect(api.profile['bio'], isEmpty);

    api.saveError = null;
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.saveAttempts, 2);
    expect(api.patch, {'display_name': draftName, 'bio': draftBio});
    expect(find.text(error.message), findsNothing);
    expect(find.text('资料已保存。'), findsOneWidget);
    expect(find.byType(TextFormField), findsNothing);
  });
}
