import 'package:material_ui/material_ui.dart';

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
