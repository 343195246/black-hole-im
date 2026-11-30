import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show listEquals;
import 'package:material_ui/material_ui.dart';

import 'api/im_api.dart';

final _peerPhotos =
    Expando<Map<String, ({DateTime until, Future<Uint8List?> photo})>>();

Uint8List? decodeProfileAvatar(Object? value) {
  if (value is! String || value.isEmpty) return null;
  try {
    return base64Decode(value);
  } on FormatException {
    return null;
  }
}

Future<Uint8List?> loadPeerAvatar(ImApi api, Session session, String user) {
  final cache = _peerPhotos[session] ??= {};
  final now = DateTime.now();
  final previous = cache[user];
  if (previous != null && previous.until.isAfter(now)) return previous.photo;
  final photo = api
      .userProfile(session, user: user)
      .then(
        (profile) => decodeProfileAvatar(profile['avatar_png']),
        onError: (Object _) => null,
      );
  cache.remove(user);
  cache[user] = (until: now.add(const Duration(minutes: 1)), photo: photo);
  if (cache.length > 128) cache.remove(cache.keys.first);
  return photo;
}

void invalidatePeerAvatar(Session session, String user) {
  _peerPhotos[session]?.remove(user);
}

class UserProfilePage extends StatefulWidget {
  const UserProfilePage({
    super.key,
    required this.api,
    required this.session,
    this.user,
    this.onMessage,
    this.onCall,
  });

  final ImApi api;
  final Session session;
  final String? user;
  final VoidCallback? onMessage;
  final ValueChanged<bool>? onCall;

  @override
  State<UserProfilePage> createState() => _UserProfilePageState();
}

