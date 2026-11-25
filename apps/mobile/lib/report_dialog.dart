part of 'main.dart';

Future<void> _openReport(
  BuildContext context,
  ImApi api,
  Session session,
  String type,
  String id, {
  String? preview,
}) async {
  final receipt = await showDialog<JsonObject>(
    context: context,
    barrierDismissible: false,
    builder: (_) => _ReportDialog(
      api: api,
      session: session,
      type: type,
      id: id,
      preview: preview,
    ),
  );
  if (!context.mounted || receipt == null) return;
  await _showReportReceipt(
    context,
    api,
    session,
    stringField(receipt, 'report_id'),
    initial: receipt,
  );
}

Future<void> _lookupReport(
  BuildContext context,
  ImApi api,
  Session session,
) async {
  var id = '';
  final entered = await showDialog<String>(
    context: context,
    builder: (dialog) => AlertDialog(
      title: const Text('查询举报'),
      content: TextField(
        autofocus: true,
        maxLength: 128,
        decoration: const InputDecoration(labelText: '举报编号'),
        onChanged: (value) => id = value.trim(),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(dialog),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: () {
            if (id.isNotEmpty) Navigator.pop(dialog, id);
          },
          child: const Text('查询'),
        ),
      ],
    ),
  );
  if (!context.mounted || entered == null) return;
  await _showReportReceipt(context, api, session, entered);
}

Future<void> _showReportReceipt(
  BuildContext context,
  ImApi api,
  Session session,
  String id, {
  JsonObject? initial,
}) => showDialog<void>(
  context: context,
  builder: (dialog) =>
      _ReportReceipt(api: api, session: session, id: id, initial: initial),
);

class _ReportDialog extends StatefulWidget {
  const _ReportDialog({
    required this.api,
    required this.session,
    required this.type,
    required this.id,
    this.preview,
  });
  final ImApi api;
  final Session session;
  final String type;
  final String id;
  final String? preview;

  @override
  State<_ReportDialog> createState() => _ReportDialogState();
}

class _ReportDialogState extends State<_ReportDialog> {
  final _reason = TextEditingController();
  late final _evidence = TextEditingController(
    text: String.fromCharCodes((widget.preview ?? '').runes.take(4000)),
  );
  bool _consent = false;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _reason.dispose();
    _evidence.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final reason = _reason.text.trim();
    final evidence = _consent ? _evidence.text.trim() : null;
    if (_busy || reason.isEmpty || evidence?.isEmpty == true) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final result = await widget.api.report(
        widget.session,
        widget.type,
        widget.id,
        reason,
        consentedEvidence: evidence,
      );
      stringField(result, 'report_id');
      if (mounted) Navigator.pop(context, result);
    } on ImApiError catch (error) {
      if (mounted)
        setState(() {
          _error = error.message;
          _busy = false;
        });
    }
  }

  @override
  Widget build(BuildContext context) {
    final title = switch (widget.type) {
      'GROUP' => '举报群聊',
      'MESSAGE' => '举报消息',
      _ => '举报用户',
    };
    final canSubmit =
        !_busy &&
        _reason.text.trim().isNotEmpty &&
        (!_consent || _evidence.text.trim().isNotEmpty);
    return PopScope(
      canPop: !_busy,
      child: AlertDialog(
        scrollable: true,
        title: Text(title),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: _reason,
              enabled: !_busy,
              maxLength: 500,
              maxLines: 3,
              decoration: const InputDecoration(labelText: '举报原因'),
              onChanged: (_) => setState(() {}),
            ),
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              controlAffinity: ListTileControlAffinity.leading,
              title: const Text('同意向授权审核人员提交证据'),
              value: _consent,
              onChanged: _busy
                  ? null
                  : (value) => setState(() => _consent = value == true),
            ),
            if (_consent)
              TextField(
                controller: _evidence,
                enabled: !_busy,
                maxLength: 4000,
                maxLines: 4,
                decoration: const InputDecoration(labelText: '证据预览，可编辑'),
                onChanged: (_) => setState(() {}),
              ),
            if (_error case final String error) _Status(error, error: true),
          ],
        ),
        actions: [
          TextButton(
            onPressed: _busy ? null : () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: canSubmit ? _submit : null,
            child: Text(_busy ? '提交中…' : '提交举报'),
          ),
        ],
      ),
    );
  }
}

class _ReportReceipt extends StatefulWidget {
  const _ReportReceipt({
    required this.api,
    required this.session,
    required this.id,
    this.initial,
  });
  final ImApi api;
  final Session session;
  final String id;
  final JsonObject? initial;

  @override
  State<_ReportReceipt> createState() => _ReportReceiptState();
}

class _ReportReceiptState extends State<_ReportReceipt> {
  late Future<JsonObject> _result = widget.initial == null
      ? widget.api.reportStatus(widget.session, widget.id)
      : Future.value(widget.initial!);

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('举报进度'),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text('举报编号'),
        SelectableText(widget.id),
        const SizedBox(height: 12),
        FutureBuilder<JsonObject>(
          future: _result,
          builder: (_, snapshot) {
            if (snapshot.connectionState != ConnectionState.done)
              return const LinearProgressIndicator();
            if (snapshot.hasError)
              return _Status(
                snapshot.error is ImApiError
                    ? (snapshot.error! as ImApiError).message
                    : '无法查询举报。',
                error: true,
              );
            return Text(switch (snapshot.data?['status']) {
              'PENDING' => '待处理',
              'IN_REVIEW' => '处理中',
              'RESOLVED' => '已处理',
              'REJECTED' => '已驳回',
              _ => '状态未知',
            });
          },
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => setState(() {
          _result = widget.api.reportStatus(widget.session, widget.id);
        }),
        child: const Text('刷新状态'),
      ),
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('关闭'),
      ),
    ],
  );
}
