import 'package:black_hole_im/api/im_api.dart';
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

  @override
  Future<JsonObject> userProfile(Session session, {String? user}) async => {
    ...profile,
  };

  @override
  Future<JsonObject> updateProfile(Session session, JsonObject patch) async {
    this.patch = patch;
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
}
