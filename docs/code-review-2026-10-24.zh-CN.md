# Shellink 项目审查记录（2026-10-24）

本文记录审查结果、建议和后续落地情况。审查范围覆盖 `server`、`client`、`protocol`、`cli`、`web` 和 `plugin-dsh`，重点检查认证边界、会话生命周期、文件传输、RPC/WS 并发、数据持久化和构建质量。

## 优先处理项

### 1. 对外监听时默认 Token 是公开且固定的（高风险）

- 证据：[`server/src/config.ts:66`](../server/src/config.ts:66) 将 `SHELLINK_TOKEN` 默认设置为 `change-me`；[`server/src/config.ts:67`](../server/src/config.ts:67) 允许通过 `SHELLINK_HOST=0.0.0.0` 对外监听。
- 影响：只要用户把服务绑定到非回环地址而忘记设置 Token，任何能访问端口的人都可以使用文档中已公开的默认 Token 调用配置、会话、命令执行和文件传输 API。README 虽然有安全提醒，但启动时不会阻止这种配置。
- 建议：当监听地址不是回环地址时，若 Token 未显式设置或仍为默认值，直接拒绝启动；或者首次启动生成随机 Token 并只写入受限权限文件。状态输出和文档应明确区分“开发默认值”和“可用于生产的凭据”。

### 2. 本机浏览器可以绕过 Token 控制 daemon（高风险）

- 证据：[`server/src/app.ts:24`](../server/src/app.ts:24) 开启 `cors({ origin: true })`；[`server/src/api/auth.ts:36-42`](../server/src/api/auth.ts:36) 只要 TCP 对端和 `Host` 都是回环地址就免 Token；[`server/src/ws/gateway.ts:21-24`](../server/src/ws/gateway.ts:21) 对 WebSocket 也采用同样的免 Token 规则，且没有校验 `Origin`。
- 影响：用户在本机浏览恶意网页时，该网页可以向 `http://127.0.0.1:7070` 发起跨源请求，读取会话和历史，甚至创建会话、执行命令、上传或下载文件。WebSocket 也可从网页直接建立并发送终端输入。当前的 Host 校验防住了代理伪造，但没有防住浏览器的本机跨源访问。
- 建议：把“本机 CLI 免 Token”和“浏览器访问”分开：浏览器 API 使用 Token 或短期会话 Cookie，并校验 `Origin`/CSRF；CORS 改为显式允许列表，默认不反射任意 Origin；WebSocket 同样拒绝未知 Origin。应补充 loopback + `Origin: https://evil.example` 的集成测试。

### 3. WebSocket 把长期 Token 放进 URL（中高风险）

- 证据：[`web/src/api.ts:162-166`](../web/src/api.ts:162) 把 Token 拼到 `?token=`；[`server/src/ws/gateway.ts:14,23`](../server/src/ws/gateway.ts:14) 从查询参数读取。
- 影响：查询字符串可能进入反向代理访问日志、浏览器历史、监控、错误报告或 Referer，导致 Token 的暴露范围扩大。
- 建议：优先使用受 HttpOnly/SameSite 保护的会话 Cookie；若必须由 WebSocket 携带凭据，使用短期一次性票据或 WebSocket 子协议，并让服务端限制有效期和使用次数。日志中也应主动剥离认证参数。

### 4. 分离下载作业可以写入 daemon 用户可访问的任意本地路径（高风险设计）

- 证据：[`server/src/api/sessions.ts:70-74`](../server/src/api/sessions.ts:70) 直接接受 `output`；[`server/src/core/SessionManager.ts:624-636`](../server/src/core/SessionManager.ts:624) 使用 `fs.writeFileSync(outputLocalPath, ...)`，没有目录限制、覆盖确认、符号链接保护或原子替换。
- 影响：拥有 API Token 的远程调用方，或能利用本机浏览器绕过认证的网页，可以让 daemon 覆盖其运行用户有权限写入的任意文件。若 daemon 以高权限运行，风险会进一步扩大；符号链接还可能把写入导向意外目标。
- 建议：把 daemon 下载目录限制在专用目录；拒绝绝对路径和目录外路径；使用 `open` 的 `O_NOFOLLOW|O_EXCL` 或临时文件加原子 rename；明确是否允许覆盖并在 API 层返回冲突错误。同步下载接口和 CLI 也应采用同一策略。

### 5. 会话关闭时，非 RUNNING 作业被直接删除（高优先级正确性）

