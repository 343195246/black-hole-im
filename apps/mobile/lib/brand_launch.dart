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
      AnimationController(vsync: this, duration: const Duration(seconds: 2))
        ..addStatusListener((status) {
          if (status == AnimationStatus.completed) _dismiss();
        });
  late final _coverOpacity = _animation.drive(
    Tween<double>(begin: 1, end: 0).chain(
      CurveTween(curve: const Interval(0.81, 1, curve: Curves.easeInOutSine)),
    ),
  );
  late final _wordmark = _animation.drive(
    CurveTween(curve: const Interval(0.09, 0.525, curve: Curves.easeOutCubic)),
  );
  late final _wordmarkSlide = _wordmark.drive(
    Tween<Offset>(begin: const Offset(0, 0.16), end: Offset.zero),
  );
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
              child: FadeTransition(
                opacity: _coverOpacity,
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
                        RepaintBoundary(
                          child: CustomPaint(
                            size: const Size(260, 150),
                            painter: _AccretionLight(_animation, copper),
                          ),
                        ),
                        const Image(
                          image: horizonMark,
                          width: 112,
                          height: 112,
                          excludeFromSemantics: true,
                        ),
                        Transform.translate(
                          offset: const Offset(0, 66),
                          child: FadeTransition(
                            opacity: _wordmark,
                            child: SlideTransition(
                              position: _wordmarkSlide,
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
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}

class _AccretionLight extends CustomPainter {
  _AccretionLight(this.progress, this.color) : super(repaint: progress);
  final Animation<double> progress;
  final Color color;
  static const _radius = 100.0;
  static const _orbit = Interval(0, 0.85, curve: Curves.easeInOutSine);
  // A circular gradient rotates with the brush; the canvas projects it onto
  // the inclined orbit. The shader and brush live for the whole animation.
  late final _brush = Paint()
    ..style = PaintingStyle.stroke
    ..shader = SweepGradient(
      colors: [color.withAlpha(0), color.withAlpha(200), color.withAlpha(0)],
      stops: const [0, 0.62, 1],
    ).createShader(const Rect.fromLTRB(-_radius, -_radius, _radius, _radius));

  @override
  void paint(Canvas canvas, Size size) {
    final phase = _orbit.transform(progress.value);
    final intensity = math.sin(math.pi * phase);
    if (intensity < 0.001) return;
    final radiusX = 109 - 57 * phase;
    final radiusY = 33 - 19.5 * phase;
    _brush
      ..color = Color.fromRGBO(255, 255, 255, intensity)
      ..strokeWidth = 2.4 * _radius / radiusX;
    canvas.save();
    canvas.translate(size.width / 2, size.height / 2);
    canvas.rotate(-0.25);
    canvas.scale(radiusX / _radius, radiusY / _radius);
    canvas.rotate(math.pi * phase);
    canvas.drawCircle(Offset.zero, _radius, _brush);
    canvas.restore();
  }

  @override
  bool shouldRepaint(_AccretionLight old) =>
      old.progress != progress || old.color != color;
}
