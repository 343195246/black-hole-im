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
    'two-second launch reveals the wordmark and fades into the destination',
    (tester) async {
      var destinationLayouts = 0;
      await tester.pumpWidget(
        MaterialApp(
          home: BrandLaunch(
            child: LayoutBuilder(
              builder: (context, constraints) {
                destinationLayouts++;
                return const Text('消息');
              },
            ),
          ),
        ),
      );
      final initialLayouts = destinationLayouts;
      expect(initialLayouts, greaterThan(0));
      final title = find.text('Black Hole IM');
      final titleWidget = tester.widget(title);
      final ring = find.descendant(
        of: launch,
        matching: find.byType(CustomPaint),
      );
      final painter = tester.widget<CustomPaint>(ring).painter;
      final transitions = tester
          .widgetList<FadeTransition>(
            find.descendant(of: launch, matching: find.byType(FadeTransition)),
          )
          .toList();
      final coverOpacity = transitions.first.opacity;
      final titleOpacity = transitions.last.opacity;
      expect(coverOpacity.value, 1);
      expect(titleOpacity.value, 0);
      for (var frame = 1; frame < 125; frame++) {
        await tester.pump(const Duration(milliseconds: 16));
        expect(tester.widget(title), same(titleWidget));
        expect(tester.widget<CustomPaint>(ring).painter, same(painter));
        if (frame == 32) expect(titleOpacity.value, inExclusiveRange(0, 1));
        if (frame == 100) {
          expect(titleOpacity.value, 1);
          expect(coverOpacity.value, 1);
        }
        if (frame == 112) expect(coverOpacity.value, inExclusiveRange(0, 1));
      }
      expect(launch, findsOneWidget);
      expect(destinationLayouts, initialLayouts);
      await tester.pump(const Duration(milliseconds: 16));
      expect(coverOpacity.value, 0);
      await tester.pump(const Duration(milliseconds: 16));
      expect(launch, findsNothing);
      expect(find.text('消息'), findsOneWidget);
    },
  );

  testWidgets(
    'reduced motion and accessible navigation release the native screen immediately',
    (tester) async {
      var handoffs = 0;
      Future<void> mount(MediaQueryData media) async {
        await tester.pumpWidget(
          MaterialApp(
            home: MediaQuery(
              data: media,
              child: BrandLaunch(
                onNativeHandoff: () => handoffs++,
                child: const Text('消息'),
              ),
            ),
          ),
        );
      }

      for (final media in [
        const MediaQueryData(disableAnimations: true),
        const MediaQueryData(accessibleNavigation: true),
      ]) {
        await tester.pumpWidget(const SizedBox());
        await mount(media);
        expect(launch, findsNothing);
        expect(find.text('消息'), findsOneWidget);
      }
      expect(handoffs, 2);
    },
  );
}
