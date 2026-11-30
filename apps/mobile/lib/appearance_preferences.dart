import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:material_ui/material_ui.dart';

class AppearancePreferences {
  const AppearancePreferences();

  static const _storage = FlutterSecureStorage(
    iOptions: IOSOptions(
      accessibility: KeychainAccessibility.unlocked_this_device,
    ),
  );
  static const _themeKey = 'blackhole.appearance.theme';

  Future<ThemeMode> load() async =>
      switch (await _storage.read(key: _themeKey)) {
        'light' => ThemeMode.light,
        'dark' => ThemeMode.dark,
        _ => ThemeMode.system,
      };

  Future<void> save(ThemeMode mode) =>
      _storage.write(key: _themeKey, value: mode.name);
}
