# Black Hole IM 加密组件验证计划

## 选型工作

单聊验证 Signal 协议族实现，群聊验证 MLS。候选组件须通过 Flutter Android/iOS 真机及 Electron Windows 安装包测试。首轮原型优先跑离线单聊、在线设备撤销和群成员移除，再测试丢失群更新后的补拉。评审记录包括组件与锁定版本、发布与许可、平台绑定、持久化方式、跨端互操作、升级迁移、安全审计与维护责任。

单聊将 libsignal 纳入原型。它的上游说明 Signal 之外的使用不受支持。群聊将 OpenMLS 纳入原型，其上游对 Android/iOS 目标仅构建而未执行测试。两者须经过项目许可审查和首发端实测后才决定是否采用。[libsignal 项目说明](https://github.com/signalapp/libsignal) · [OpenMLS 平台说明](https://github.com/openmls/openmls#supported-platforms)

## Windows 候选组件探针

[单聊候选探针](../../tests/integration/signal-probe.mjs) 使用合成账号和内存密钥，在 Windows x64 的 Node.js 和 Electron Node 模式验证 libsignal 0.108.7 的离线预密钥握手、双向收发、篡改和重放拒绝。依赖安装在项目之外。下列命令从仓库根目录运行。

```powershell
$signalProbe = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('blackhole-signal-' + [guid]::NewGuid()))
npm install --prefix $signalProbe.FullName --no-save --no-package-lock @signalapp/libsignal-client@0.108.7
node tests/integration/signal-probe.mjs (Join-Path $signalProbe.FullName 'node_modules/@signalapp/libsignal-client')
```

Flutter 原生绑定、Electron 安装包、设备证明、密钥持久化和 MLS 群聊仍需按下列矩阵验收。组件采用前须确认项目许可与候选组件许可的兼容性。

## 原型交付与选型门槛

1. 分别交付 Flutter Android/iOS 真机构建和 Electron Windows 安装包。记录候选库版本、原生绑定、工具链及本地密钥存储方式。协议适配层使用固定接口，支持替换候选库。
2. 对 Android↔iOS、Android↔Windows、iOS↔Windows 双向跑 E2EE-01 至 E2EE-06，并对各端验证附件、存储和身份恢复。执行旧设备失效、旧群更新重放、错误认证上下文及丢失多个群更新的负例。
3. 在每个目标端保存构建结果、互操作记录、失败向量及恢复结果。选型评审须给出许可结论、依赖升级演练结果、维护负责人及通过或淘汰结论。
4. 完成候选选型后生成真实密文向量，冻结设备证明签名上下文和挑战规则、公钥包领取及失效规则、群更新编码以及入群材料的访问绑定。结论齐全后才冻结正式 `protocol_version`。

## 跨端验证矩阵

| 编号 | 测试 | 通过条件 |
| --- | --- | --- |
| E2EE-01 | 单聊双方分别离线建会话，发送端从公开目录领取密钥包 | 授权收件设备能解密，重复领取可重放而不再次消费一次性材料 |
| E2EE-02 | Flutter Android/iOS 与 Electron Windows 双向发送，覆盖乱序、重复及回滚后的重试 | 同一密文仅处理一次，损坏或跨上下文的密文无法解密 |
| E2EE-03 | 新增设备，核验指纹，在已授权设备批准 | 待验证设备不能取内容。批准后获得未来消息。旧密钥缺失时按产品方案展示占位 |
| E2EE-04 | 撤销仍在线的设备，随后群和单聊继续发送 | 设备失去凭证和下载签发权限，新信封及群更新排除该设备 |
| E2EE-05 | 并发接受邀请、移除成员及提交同一群旧代次 | 仅与目标版本匹配的提交生效，旧更新及重放被拒绝，旧成员无法解密未来消息 |
| E2EE-06 | 群成员错过多个更新后重连，并在退群后重试获取更新 | 授权设备按代次恢复，退出成员无法读取未来更新或其他设备的入群材料 |
| E2EE-07 | 加密附件上传并经另一客户端解密，检查服务端存储及通知 | 真实文件名、描述、正文、私钥和附件密钥只由授权终端处理 |
| E2EE-08 | 模拟丢失设备、被篡改的本地缓存和协议版本不一致 | 错误状态可区分，没有静默降级。密钥和恢复信息按首发端能力处理 |
| E2EE-09 | 通过恢复邮箱和离线恢复码重建设备身份，再尝试用原设备登录或接收新消息 | 原设备失效，新身份触发重新验证。原群按新成员设备集合完成密钥更新。缺少旧密钥的历史显示无法解密 |

## 跨端测试向量

线协议联调可使用 [传输层测试向量](../../contracts/fixtures/send-message.json) 的固定字节。真实加密向量应由锁定的候选库生成，并在各首发端交叉执行。每个向量应包含协议及组件版本、测试设备 ID、初始化输入引用、事件顺序、生成的公开材料与预期结果。仅使用可公开的测试密钥及合成消息。覆盖两种客户端轮流发送、篡改、重放、代次变化、历史与密钥缺失的失败向量。

## 契约冻结条件

群密钥材料的回放和分页、入群材料设备绑定、设备审批证明、密钥包消耗与过期、终端安全存储、撤销后重建，以及真实密文向量均通过后，冻结正式 `protocol_version` 与有效载荷格式。冻结变更应同步更新 OpenAPI、Protobuf 关联说明及验收记录。V0.2 外层契约中的协议载荷为不透明字节。