- 证据：[`server/src/core/ExecJobRegistry.ts:157-167`](../server/src/core/ExecJobRegistry.ts:157) 只把 `RUNNING` 标为 `DISCONNECTED`，随后删除该会话的所有记录；`TIMED_OUT` 作业不会触发结算事件。会话关闭事件由 [`server/src/core/SessionManager.ts:145-148`](../server/src/core/SessionManager.ts:145) 调用 `clearSession`。
- 影响：命令超时后仍在远端运行时，作业状态是 `TIMED_OUT`。会话一旦断开，客户端轮询会从“有作业”变成 404，长轮询等待者也可能一直等到超时；后台上传、下载、编辑的 `AbortController` 也不会在关闭时立即 abort。
- 建议：关闭会话时将所有非终态作业（包括 `TIMED_OUT`）结算为 `DISCONNECTED`，先通知等待者，再按短保留期清理记录。同步清理对应的 abort controller，并为“断开后轮询”增加回归测试。

### 6. `promptRegex` 可以保存无效正则，错误延迟到建会话时才暴露（中高优先级）

- 证据：[`protocol/src/schemas.ts:19,38`](../protocol/src/schemas.ts:19) 只验证字符串；[`server/src/services/ProfileService.ts:69-118`](../server/src/services/ProfileService.ts:69) 创建/更新 Profile 时没有编译校验；[`server/src/core/BaseSession.ts:43-46`](../server/src/core/BaseSession.ts:43) 建立会话时直接 `new RegExp(base.promptRegex)`。
- 影响：Profile 写入看似成功，之后创建会话才收到内部错误（500 或 RPC 内部错误），用户无法从 Profile 页面定位问题。无效正则还可能让自动状态检测完全不可用。
- 建议：Profile create/update 时编译正则并把 `SyntaxError` 映射为 400；保存前可做长度限制和 ReDoS 风险检查；建会话时保留防御性错误处理，避免异常直接穿透。

### 7. Transfer/Edit 的超时参数在 RPC schema 中没有上下界（中高优先级）

- 证据：[`protocol/src/schemas.ts:76-94`](../protocol/src/schemas.ts:76) 的 `timeoutMs` 只有 `int()`；同步方法也在 [`protocol/src/methods.ts:44-46`](../protocol/src/methods.ts:44) 重复定义了无上下界的字段。HTTP 层只对部分接口使用了 [`server/src/api/sessions.ts:13-17`](../server/src/api/sessions.ts:13) 的 `timeout()`。
- 影响：Unix socket/RPC 客户端可以传入负数、0 或极大的超时。负数会让等待立即超时，极大值会让作业、锁和内存状态长期占用；HTTP、CLI 与 RPC 对同一参数的行为也不一致。
- 建议：定义一个共享的超时 schema（例如 1 秒至 10 分钟，按操作类型设上限），同步/分离接口和 HTTP/RPC 全部复用；在服务层再次做最终兜底校验。

### 8. `RemoteEdit` 的解码器能力比文件传输窄，且 sed 路径没有验证解码器（中优先级正确性）

- 证据：[`server/src/core/RemoteEdit.ts:294-321`](../server/src/core/RemoteEdit.ts:294) 只探测 `openssl`/`base64`；而 [`server/src/core/FileTransfer.ts:38-68`](../server/src/core/FileTransfer.ts:38) 还支持 `python3`/`xxd`。sed 实现 [`server/src/core/RemoteEdit.ts:497-501`](../server/src/core/RemoteEdit.ts:497) 直接执行 `base64 -d || openssl ...`，不检查两个命令都不存在的情况。
- 影响：远端只有 Python 3 或 xxd 时，文件传输可以工作，但远程编辑失败；远端只有 sed 而没有 base64/openssl 时，`OLD` 可能为空，最终表现为错误计数或错误编辑结果，诊断信息不明确。
- 建议：抽出共享的远端 codec 探测/编码实现，让 RemoteEdit 与 FileTransfer 使用相同能力集合；sed 路径在执行前明确探测并报告缺失依赖；为“python3-only”和“sed-only without decoder”环境增加测试。

## 运行稳定性和性能

### 9. 配置中的多个数值环境变量没有统一校验（中优先级）

- 证据：[`server/src/config.ts:66,81-87`](../server/src/config.ts:66) 直接使用 `Number(...)` 读取端口、socket 队列、静默阈值和各类超时；只有 frame/transfer 上限在 [`server/src/config.ts:58-59`](../server/src/config.ts:58) 做了校验。
- 影响：`NaN`、负数、小数或超大值可以进入 `listen`、`setTimeout`、队列判断和状态机，产生启动失败、立即超时、永不触发或异常高资源占用。错误通常只在运行到对应功能时才出现。
- 建议：增加带名称的 `parseIntegerEnv`/`parseDurationEnv`，在启动阶段校验有限范围，并在错误信息中说明变量名、合法范围和当前值。

### 10. 历史输出可能在停机时丢失，异步批量写入失败会变成未处理异常（中优先级）

