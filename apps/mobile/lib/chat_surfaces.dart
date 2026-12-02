import 'dart:ui' show ImageFilter;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'app_theme.dart';
import 'appearance_preferences.dart';

class ChatScaffold extends StatelessWidget {
  const ChatScaffold({
    super.key,
    this.appBar,
    required this.body,
    this.bottomNavigationBar,
    this.directory = false,
  });

  final AppBar? appBar;
  final Widget body;
  final Widget? bottomNavigationBar;
  final bool directory;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final dark = theme.brightness == Brightness.dark;
    final skin = SkinScope.maybeOf(context)?.skin ?? AppSkin.horizon;
    return Stack(
      fit: StackFit.expand,
      children: [
        AnnotatedRegion<SystemUiOverlayStyle>(
          value: (dark ? SystemUiOverlayStyle.light : SystemUiOverlayStyle.dark)
              .copyWith(
                statusBarColor: Colors.transparent,
                systemNavigationBarColor: Colors.transparent,
              ),
          child: RepaintBoundary(
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: theme.scaffoldBackgroundColor,
                image: DecorationImage(
                  image: AssetImage(skin.wallpaper(theme.brightness)),
                  fit: BoxFit.cover,
                  opacity: MediaQuery.highContrastOf(context)
                      ? 0.06
                      : directory
                      ? 0.27
                      : 1,
                ),
              ),
            ),
          ),
        ),
        Scaffold(
          backgroundColor: Colors.transparent,
          appBar: appBar == null ? null : _FloatingChatBar(bar: appBar!),
          body: body,
          bottomNavigationBar: bottomNavigationBar,
        ),
      ],
    );
  }
}

/// Clip the blur to fixed controls so scrolling messages remain cheap to paint.
class FrostedPanel extends StatelessWidget {
  const FrostedPanel({super.key, required this.child, this.radius = 26});

  final Widget child;
  final double radius;
  static final _blur = ImageFilter.blur(sigmaX: 13, sigmaY: 13);

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final dark = theme.brightness == Brightness.dark;
    final opaque = MediaQuery.highContrastOf(context);
    final curve = BorderRadius.circular(radius);
    final panel = Material(
      color: theme.colorScheme.surface.withValues(
        alpha: opaque
            ? 1
            : dark
            ? 0.82
            : 0.80,
      ),
      shape: RoundedRectangleBorder(
        borderRadius: curve,
        side: BorderSide(
          color: opaque
              ? theme.colorScheme.outline
              : dark
              ? theme.colorScheme.onSurface.withValues(alpha: 0.24)
              : const Color(0xe0ffffff),
        ),
      ),
      child: child,
    );
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: curve,
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: dark ? 0.22 : 0.09),
            blurRadius: 12,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: curve,
        child: opaque ? panel : BackdropFilter(filter: _blur, child: panel),
      ),
    );
  }
}

class _FloatingChatBar extends StatelessWidget implements PreferredSizeWidget {
  const _FloatingChatBar({required this.bar});

  final AppBar bar;

  @override
  Size get preferredSize => Size.fromHeight(bar.preferredSize.height + 10);

  @override
  Widget build(BuildContext context) => SafeArea(
    bottom: false,
    child: Padding(
      padding: const EdgeInsets.fromLTRB(10, 5, 10, 5),
      child: FrostedPanel(child: bar),
    ),
  );
}
