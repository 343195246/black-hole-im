import 'package:material_ui/material_ui.dart';

import 'appearance_preferences.dart';

class SkinScope extends InheritedWidget {
  const SkinScope({
    super.key,
    required this.skin,
    required this.change,
    required super.child,
  });

  final AppSkin skin;
  final Future<bool> Function(AppSkin) change;

  static SkinScope? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<SkinScope>();

  @override
  bool updateShouldNotify(SkinScope oldWidget) => oldWidget.skin != skin;
}

final horizonLightTheme = _appTheme(
  const ColorScheme.light(
    primary: Color(0xff974b20),
    onPrimary: Colors.white,
    primaryContainer: Color(0xfff9e3ce),
    onPrimaryContainer: Color(0xff372116),
    secondary: Color(0xff765c49),
    onSecondary: Colors.white,
    secondaryContainer: Color(0xffefdfcf),
    onSecondaryContainer: Color(0xff37291e),
    surface: Color(0xfffffcf7),
    surfaceContainerLow: Color(0xfff1e9df),
    onSurface: Color(0xff25221e),
    onSurfaceVariant: Color(0xff62554b),
    outline: Color(0xff897969),
    outlineVariant: Color(0xffe3d8cb),
    error: Color(0xffa62a45),
  ),
  const Color(0xfff5f0e8),
);

final horizonDarkTheme = _appTheme(
  const ColorScheme.dark(
    primary: Color(0xffffb979),
    onPrimary: Color(0xff2d1608),
    primaryContainer: Color(0xff513622),
    onPrimaryContainer: Color(0xffffe6cf),
    secondary: Color(0xffdbbca2),
    onSecondary: Color(0xff302319),
    secondaryContainer: Color(0xff3c352f),
    onSecondaryContainer: Color(0xffeedccb),
    surface: Color(0xff1d2023),
    surfaceContainerLow: Color(0xff292b2c),
    onSurface: Color(0xfff4eee8),
    onSurfaceVariant: Color(0xffc9bdb1),
    outline: Color(0xff9f9184),
    outlineVariant: Color(0xff484440),
    error: Color(0xffffa0ae),
  ),
  const Color(0xff121519),
);

final lightAppTheme = _appTheme(
  const ColorScheme.light(
    primary: Color(0xffa82d60),
    onPrimary: Colors.white,
    primaryContainer: Color(0xfff8e6ee),
    onPrimaryContainer: Color(0xff251d24),
    surface: Colors.white,
    surfaceContainerLow: Color(0xfff5edf2),
    onSurface: Color(0xff251d24),
    onSurfaceVariant: Color(0xff62565e),
    outline: Color(0xff867482),
    outlineVariant: Color(0xffeee6ea),
    error: Color(0xffa62a45),
    errorContainer: Color(0xffffedea),
    onErrorContainer: Color(0xff831c1e),
  ),
  const Color(0xfff8f3f6),
);

final darkAppTheme = _appTheme(
  const ColorScheme.dark(
    primary: Color(0xfff193b7),
    onPrimary: Color(0xff251320),
    primaryContainer: Color(0xff4a263c),
    onPrimaryContainer: Color(0xfff6eef5),
    surface: Color(0xff211b23),
    surfaceContainerLow: Color(0xff2d2530),
    onSurface: Color(0xfff6eef5),
    onSurfaceVariant: Color(0xffc9bac6),
    outline: Color(0xff9a8497),
    outlineVariant: Color(0xff423644),
    error: Color(0xffffa0ae),
    errorContainer: Color(0xff512631),
    onErrorContainer: Color(0xffffd9df),
  ),
  const Color(0xff171319),
);

ThemeData _appTheme(ColorScheme colors, Color canvas) => ThemeData(
  colorScheme: colors,
  scaffoldBackgroundColor: canvas,
  appBarTheme: AppBarTheme(
    backgroundColor: colors.surface,
    foregroundColor: colors.onSurface,
    scrolledUnderElevation: 0,
  ),
  dividerColor: colors.outlineVariant,
  dividerTheme: DividerThemeData(color: colors.outlineVariant, thickness: 1),
  navigationBarTheme: NavigationBarThemeData(
    height: 64,
    backgroundColor: colors.surface,
    indicatorColor: colors.primaryContainer,
    iconTheme: WidgetStateProperty.resolveWith(
      (states) => IconThemeData(
        color: states.contains(WidgetState.selected)
            ? colors.primary
            : colors.onSurfaceVariant,
      ),
    ),
  ),
  dialogTheme: DialogThemeData(
    backgroundColor: colors.surface,
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
  ),
  filledButtonTheme: FilledButtonThemeData(
    style: FilledButton.styleFrom(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
      minimumSize: const Size(48, 48),
    ),
  ),
  inputDecorationTheme: InputDecorationTheme(
    filled: true,
    fillColor: colors.surface,
    hintStyle: TextStyle(color: colors.onSurfaceVariant),
    border: OutlineInputBorder(borderRadius: BorderRadius.circular(8)),
    enabledBorder: OutlineInputBorder(
      borderRadius: BorderRadius.circular(8),
      borderSide: BorderSide(color: colors.outline),
    ),
    focusedBorder: OutlineInputBorder(
      borderRadius: BorderRadius.circular(8),
      borderSide: BorderSide(color: colors.primary, width: 2),
    ),
  ),
);