- 证据：[`server/src/core/SessionManager.ts:153-165`](../server/src/core/SessionManager.ts:153) 用 `setImmediate` 批量写入，并在写入前清空 `pendingHistory`；[`server/src/runtime.ts:31-48`](../server/src/runtime.ts:31) 停机时关闭会话后直接 `closeDatabase()`，没有公开的 flush/await 步骤。
- 影响：停机窗口内尚未执行的批次可能丢失；SQLite 写入失败时，数据已经从内存队列移除，异常从 `setImmediate` 冒出，既可能产生未处理异常，也无法重试。
- 建议：把 flush 设计成可等待的事务操作，失败时保留队列并记录错误；Runtime 停机顺序中显式 `await sessionManager.flushHistory()` 后再关闭数据库；增加“连续输出后立即 stop，重启后检查最后 seq”的测试。

### 11. `rawHistory()` 先加载整段历史再截取，历史表也没有自动保留策略（中优先级性能）

- 证据：[`server/src/core/SessionManager.ts:333-364`](../server/src/core/SessionManager.ts:333) 使用 `.all()` 取出某会话全部输出，再在 JavaScript 中反向累计 512 KiB；数据库只有 [`server/src/db/index.ts:84`](../server/src/db/index.ts:84) 的 `(session_id, seq)` 索引。
- 影响：长时间会话会把完整历史读入内存，CPU 和 GC 成本随历史总量增长；SQLite 文件也会持续增长，最终影响启动、备份和查询时间。
- 建议：使用 `ORDER BY seq DESC` 逐批查询并在达到字节上限后停止，再反转结果；增加按会话/总库大小的保留策略、定期清理任务和历史容量指标。

### 12. WebSocket 没有慢客户端保护，终端连接也没有自动重连（中优先级）

- 证据：[`server/src/ws/gateway.ts:46-48`](../server/src/ws/gateway.ts:46) 的 `send` 只检查 `OPEN`；事件和终端输出处理都没有检查 `bufferedAmount` 或发送队列上限。[`web/src/components/SessionTerminal.vue:249-255`](../web/src/components/SessionTerminal.vue:249) 关闭后只更新 `connected`，不会重连或重新 replay。
- 影响：慢速或失联但尚未触发 close 的浏览器会积累未发送数据，daemon 内存持续增长；短暂网络抖动后，终端页面会停在旧状态，用户必须刷新页面才能恢复。
- 建议：为每个 WS 连接设置 `bufferedAmount` 上限，超限丢弃可重放数据或主动关闭；增加 ping/pong 和 idle timeout；终端连接实现指数退避重连，并用 seq/replay 避免重复或丢失输出。

### 13. SocketClient 重连会复用旧 FrameDecoder，订阅存在事件竞态（中优先级）

- 证据：[`client/src/SocketClient.ts:19`](../client/src/SocketClient.ts:19) 的 decoder 是实例级单例，`connect()` 在新 socket 上继续使用；[`client/src/SocketClient.ts:69-78`](../client/src/SocketClient.ts:69) 等待订阅响应后才注册事件监听器。
- 影响：旧连接如果在半帧状态断开，残留字节会和新连接的 hello/response 拼接，导致新连接被当作协议错误；订阅响应到达与监听器注册之间发生的事件会丢失。
- 建议：每个 socket 创建独立的 `FrameDecoder`，连接关闭时清理 decoder；订阅时先安装按 subscriptionId 过滤的缓冲监听，再发起请求，收到初始响应后一次性排空缓冲。

### 14. Webhook 投递没有队列、并发上限或重试（低至中优先级）

- 证据：[`server/src/api/webhooks.ts:8-16`](../server/src/api/webhooks.ts:8) 对每个事件直接启动 `fetch`，没有持久化投递状态、并发限制、重试退避或失败计数。
- 影响：会话状态高频变化或 webhook 接收端变慢时，未完成请求数量会快速增长，增加 daemon 的连接、定时器和内存压力；瞬时网络故障会直接丢事件。
- 建议：增加有界异步队列、每个目标的并发上限、指数退避和最大重试次数；需要可靠审计时，将投递状态持久化，而不是只打印 warning。

## 构建和测试质量

### 15. `plugin-dsh` 类型检查当前失败，但生产 runtime build 不会发现（高优先级工程问题）

- 证据：执行 `npm run typecheck --workspace=plugin-dsh` 失败，错误集中在 [`plugin-dsh/src/index.ts:117-124`](../plugin-dsh/src/index.ts:117) 和 [`plugin-dsh/src/tools.ts:112-330`](../plugin-dsh/src/tools.ts:112)：`PublicProfile`、`SessionRow` 等接口不能赋值给工具输出要求的 `Record<string, JsonValue>`，另有 `name` 可选性不符合 create API。
- 影响：`npm run build:runtime` 仍然通过，是因为 plugin 的 build 使用 `tsdown`，没有把 `tsc --noEmit` 当成构建门槛；发布产物可能在类型不一致的情况下进入仓库或下游项目。
- 建议：统一工具输出类型（显式转换为 JSON object，或调整 dsh 工具 schema 类型），修正 `createProfile` 的 name 类型；把各 workspace 的 typecheck 纳入 CI 和发布前检查。

