part of 'main.dart';

Future<void> _openRecovery(
  BuildContext context,
  ImApi api, {
  Session? session,
  String? prefilledPhone,
}) async {
  final done = await showDialog<bool>(
    context: context,
    barrierDismissible: false,
    builder: (_) => _RecoveryDialog(
      api: api,
      session: session,
      prefilledPhone: prefilledPhone,
    ),
  );
  if (!context.mounted || done != true) return;
  ScaffoldMessenger.of(context).showSnackBar(
    SnackBar(content: Text(session == null ? '密码已重置，请使用新密码登录。' : '恢复邮箱已绑定。')),
  );
}

Future<void> _openRecoveryCode(
  BuildContext context,
  ImApi api,
  Session session,
) => showDialog<void>(
  context: context,
  barrierDismissible: false,
  builder: (_) => _RecoveryCodeDialog(api: api, session: session),
);

class _RecoveryDialog extends StatefulWidget {
  const _RecoveryDialog({required this.api, this.session, this.prefilledPhone});
  final ImApi api;
  final Session? session;
  final String? prefilledPhone;

  @override
  State<_RecoveryDialog> createState() => _RecoveryDialogState();
}

class _RecoveryDialogState extends State<_RecoveryDialog> {
  late final _account = TextEditingController(text: widget.prefilledPhone);
  final _code = TextEditingController();
  final _password = TextEditingController();
  final _confirmation = TextEditingController();
  String? _verification;
  String? _error;
  bool _busy = false;
  bool get _bind => widget.session != null;

  Future<void> _submit() async {
    if (_busy) return;
    final target = _account.text.trim();
    final id = _verification;
    if (id == null &&
        !(_bind
            ? RegExp(r'^[^@\s]+@[^@\s]+$').hasMatch(target)
            : RegExp(r'^\+[1-9][0-9]{1,14}$').hasMatch(target))) {
      setState(() => _error = _bind ? '请输入有效的邮箱地址。' : '请输入含国际区号的手机号。');
      return;
    }
    if (id != null) {
      if (!RegExp(r'^\d{6}$').hasMatch(_code.text.trim())) {
        setState(() => _error = '请输入 6 位验证码。');
        return;
      }
      if (!_bind &&
          (_password.text.runes.length < 6 ||
              _password.text != _confirmation.text)) {
        setState(() => _error = '新密码至少包含 6 个字符，两次输入须一致。');
        return;
      }
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (id == null) {
        final result = _bind
            ? await widget.api.requestRecoveryEmail(widget.session!, target)
            : await widget.api.requestPasswordReset(target);
        if (mounted) setState(() => _verification = result);
      } else {
        if (_bind) {
          await widget.api.bindRecoveryEmail(
            widget.session!,
            id,
            _code.text.trim(),
          );
        } else {
          await widget.api.confirmPasswordReset(
            id,
            _code.text.trim(),
            _password.text,
          );
        }
        if (mounted) Navigator.pop(context, true);
      }
    } on ImApiError catch (error) {
      if (mounted) setState(() => _error = error.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  void dispose() {
    _account.dispose();
    _code.dispose();
    _password.dispose();
    _confirmation.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    scrollable: true,
    title: Text(_bind ? '绑定恢复邮箱' : '重置密码'),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        TextField(
          controller: _account,
          enabled: _verification == null && !_busy,
          keyboardType: _bind
              ? TextInputType.emailAddress
              : TextInputType.phone,
          decoration: InputDecoration(labelText: _bind ? '恢复邮箱' : '手机号（含国际区号）'),
        ),
        if (_verification != null) ...[
          const _Status('请使用联调服务配置的邮件验证码。'),
          TextField(
            controller: _code,
            keyboardType: TextInputType.number,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            maxLength: 6,
            decoration: const InputDecoration(labelText: '邮件验证码'),
          ),
          if (!_bind) ...[
            TextField(
              controller: _password,
              obscureText: true,
              decoration: const InputDecoration(labelText: '新密码'),
            ),
            TextField(
              controller: _confirmation,
              obscureText: true,
              decoration: const InputDecoration(labelText: '确认新密码'),
            ),
          ],
        ],
        if (_error case final String error) _Status(error, error: true),
      ],
    ),
    actions: [
      TextButton(
        onPressed: _busy ? null : () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      if (_verification != null)
        TextButton(
          onPressed: _busy
              ? null
              : () => setState(() {
                  _verification = null;
                  _code.clear();
                  _error = null;
                }),
          child: const Text('返回'),
        ),
      FilledButton(
        onPressed: _busy ? null : _submit,
        child: Text(_verification == null ? '申请验证码' : '确认'),
      ),
    ],
  );
}

class _RecoveryCodeDialog extends StatefulWidget {
  const _RecoveryCodeDialog({required this.api, required this.session});
  final ImApi api;
  final Session session;

  @override
  State<_RecoveryCodeDialog> createState() => _RecoveryCodeDialogState();
}

class _RecoveryCodeDialogState extends State<_RecoveryCodeDialog> {
  String? _code;
  String? _error;
  bool _busy = false;

  Future<void> _issue() async {
    if (_busy || _code != null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final issued = await widget.api.issueRecoveryCode(widget.session);
      if (mounted) setState(() => _code = issued);
    } on ImApiError catch (error) {
      if (mounted) setState(() => _error = error.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: !_busy,
    child: AlertDialog(
      title: const Text('恢复码'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            _code == null
                ? '生成新恢复码后，旧恢复码会失效。此操作需要已绑定的恢复邮箱。'
                : '恢复码仅显示这一次，请离线保存。',
          ),
          if (_code case final String code) SelectableText(code),
          if (_error case final String error) _Status(error, error: true),
        ],
      ),
      actions: [
        TextButton(
          onPressed: _busy ? null : () => Navigator.pop(context),
          child: const Text('关闭'),
        ),
        if (_code == null)
          FilledButton(
            onPressed: _busy ? null : _issue,
            child: const Text('生成恢复码'),
          ),
      ],
    ),
  );
}
