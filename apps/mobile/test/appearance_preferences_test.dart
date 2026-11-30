import 'package:black_hole_im/appearance_preferences.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test(
    'device appearance defaults to system and round-trips each mode',
    () async {
      FlutterSecureStorage.setMockInitialValues({});
      const preferences = AppearancePreferences();
      expect(await preferences.load(), ThemeMode.system);
      for (final mode in [ThemeMode.dark, ThemeMode.light, ThemeMode.system]) {
        await preferences.save(mode);
        expect(await const AppearancePreferences().load(), mode);
      }
    },
  );
}
