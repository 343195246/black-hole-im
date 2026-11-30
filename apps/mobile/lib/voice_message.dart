import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:just_audio/just_audio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:record/record.dart';

import 'api/fixture_attachment.dart';

typedef VoiceDraft = ({Uint8List bytes, int durationMs});

String _time(int milliseconds) {
  final seconds = milliseconds ~/ 1000;
  return '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}';
}

class VoiceComposer extends StatefulWidget {
  const VoiceComposer({
    super.key,
    required this.enabled,
    required this.playback,
    required this.onSend,
    required this.controls,
    this.showMicrophone = true,
  });

  final bool enabled;
  final ValueNotifier<Object?> playback;
  final Future<bool> Function(VoiceDraft) onSend;
  final Widget controls;
  final bool showMicrophone;

  @override
  State<VoiceComposer> createState() => _VoiceComposerState();
}

class _VoiceComposerState extends State<VoiceComposer>
    with WidgetsBindingObserver {
  AudioRecorder? _recorder;
  Directory? _directory;
  Future<void>? _starting;
  Timer? _timer;
  final _clock = Stopwatch();
  VoiceDraft? _draft;
  List<int>? _draftWaveform;
  bool _locked = false;
  bool _finishing = false;
  bool _cancel = false;
  bool _sending = false;
  bool _disposed = false;

  bool get _active => _recorder != null || _draft != null;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (ModalRoute.isCurrentOf(context) == false && _recorder != null) {
      unawaited(_finish(cancel: true));
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (_recorder != null &&
        (state == AppLifecycleState.paused ||
            state == AppLifecycleState.detached)) {
      unawaited(_finish(cancel: true));
    }
  }

  @override
  void didUpdateWidget(covariant VoiceComposer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.enabled && !widget.enabled && _recorder != null) {
      unawaited(_finish(cancel: true));
    }
  }

  @override
  void dispose() {
    _disposed = true;
    WidgetsBinding.instance.removeObserver(this);
    if (_recorder != null) unawaited(_finish(cancel: true));
    _timer?.cancel();
    super.dispose();
  }

  void _error(String text) {
    if (mounted && !_disposed) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
    }
  }

  void _start({required bool locked}) {
    if (!widget.enabled || _active) return;
    FocusScope.of(context).unfocus();
    widget.playback.value = null;
    final recorder = AudioRecorder();
    setState(() {
      _recorder = recorder;
      _locked = locked;
      _cancel = false;
    });
    _starting = _openMicrophone(recorder);
  }

  Future<void> _openMicrophone(AudioRecorder recorder) async {
    try {
      if (!await recorder.hasPermission()) {
        _error('请在系统设置中允许使用麦克风。');
        _cancel = true;
      }
      if (!_cancel && !_finishing) {
        final directory = _directory = await Directory.systemTemp.createTemp(
          'bh-record-',
        );
        if (!_cancel && !_finishing) {
          await recorder.start(
            const RecordConfig(
              encoder: AudioEncoder.wav,
              sampleRate: 16000,
              numChannels: 1,
            ),
            path: '${directory.path}/voice.wav',
          );
          _clock
            ..reset()
            ..start();
        }
      }
    } on Exception {
      _error('无法启用麦克风，请检查系统权限和输入设备。');
      _cancel = true;
    }
    if (_finishing) return;
    if (_cancel) {
      // Cleanup waits for this startup attempt to settle.
      scheduleMicrotask(() => unawaited(_finish(cancel: true)));
      return;
    }
    _timer = Timer.periodic(const Duration(milliseconds: 100), (_) {
      if (_clock.elapsedMilliseconds >= maxVoiceDurationMs) {
        unawaited(_finish());
      } else if (mounted && !_disposed) {
        setState(() {});
      }
    });
  }

  Future<void> _finish({bool cancel = false}) async {
    _cancel |= cancel;
    final recorder = _recorder;
    if (recorder == null || _finishing) return;
    _finishing = true;
    _timer?.cancel();
    if (mounted && !_disposed) setState(() {});
    VoiceDraft? draft;
    try {
      await _starting;
      if (_cancel) {
        await recorder.cancel();
      } else if (_clock.isRunning) {
        _clock.stop();
        final path = await recorder.stop();
        final duration = _clock.elapsedMilliseconds.clamp(
          0,
          maxVoiceDurationMs,
        );
        if (!_cancel && path != null) {
          final bytes = await File(path).readAsBytes();
          if (validVoiceDuration(duration, bytes.length)) {
            draft = (bytes: bytes, durationMs: duration);
          } else {
            _error('录音时长需在 0.3 秒到 2 分钟之间。');
          }
        }
      } else {
        _error('录音太短，请重试。');
      }
    } on Exception {
      if (!_cancel) _error('无法读取录音，请重试。');
    } finally {
      _clock
        ..stop()
        ..reset();
      try {
        await recorder.dispose();
      } on Exception {
        // The microphone may already have disconnected.
      }
      await _deleteVoiceDirectory(_directory);
      _directory = null;
      _recorder = null;
      _starting = null;
      _finishing = false;
      if (mounted && !_disposed)
        setState(() {
          _draft = _cancel ? null : draft;
          _draftWaveform = _draft == null ? null : voiceWaveform(_draft!.bytes);
        });
    }
  }

  void _slide(LongPressMoveUpdateDetails details) {
    if (_locked || _finishing || _recorder == null) return;
    final offset = details.offsetFromOrigin;
    if (offset.dx <= -64 && -offset.dx >= -offset.dy) {
      unawaited(_finish(cancel: true));
    } else if (offset.dy <= -64) {
      setState(() => _locked = true);
    }
  }

  Future<void> _send() async {
    final draft = _draft;
    if (_sending || !widget.enabled || draft == null) return;
    widget.playback.value = null;
    setState(() => _sending = true);
    try {
      if (await widget.onSend(draft) && mounted) _draft = null;
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final draft = _draft;
    final recordEnabled = widget.enabled || _recorder != null;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        Expanded(
          child: !_active
              ? widget.controls
              : Row(
                  children: [
                    IconButton(
                      tooltip: '取消语音',
                      icon: const Icon(Icons.delete_outline),
                      onPressed: _sending
                          ? null
                          : () {
                              if (draft == null) {
                                unawaited(_finish(cancel: true));
                              } else {
                                setState(() => _draft = null);
                              }
                            },
                    ),
                    if (draft != null) ...[
                      Expanded(
                        child: VoiceMessagePlayer(
                          durationMs: draft.durationMs,
                          waveform: _draftWaveform,
                          playback: widget.playback,
                          load: () async => draft.bytes,
                          preview: true,
                        ),
                      ),
                      IconButton(
                        tooltip: '发送语音',
                        onPressed: _sending || !widget.enabled ? null : _send,
                        icon: const Icon(Icons.send),
                      ),
                    ] else ...[
                      Expanded(
                        child: Text(
                          _finishing
                              ? '正在准备试听…'
                              : '${_time(_clock.elapsedMilliseconds)}  ${_locked ? '录音中' : '左滑取消 · 上滑锁定'}',
                        ),
                      ),
                      if (_locked)
                        IconButton(
                          tooltip: '完成录音',
                          onPressed: _finishing ? null : () => _finish(),
                          icon: const Icon(Icons.stop_circle_outlined),
                        ),
                    ],
                  ],
                ),
        ),
        // Keep the gesture target mounted while its pointer is down.
        Offstage(
          offstage:
              draft != null || (!widget.showMicrophone && _recorder == null),
          child: Tooltip(
            message: '录制语音',
            child: Semantics(
              button: true,
              label: '录制语音',
              enabled: recordEnabled,
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: recordEnabled ? () => _start(locked: true) : null,
                onLongPressStart: recordEnabled
                    ? (_) => _start(locked: false)
                    : null,
                onLongPressMoveUpdate: _slide,
                onLongPressEnd: (_) {
                  if (!_locked && _recorder != null) unawaited(_finish());
                },
                onLongPressCancel: () {
                  if (!_locked && _recorder != null)
                    unawaited(_finish(cancel: true));
                },
                child: SizedBox(
                  width: 48,
                  height: 48,
                  child: Icon(
                    _locked && _recorder != null
                        ? Icons.lock_outline
                        : Icons.mic_none,
                    color: recordEnabled
                        ? Theme.of(context).colorScheme.primary
                        : Theme.of(context).disabledColor,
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

class VoiceMessagePlayer extends StatefulWidget {
  const VoiceMessagePlayer({
    super.key,
    required this.durationMs,
    required this.load,
    required this.playback,
    this.waveform,
    this.preview = false,
  });

  final int durationMs;
  final Future<Uint8List> Function() load;
  final ValueNotifier<Object?> playback;
  final List<int>? waveform;
  final bool preview;

  @override
  State<VoiceMessagePlayer> createState() => _VoiceMessagePlayerState();
}

class _VoiceMessagePlayerState extends State<VoiceMessagePlayer> {
  AudioPlayer? _player;
  Directory? _directory;
  bool _loading = false;
  String? _error;
  List<int>? _decodedWaveform;

  @override
  void initState() {
    super.initState();
    widget.playback.addListener(_pauseIfInactive);
  }

  void _pauseIfInactive() {
    if (widget.playback.value == this) return;
    final player = _player;
    if (player != null) unawaited(player.pause().catchError((Object _) {}));
  }

  @override
  void dispose() {
    widget.playback.removeListener(_pauseIfInactive);
    unawaited(_release());
    super.dispose();
  }

  Future<void> _release() async {
    final player = _player;
    final directory = _directory;
    _player = null;
    _directory = null;
    try {
      await player?.dispose();
    } on Exception {
      // The native player may already have been released.
    } finally {
      await _deleteVoiceDirectory(directory);
    }
  }

  Future<void> _toggle() async {
    if (_loading) return;
    final current = _player;
    if (current?.playing == true &&
        current?.processingState != ProcessingState.completed) {
      await current?.pause();
      return;
    }
    widget.playback.value = this;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      if (_player == null) {
        final bytes = await widget.load();
        if (!mounted || widget.playback.value != this) return;
        if (widget.waveform == null) _decodedWaveform = voiceWaveform(bytes);
        final directory = await Directory.systemTemp.createTemp('bh-play-');
        if (!mounted) {
          await _deleteVoiceDirectory(directory);
          return;
        }
        _directory = directory;
        final file = await File('${directory.path}/voice.wav')
            .writeAsBytes(bytes);
        if (!mounted) return;
        final player = _player = AudioPlayer();
        await player.setFilePath(file.path);
      }
      final player = _player;
      if (!mounted || player == null || widget.playback.value != this) return;
      if (player.processingState == ProcessingState.completed)
        await player.seek(Duration.zero);
      unawaited(
        player.play().catchError((Object _) {
          if (mounted) setState(() => _error = '无法播放');
        }),
      );
    } on Exception {
      await _release();
      if (mounted) setState(() => _error = '无法播放');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) => StreamBuilder<PlayerState>(
    stream: _player?.playerStateStream,
    builder: (context, snapshot) {
      final completed =
          snapshot.data?.processingState == ProcessingState.completed;
      final playing = snapshot.data?.playing == true && !completed;
      final player = _player;
      final colors = Theme.of(context).colorScheme;
      return ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 230),
        child: Row(
          children: [
            IconButton.filled(
              tooltip: _loading
                  ? '正在加载语音'
                  : playing
                  ? '暂停语音'
                  : _error != null
                  ? '重试播放语音'
                  : widget.preview
                  ? '试听录音'
                  : '播放语音',
              onPressed: _loading ? null : _toggle,
              icon: Icon(playing ? Icons.pause : Icons.play_arrow),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: StreamBuilder<Duration>(
                stream: player?.positionStream,
                builder: (context, position) {
                  final duration =
                      player?.duration?.inMilliseconds ?? widget.durationMs;
                  final elapsed = completed
                      ? 0
                      : (position.data?.inMilliseconds ?? 0).clamp(0, duration);
                  final remaining = ((duration - elapsed) / 1000).ceil();
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      SizedBox(
                        width: double.infinity,
                        height: 24,
                        child: CustomPaint(
                          painter: _VoiceWaveform(
                            widget.waveform ?? _decodedWaveform,
                            duration == 0 ? 0 : elapsed / duration,
                            playedColor: colors.primary,
                            trackColor: colors.outline,
                          ),
                        ),
                      ),
                      Semantics(
                        liveRegion: _loading || _error != null,
                        child: Text(
                          _loading
                              ? '加载语音…'
                              : _error ?? _time(remaining * 1000),
                          style: Theme.of(context).textTheme.bodySmall
                              ?.copyWith(
                                color: _error == null
                                    ? colors.onSurfaceVariant
                                    : colors.error,
                              ),
                        ),
                      ),
                    ],
                  );
                },
              ),
            ),
          ],
        ),
      );
    },
  );
}

class _VoiceWaveform extends CustomPainter {
  const _VoiceWaveform(
    this.samples,
    this.progress, {
    required this.playedColor,
    required this.trackColor,
  });

  final List<int>? samples;
  final double progress;
  final Color playedColor;
  final Color trackColor;

  @override
  void paint(Canvas canvas, Size size) {
    final step = size.width / voiceWaveformBars;
    final paint = Paint()
      ..strokeCap = StrokeCap.round
      ..strokeWidth = (step * 0.55).clamp(1.0, 3.0);
    for (var index = 0; index < voiceWaveformBars; index++) {
      final x = (index + 0.5) * step;
      final half = 1 + (samples?[index] ?? 0) / 31 * (size.height / 2 - 3);
      paint.color = progress >= (index + 0.5) / voiceWaveformBars
          ? playedColor
          : trackColor;
      canvas.drawLine(
        Offset(x, size.height / 2 - half),
        Offset(x, size.height / 2 + half),
        paint,
      );
    }
  }

  @override
  bool shouldRepaint(_VoiceWaveform oldDelegate) =>
      samples != oldDelegate.samples ||
      progress != oldDelegate.progress ||
      playedColor != oldDelegate.playedColor ||
      trackColor != oldDelegate.trackColor;
}

Future<void> _deleteVoiceDirectory(Directory? directory) async {
  try {
    await directory?.delete(recursive: true);
  } on FileSystemException {
    // Temporary recording files are scoped to the application cache.
  }
}
