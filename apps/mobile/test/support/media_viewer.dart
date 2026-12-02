import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

Future<void> waitForViewerPhoto(WidgetTester tester, String filename) async {
  final page = find.ancestor(
    of: find.text(filename).hitTestable(),
    matching: find.byType(Scaffold),
  );
  final surface = find.descendant(
    of: page,
    matching: find.byType(InteractiveViewer),
  );
  final decoded = find.descendant(
    of: surface,
    matching: find.byWidgetPredicate((w) => w is RawImage && w.image != null),
  );
  final loading = find.descendant(
    of: surface,
    matching: find.byWidgetPredicate(
      (w) => w is CircularProgressIndicator && w.semanticsLabel == '正在加载媒体',
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 350));
  // Let the engine finish its real codec work while the loading arc continues
  // to tick on the test clock. A decoded thumbnail alone is insufficient.
  for (var frame = 0; frame < 80; frame++) {
    if (decoded.evaluate().isNotEmpty && loading.evaluate().isEmpty) {
      final route = ModalRoute.of(tester.element(surface.first));
      if (route?.animation?.isCompleted == true) {
        await tester.pump();
        return;
      }
    }
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 8)),
    );
    await tester.pump(const Duration(milliseconds: 16));
  }
  expect(
    decoded,
    findsAtLeastNWidgets(1),
    reason: 'decoded original for $filename',
  );
  expect(loading, findsNothing, reason: 'first frame for $filename');
  expect(
    ModalRoute.of(tester.element(surface.first))?.animation?.isCompleted,
    isTrue,
    reason: 'viewer transition for $filename',
  );
}
