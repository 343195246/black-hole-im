import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:file_picker/file_picker.dart';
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
  bool _busy = false;
  bool _editing = false;
  String? _status;
  bool get _own => widget.user == null;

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
      _busy = true;
      _status = null;
    });
    try {
      final result = await widget.api.userProfile(
        widget.session,
        user: widget.user,
      );
      if (mounted) _show(result);
    } on ImApiError catch (error) {
      if (mounted) _status = error.message;
    } on FormatException {
      if (mounted) _status = '无法读取用户资料。';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _save() async {
    if (_busy || !_form.currentState!.validate()) return;
    final profile = _profile!;
    final name = _name.text.trim();
    final bio = _bio.text.trim();
    final photo = _photo;
    final before = profile['display_name'] as String? ?? '';
    final patch = <String, Object?>{
      if (name != (before.isEmpty ? profile['username'] : before))
        'display_name': name,
      if (bio != profile['bio']) 'bio': bio,
      if (_photoChanged) 'avatar_png': photo == null ? '' : base64Encode(photo),
    };
    if (patch.isEmpty) {
      _cancelEdit();
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _busy = true;
      _status = null;
    });
    try {
      final result = await widget.api.updateProfile(widget.session, patch);
      if (!mounted) return;
      _show(result);
      _editing = false;
      _status = '资料已保存。';
    } on ImApiError catch (error) {
      if (mounted) _status = error.message;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _cancelEdit() {
    if (_busy || !_editing) return;
    setState(() {
      _show(_profile!);
      _editing = false;
      _status = null;
    });
  }

  Future<void> _pickPhoto() async {
    setState(() => _busy = true);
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
      if (mounted) _status = '无法读取图片，请选择 10 MB 以内的图片。';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final profile = _profile;
    final username = profile?['username'] as String? ?? '';
    final initial =
        _name.text.trim().characters.firstOrNull ??
        username.characters.firstOrNull ??
        '·';
    return PopScope(
      canPop: !_editing,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _cancelEdit();
      },
      child: Scaffold(
        appBar: AppBar(
          leading: _editing ? BackButton(onPressed: _cancelEdit) : null,
          title: Text(
            _editing
                ? '编辑资料'
                : _own
                ? '我的个人资料'
                : '用户资料',
          ),
          actions: [
            if (_own && !_editing && profile != null)
              TextButton(
                onPressed: _busy
                    ? null
                    : () => setState(() {
                        _editing = true;
                        _status = null;
                      }),
                child: const Text('编辑资料'),
              ),
          ],
        ),
        body: SafeArea(
          child: ListView(
            padding: const EdgeInsets.all(20),
            children: [
              if (profile != null) ...[
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: CircleAvatar(
                    radius: 28,
                    foregroundImage: _photo == null
                        ? null
                        : MemoryImage(_photo!),
                    onForegroundImageError: _photo == null ? null : (_, _) {},
                    child: Text(initial.toUpperCase()),
                  ),
                  title: Text(
                    _name.text,
                    style: Theme.of(context).textTheme.titleLarge,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                  subtitle: Text('@$username'),
                ),
                const SizedBox(height: 16),
                if (!_editing)
                  SelectableText(_bio.text.isEmpty ? '暂无个人简介' : _bio.text)
                else
                  Form(
                    key: _form,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Wrap(
                          spacing: 8,
                          children: [
                            OutlinedButton(
                              onPressed: _busy ? null : _pickPhoto,
                              child: const Text('更换头像'),
                            ),
                            if (_photo != null)
                              TextButton(
                                onPressed: _busy
                                    ? null
                                    : () => setState(() {
                                        _photo = null;
                                        _photoChanged = true;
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
                          decoration: const InputDecoration(labelText: '显示名称'),
                          validator: (value) =>
                              value!.trim().isEmpty ? '请输入显示名称' : null,
                        ),
                        TextFormField(
                          controller: _bio,
                          enabled: !_busy,
                          minLines: 3,
                          maxLines: 5,
                          maxLength: 160,
                          decoration: const InputDecoration(labelText: '个人简介'),
                        ),
                        FilledButton(
                          onPressed: _busy ? null : _save,
                          child: const Text('保存资料'),
                        ),
                      ],
                    ),
                  ),
                if (!_editing && widget.onMessage != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 14),
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: FilledButton(
                        onPressed: widget.onMessage,
                        child: const Text('发消息'),
                      ),
                    ),
                  ),
                if (widget.onCall case final action? when !_editing)
                  Wrap(
                    spacing: 8,
                    children: [
                      OutlinedButton(
                        onPressed: () => action(false),
                        child: const Text('语音通话'),
                      ),
                      OutlinedButton(
                        onPressed: () => action(true),
                        child: const Text('视频通话'),
                      ),
                    ],
                  ),
              ],
              if (_busy) const LinearProgressIndicator(),
              if (_status case final status?)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Semantics(liveRegion: true, child: Text(status)),
                ),
              if (profile == null && !_busy)
                OutlinedButton(onPressed: _load, child: const Text('重试')),
            ],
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
