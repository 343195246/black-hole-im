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
    final code = _code.text.trim();
    final password = _password.text;
    if (id == null &&
        !(_bind
            ? RegExp(r'^[^@\s]+@[^@\s]+$').hasMatch(target)
            : RegExp(r'^\+[1-9][0-9]{1,14}$').hasMatch(target))) {
      setState(() => _error = _bind ? '请输入有效的邮箱地址。' : '请输入含国际区号的手机号。');
      return;
    }
    if (id != null) {
      if (!RegExp(r'^\d{6}$').hasMatch(code)) {
        setState(() => _error = '请输入 6 位验证码。');
        return;
      }
      if (!_bind &&
          (password.runes.length < 6 || password != _confirmation.text)) {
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
          await widget.api.bindRecoveryEmail(widget.session!, id, code);
        } else {
          await widget.api.confirmPasswordReset(id, code, password);
        }
        if (mounted) Navigator.pop(context, true);
      }
    } on ImApiError catch (error) {
      if (mounted) setState(() => _error = error.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _changeTarget() {
    setState(() {
      _verification = null;
      _code.clear();
      _password.clear();
      _confirmation.clear();
      _error = null;
    });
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
  Widget build(BuildContext context) {
    final verifying = _verification != null;
    return PopScope(
      canPop: !_busy,
      child: AlertDialog(
        scrollable: true,
        title: Text(_bind ? '绑定恢复邮箱' : '重置密码'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              _bind ? '此邮箱用于验证账号恢复请求。' : '验证码将发送到该账号已绑定的恢复邮箱。',
              style: TextStyle(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _account,
              enabled: !verifying && !_busy,
              keyboardType: _bind
                  ? TextInputType.emailAddress
                  : TextInputType.phone,
              decoration: InputDecoration(
                labelText: _bind ? '恢复邮箱' : '手机号（含国际区号）',
              ),
            ),
            if (verifying) ...[
              const SizedBox(height: 12),
              TextField(
                controller: _code,
                enabled: !_busy,
                keyboardType: TextInputType.number,
                autofillHints: const [AutofillHints.oneTimeCode],
                inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                maxLength: 6,
                decoration: InputDecoration(
                  labelText: '邮件验证码',
                  helperText: widget.api.allowFixture
                      ? '联调环境请使用配置的邮件验证码。'
                      : null,
                  helperMaxLines: 3,
                ),
              ),
              if (!_bind) ...[
                const SizedBox(height: 8),
                TextField(
                  controller: _password,
                  enabled: !_busy,
                  obscureText: true,
                  autofillHints: const [AutofillHints.newPassword],
                  decoration: const InputDecoration(labelText: '新密码'),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: _confirmation,
                  enabled: !_busy,
                  obscureText: true,
                  decoration: const InputDecoration(labelText: '确认新密码'),
                ),
              ],
            ],
            if (_error case final String error) _Status(error, error: true),
            if (_busy)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: LinearProgressIndicator(
                  semanticsLabel: verifying ? '正在验证' : '正在申请验证码',
                ),
              ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: _busy ? null : () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          if (verifying)
            TextButton(
              onPressed: _busy ? null : _changeTarget,
              child: Text(_bind ? '更改邮箱' : '更改手机号'),
            ),
          FilledButton(
            onPressed: _busy ? null : _submit,
            child: Text(verifying ? '确认' : '申请验证码'),
          ),
        ],
      ),
    );
  }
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
      scrollable: true,
      title: const Text('恢复码'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            _code == null
                ? '生成新恢复码后，旧恢复码会失效。此操作需要已绑定的恢复邮箱。'
                : '恢复码仅显示这一次，请离线保存。',
          ),
          if (_code case final String code) ...[
            const SizedBox(height: 12),
            SelectableText(
              code,
              style: Theme.of(context).textTheme.titleMedium,
            ),
          ],
          if (_error case final String error) _Status(error, error: true),
          if (_busy)
            const Padding(
              padding: EdgeInsets.only(top: 12),
              child: LinearProgressIndicator(semanticsLabel: '正在生成恢复码'),
            ),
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
