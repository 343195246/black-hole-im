import 'package:black_hole_im/brand_launch.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  final launch = find.byKey(const ValueKey('brand-launch'));

  testWidgets('cold launch accepts a tap without clicking the destination', (
    tester,
  ) async {
    var taps = 0;
    var handoffs = 0;
    Widget app() => MaterialApp(
      home: BrandLaunch(
        onNativeHandoff: () => handoffs++,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: () => taps++,
          child: const ColoredBox(color: Colors.white),
        ),
      ),
    );
    await tester.pumpWidget(app());
    expect(launch, findsOneWidget);
    await tester.tap(launch);
    await tester.pumpAndSettle();
    expect(taps, 0);
    expect(launch, findsNothing);
    await tester.pumpWidget(app());
    expect(launch, findsNothing);
    await tester.tapAt(const Offset(30, 30));
    expect(taps, 1);
    await tester.pumpWidget(const SizedBox());
    expect(handoffs, 1);
  });

  testWidgets(
    'animation finishes once and respects reduced motion and navigation accessibility',
    (tester) async {
      Future<void> mount(MediaQueryData media) async {
        await tester.pumpWidget(
          MaterialApp(
            home: MediaQuery(
              data: media,
              child: const BrandLaunch(child: Text('消息')),
            ),
          ),
        );
      }

      await mount(const MediaQueryData());
      expect(find.text('消息'), findsOneWidget);
      expect(launch, findsOneWidget);
      await tester.pump(const Duration(milliseconds: 450));
      expect(launch, findsOneWidget);
      await tester.pump(const Duration(milliseconds: 475));
      await tester.pump();
      expect(launch, findsNothing);
      for (final media in [
        const MediaQueryData(disableAnimations: true),
        const MediaQueryData(accessibleNavigation: true),
      ]) {
        await tester.pumpWidget(const SizedBox());
        await mount(media);
        expect(launch, findsNothing);
      }
    },
  );
}
