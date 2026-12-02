import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:material_ui/material_ui.dart';

enum AppSkin {
  horizon('事件视界'),
  orbit('轨道星图');

  const AppSkin(this.label);
  final String label;

  String wallpaper(Brightness brightness) =>
      'assets/wallpapers/$name-${brightness.name}.webp';
}

class AppearancePreferences {
  const AppearancePreferences();

  static const _storage = FlutterSecureStorage(
    iOptions: IOSOptions(
      accessibility: KeychainAccessibility.unlocked_this_device,
    ),
  );
  static const _themeKey = 'blackhole.appearance.theme';
  static const _skinKey = 'blackhole.appearance.skin';

  Future<ThemeMode> load() async =>
      switch (await _storage.read(key: _themeKey)) {
        'light' => ThemeMode.light,
        'dark' => ThemeMode.dark,
        _ => ThemeMode.system,
      };

  Future<void> save(ThemeMode mode) =>
      _storage.write(key: _themeKey, value: mode.name);

  Future<AppSkin> loadSkin() async =>
      await _storage.read(key: _skinKey) == AppSkin.orbit.name
      ? AppSkin.orbit
      : AppSkin.horizon;

  Future<void> saveSkin(AppSkin skin) =>
      _storage.write(key: _skinKey, value: skin.name);
}
