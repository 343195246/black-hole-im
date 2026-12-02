import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

const horizonMark = AssetImage('assets/brand/horizon-mark.png');

/// Keeps the navigator mounted while the native launch screen hands off to Flutter.
class BrandLaunch extends StatefulWidget {
  const BrandLaunch({super.key, required this.child, this.onNativeHandoff});

  final Widget child;
  final VoidCallback? onNativeHandoff;

  @override
  State<BrandLaunch> createState() => _BrandLaunchState();
}

class _BrandLaunchState extends State<BrandLaunch>
    with SingleTickerProviderStateMixin {
  late final _animation =
      AnimationController(
        vsync: this,
        duration: const Duration(milliseconds: 900),
      )..addStatusListener((status) {
        if (status == AnimationStatus.completed) _dismiss();
      });
  bool _started = false;
  bool _finished = false;
  bool _handedOff = false;

  void _handoff() {
    if (_handedOff) return;
    _handedOff = true;
    widget.onNativeHandoff?.call();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_finished) return;
    if (MediaQuery.disableAnimationsOf(context) ||
        MediaQuery.accessibleNavigationOf(context)) {
      _finished = true;
      _animation.stop();
      _handoff();
    } else if (!_started) {
      _started = true;
      if (widget.onNativeHandoff == null) {
        _animation.forward();
      } else {
        // Only hold the native frame for the bundled mark. The destination
        // is already mounting and restores its session independently.
        precacheImage(horizonMark, context).whenComplete(() {
          if (!mounted) return;
          _handoff();
          if (!_finished) _animation.forward();
        });
      }
    }
  }

  void _dismiss() {
    if (_finished) return;
    _animation.stop();
    setState(() => _finished = true);
  }

  @override
  void dispose() {
    _handoff();
    _animation.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // Native launch resources use the system appearance, even when the user
    // selected a different brightness for the chat interface.
    final night = MediaQuery.platformBrightnessOf(context) == Brightness.dark;
    final ink = night ? const Color(0xfff6eee2) : const Color(0xff302924);
    final copper = night ? const Color(0xffffb979) : const Color(0xff974b20);
    return Stack(
      fit: StackFit.expand,
      children: [
        ExcludeFocus(
          excluding: !_finished,
          child: ExcludeSemantics(
            excluding: !_finished,
            child: IgnorePointer(ignoring: !_finished, child: widget.child),
          ),
        ),
        if (!_finished)
          Semantics(
            label: 'Black Hole IM，跳过开屏动画',
            button: true,
            child: GestureDetector(
              key: const ValueKey('brand-launch'),
              behavior: HitTestBehavior.opaque,
              onTap: _dismiss,
              child: AnimatedBuilder(
                animation: _animation,
                child: const Image(
                  image: horizonMark,
                  width: 112,
                  height: 112,
                  excludeFromSemantics: true,
                ),
                builder: (context, mark) {
                  final t = _animation.value;
                  final wordmark = const Interval(
                    0.12,
                    0.58,
                    curve: Curves.easeOut,
                  ).transform(t);
                  return Opacity(
                    opacity:
                        1 -
                        const Interval(
                          0.78,
                          1,
                          curve: Curves.easeIn,
                        ).transform(t),
                    child: AnnotatedRegion<SystemUiOverlayStyle>(
                      value:
                          (night
                                  ? SystemUiOverlayStyle.light
                                  : SystemUiOverlayStyle.dark)
                              .copyWith(
                                statusBarColor: Colors.transparent,
                                systemNavigationBarColor: Colors.transparent,
                              ),
                      child: ColoredBox(
                        color: night
                            ? const Color(0xff121519)
                            : const Color(0xfff5f0e8),
                        child: Stack(
                          alignment: Alignment.center,
                          children: [
                            CustomPaint(
                              size: const Size(260, 150),
                              painter: _AccretionLight(t, copper),
                            ),
                            mark!,
                            Transform.translate(
                              offset: Offset(0, 66 + 4 * (1 - wordmark)),
                              child: Opacity(
                                opacity: wordmark,
                                child: Text(
                                  'Black Hole IM',
                                  style: TextStyle(
                                    fontFamily: 'Roboto',
                                    fontFamilyFallback: const [
                                      'Helvetica Neue',
                                      'sans-serif',
                                    ],
                                    fontSize: 21,
                                    fontWeight: FontWeight.w600,
                                    letterSpacing: 0.4,
                                    decoration: TextDecoration.none,
                                    color: ink,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
          ),
      ],
    );
  }
}

class _AccretionLight extends CustomPainter {
  const _AccretionLight(this.progress, this.color);
  final double progress;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final phase = const Interval(
      0,
      0.76,
      curve: Curves.easeOutCubic,
    ).transform(progress);
    final intensity = math.sin(math.pi * phase);
    if (intensity < 0.001) return;
    canvas.translate(size.width / 2, size.height / 2);
    canvas.rotate(-0.25);
    final track = Rect.fromCenter(
      center: Offset.zero,
      width: 218 - 114 * phase,
      height: 66 - 39 * phase,
    );
    final brush = Paint()
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round
      ..strokeWidth = 1.4
      ..shader = SweepGradient(
        colors: [
          color.withValues(alpha: 0),
          color.withValues(alpha: intensity * 0.78),
          color.withValues(alpha: 0),
        ],
        stops: const [0, 0.62, 1],
        transform: GradientRotation(math.pi * phase),
      ).createShader(track);
    canvas.drawOval(track, brush);
  }

  @override
  bool shouldRepaint(_AccretionLight old) =>
      old.progress != progress || old.color != color;
}