class _UserProfilePageState extends State<UserProfilePage> {
  final _form = GlobalKey<FormState>();
  final _name = TextEditingController();
  final _bio = TextEditingController();
  JsonObject? _profile;
  Uint8List? _photo;
  bool _photoChanged = false;
  String? _progress;
  bool _editing = false;
  ({String message, bool error})? _status;
  bool get _own => widget.user == null;
  bool get _busy => _progress != null;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _name.dispose();
    _bio.dispose();
    super.dispose();
  }

  void _show(JsonObject profile) {
    _profile = profile;
    _name.text = (profile['display_name'] as String?)?.trim() ?? '';
    if (_name.text.isEmpty) _name.text = stringField(profile, 'username');
    _bio.text = profile['bio'] as String? ?? '';
    _photo = decodeProfileAvatar(profile['avatar_png']);
    _photoChanged = false;
  }

  Future<void> _load() async {
    setState(() {
      _progress = '正在加载资料';
      _status = null;
    });
    try {
      final result = await widget.api.userProfile(
        widget.session,
        user: widget.user,
      );
      if (mounted) _show(result);
    } on ImApiError catch (error) {
      if (mounted) _status = (message: error.message, error: true);
    } on FormatException {
      if (mounted) _status = (message: '无法读取用户资料。', error: true);
    } finally {
      if (mounted) setState(() => _progress = null);
    }
  }

  Future<void> _save() async {
    if (_busy || _form.currentState?.validate() != true) return;
    final profile = _profile!;
    final name = _name.text.trim();
    final bio = _bio.text.trim();
    final photo = _photo;
    final before = (profile['display_name'] as String?)?.trim() ?? '';
    final beforeBio = (profile['bio'] as String?)?.trim() ?? '';
    final avatarChanged =
        _photoChanged &&
        !listEquals(photo, decodeProfileAvatar(profile['avatar_png']));
    final patch = <String, Object?>{
      if (name != (before.isEmpty ? profile['username'] : before))
        'display_name': name,
      if (bio != beforeBio) 'bio': bio,
      if (avatarChanged) 'avatar_png': photo == null ? '' : base64Encode(photo),
    };
    if (patch.isEmpty) {
      _cancelEdit();
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _progress = '正在保存资料';
      _status = null;
    });
    try {
      final result = await widget.api.updateProfile(widget.session, patch);
      if (!mounted) return;
      _show(result);
      if (result['user_id'] case final String user) {
        invalidatePeerAvatar(widget.session, user);
      }
      _editing = false;
      _status = (message: '资料已保存。', error: false);
    } on ImApiError catch (error) {
      if (mounted) _status = (message: error.message, error: true);
    } finally {
      if (mounted) setState(() => _progress = null);
    }
  }

  void _cancelEdit() {
    if (_busy || !_editing) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _show(_profile!);
      _editing = false;
      _status = null;
    });
  }

  Future<void> _pickPhoto() async {
    if (_busy || !_editing) return;
    setState(() {
      _progress = '正在处理头像';
      _status = null;
    });
    try {
      final file = await FilePicker.pickFile(type: FileType.image);
      if (file == null || !mounted) return;
      if ((await file.length() ?? 0) > 10000000) throw const FormatException();
      final bytes = await file.readAsBytes();
      if (bytes.length > 10000000) throw const FormatException();
      final codec = await ui.instantiateImageCodec(bytes);
      try {
        final image = (await codec.getNextFrame()).image;
        try {
          final crop = math.min(image.width, image.height).toDouble();
          final rect = Rect.fromCenter(
            center: Offset(image.width / 2, image.height / 2),
            width: crop,
            height: crop,
          );
          final png = await _avatarPng(image, rect, 96);
          final photo = png.length <= 32768
              ? png
              : await _avatarPng(image, rect, 64);
          if (mounted) {
            _photo = photo;
            _photoChanged = true;
            _status = null;
          }
        } finally {
          image.dispose();
        }
      } finally {
        codec.dispose();
      }
    } on Exception {
      if (mounted) {
        _status = (message: '无法读取图片，请选择 10 MB 以内的图片。', error: true);
      }
    } finally {
      if (mounted) setState(() => _progress = null);
    }
  }

  Widget _identity(String username) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final photo = _photo;
    return ValueListenableBuilder<TextEditingValue>(
      valueListenable: _name,
      builder: (context, value, _) {
        final name = value.text.trim();
        final displayName = name.isEmpty ? username : name;
        final initial = displayName.characters.firstOrNull ?? '·';
        return Row(
          children: [
            ExcludeSemantics(
              child: CircleAvatar(
                radius: 32,
                backgroundColor: colors.primaryContainer,
                foregroundColor: colors.onPrimaryContainer,
                foregroundImage: photo == null ? null : MemoryImage(photo),
                onForegroundImageError: photo == null ? null : (_, _) {},
                child: Text(initial.toUpperCase()),
              ),
            ),
            const SizedBox(width: 16),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Semantics(
                    header: true,
                    child: Text(
                      displayName,
                      style: theme.textTheme.titleLarge?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  const SizedBox(height: 4),
                  SelectableText(
                    '@$username',
                    style: theme.textTheme.bodyMedium?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }

  Widget _viewProfile() {
    final theme = Theme.of(context);
    final call = widget.onCall;
    final bio = _bio.text;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (_own || widget.onMessage != null || call != null) ...[
          const SizedBox(height: 16),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              if (_own)
                FilledButton.icon(
                  onPressed: _busy
                      ? null
                      : () => setState(() {
                          _editing = true;
                          _status = null;
                        }),
                  icon: const Icon(Icons.edit_outlined, size: 20),
                  label: const Text('编辑资料'),
                ),
              if (widget.onMessage != null)
                FilledButton.icon(
                  onPressed: widget.onMessage,
                  icon: const Icon(Icons.chat_bubble_outline, size: 20),
                  label: const Text('发消息'),
                ),
              if (call != null) ...[
                OutlinedButton.icon(
                  onPressed: () => call(false),
                  icon: const Icon(Icons.call_outlined, size: 20),
                  label: const Text('语音通话'),
                ),
                OutlinedButton.icon(
                  onPressed: () => call(true),
                  icon: const Icon(Icons.videocam_outlined, size: 20),
                  label: const Text('视频通话'),
                ),
              ],
            ],
          ),
        ],
        const SizedBox(height: 16),
        const Divider(),
        const SizedBox(height: 16),
        Semantics(
          header: true,
          child: Text('个人简介', style: theme.textTheme.titleSmall),
        ),
        const SizedBox(height: 8),
        if (bio.isEmpty)
          Text(
            '暂无个人简介',
            style: theme.textTheme.bodyMedium?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          )
        else
          SelectableText(bio, style: theme.textTheme.bodyLarge),
      ],
    );
  }

  Widget _editProfile() => Form(
    key: _form,
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const SizedBox(height: 16),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            OutlinedButton.icon(
              onPressed: _busy ? null : _pickPhoto,
              icon: const Icon(Icons.photo_camera_outlined, size: 20),
              label: const Text('更换头像'),
            ),
            if (_photo != null)
              TextButton(
                onPressed: _busy
                    ? null
                    : () => setState(() {
                        _photo = null;
                        _photoChanged = true;
                        _status = null;
                      }),
                child: const Text('移除头像'),
              ),
          ],
        ),
        const SizedBox(height: 16),
        TextFormField(
          controller: _name,
          enabled: !_busy,
          maxLength: 64,
          textInputAction: TextInputAction.next,
          decoration: const InputDecoration(labelText: '显示名称'),
          validator: (value) =>
              value?.trim().isNotEmpty == true ? null : '请输入显示名称',
        ),
        const SizedBox(height: 8),
        TextFormField(
          controller: _bio,
          enabled: !_busy,
          minLines: 3,
          maxLines: 5,
          maxLength: 160,
          decoration: const InputDecoration(labelText: '个人简介'),
        ),
        if (_status case final status?) _statusMessage(status),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            FilledButton(
              onPressed: _busy ? null : _save,
              child: const Text('保存资料'),
            ),
            TextButton(
              onPressed: _busy ? null : _cancelEdit,
              child: const Text('取消'),
            ),
          ],
        ),
      ],
    ),
  );

  Widget _statusMessage(({String message, bool error}) status) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: status.error
              ? colors.errorContainer
              : colors.surfaceContainerLow,
          borderRadius: BorderRadius.circular(8),
        ),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Semantics(
            liveRegion: true,
            child: Text(
              status.message,
              style: TextStyle(
                color: status.error
                    ? colors.onErrorContainer
                    : colors.onSurface,
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final profile = _profile;
    final username = profile?['username'] as String? ?? '';
    final progress = _progress;
    return PopScope(
      canPop: !_editing,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _cancelEdit();
      },
      child: Scaffold(
        backgroundColor: Theme.of(context).colorScheme.surface,
        appBar: AppBar(
          leading: _editing ? BackButton(onPressed: _cancelEdit) : null,
          title: Text(
            _editing
                ? '编辑资料'
                : _own
                ? '我的个人资料'
                : '用户资料',
          ),
          bottom: progress == null
              ? null
              : PreferredSize(
                  preferredSize: const Size.fromHeight(4),
                  child: LinearProgressIndicator(semanticsLabel: progress),
                ),
        ),
        body: SafeArea(
          top: false,
          child: Align(
            alignment: Alignment.topCenter,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 520),
              child: ListView(
                padding: const EdgeInsets.fromLTRB(16, 20, 16, 24),
                keyboardDismissBehavior:
                    ScrollViewKeyboardDismissBehavior.onDrag,
                children: [
                  if (profile != null) ...[
                    _identity(username),
                    _editing ? _editProfile() : _viewProfile(),
                  ],
                  if (!_editing)
                    if (_status case final status?) _statusMessage(status),
                  if (profile == null && !_busy)
                    Align(
                      alignment: AlignmentDirectional.centerStart,
                      child: OutlinedButton(
                        onPressed: _load,
                        child: const Text('重试'),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

Future<Uint8List> _avatarPng(ui.Image source, Rect crop, int size) async {
  final recorder = ui.PictureRecorder();
  Canvas(recorder).drawImageRect(
    source,
    crop,
    Rect.fromLTWH(0, 0, size.toDouble(), size.toDouble()),
    Paint()..filterQuality = FilterQuality.medium,
  );
  final picture = recorder.endRecording();
  try {
    final resized = await picture.toImage(size, size);
    try {
      return (await resized.toByteData(format: ui.ImageByteFormat.png))!.buffer
          .asUint8List();
    } finally {
      resized.dispose();
    }
  } finally {
    picture.dispose();
  }
}