### 16. 服务端全量测试当前不是绿的，RemoteEdit 测试夹具无法可靠覆盖 Python 分支

- 证据：在允许 Unix socket/Docker 的环境执行 `npm run test:server`，结果为 `47` 个测试文件中 `3` 个失败、`289` 个测试中 `9` 个失败，并有 `2` 个未处理 rejection。失败集中在 `remoteEditBranches.test.ts`、`remoteEditPythonCoverage.test.ts` 和 `coreExtra.test.ts`。
- 线索：[`server/test/unit/remoteEditBranches.test.ts:30-40`](../server/test/unit/remoteEditBranches.test.ts:30) 的 `scriptWaitForStable` 用当前 `s.lastSeq` 保存模拟输出，而生产历史查询按 `seq > since` 读取；模拟响应和请求处于相同 seq，导致 `SP_DEC` 标记不可见，后续断言都提前收到“没有 decoder”。
- 影响：CI 不能把服务端测试视为可靠的回归门槛，RemoteEdit 的超时、清理和 Python 结果解析分支也没有被有效验证；全量运行还出现未处理 rejection，掩盖后续故障。
- 建议：测试夹具应通过 `feed()` 产生真实的 output seq，或把模拟响应 seq 设为 `s.lastSeq + 1`；每个测试在 `finally` 中等待清理完成；将未处理 rejection 作为独立失败处理。修复夹具后再重新评估 RemoteEdit 实现本身。

## 已执行的验证

- `npm run build:runtime`：通过。Web 构建仍输出 7 条字体绝对路径在构建期无法解析的 warning；当前运行时依赖 `public/fonts` 的路径拷贝，建议将其改为可被 Vite 解析的资源引用以消除歧义。
- `npm run typecheck --workspace=protocol`：通过。
- `npm run typecheck --workspace=client`：通过。
- `npm run typecheck --workspace=server`：通过。
- `npm run typecheck --workspace=cli`：通过。
- `npm run typecheck --workspace=plugin-dsh`：失败，见第 15 项。
- `npm run test:client`：在允许创建 Unix socket 的环境通过（19 tests）。
- `npm run test:plugin-dsh`：通过（245 tests，1 个 Docker 测试跳过）。
- `npm run test:server`：基础功能和 Docker 场景大部分通过，但全量结果仍有第 16 项的 9 个失败和 2 个未处理 rejection。

建议按以下顺序推进：先处理浏览器/Token/下载路径这组安全边界，再修复作业生命周期、Profile 正则和超时 schema，随后治理历史与 WS 资源，最后把 plugin 类型检查和 RemoteEdit 测试夹具纳入发布门槛。

## 本次已落地

- 非回环监听拒绝默认 Token；HTTP 和 WebSocket 拒绝不匹配的浏览器 `Origin`，并支持显式 CORS allowlist。
- 分离下载保留原有 `output` 参数兼容性，同时拒绝覆盖符号链接并使用临时文件加原子替换。
- 会话关闭时取消后台传输/编辑作业，并结算超时作业；历史批量写入失败会保留待写队列，停机前显式 flush；历史重放按倒序分批读取。
- Profile 写入时校验 `promptRegex`；RPC 与 HTTP 的传输/编辑超时统一限制为 1 秒至 10 分钟；配置数值环境变量在启动时校验。
- RemoteEdit 支持与 FileTransfer 相同的 `openssl`、`base64`、`python3`、`xxd` 解码器；修复编辑操作外层清理与内部 Promise 的竞态。
- SocketClient 每次连接使用独立 decoder，并在订阅响应到达前缓冲事件；WebSocket 增加慢客户端保护；Webhook 使用有界队列、并发限制和有限重试。
- 修复 `plugin-dsh` 类型检查错误，并将 RemoteEdit 测试夹具改为真实的递增输出序号/状态模拟。

经确认，CLI/SDK 客户端仅使用 Unix socket，WebSocket 只由随 daemon 发布的 Web UI 使用。因此已同步迁移所有 WebSocket 调用点：通过受 HTTP 认证与 Origin 校验保护的 `POST /shellink/api/auth/ws-ticket` 获取票据，使用 `shellink` / `shellink-ticket.<ticket>` 子协议连接。票据 30 秒过期、单次使用，并绑定路径、Host 和 Origin；URL `?token=` 不再参与认证。本机 Web 保留 HTTP 免填 Token 的交互，所有 WebSocket 升级都需要票据。Unix socket 协议与 HTTP 的既有业务接口不变。
