# 验收报告：DSH HTTP 控制插件（fork 0.2.5 × DSH 0.2.1-rc.5）

日期：2026-11-04。执行者：DeepSeek Harness。
证据根：`D:/temp/dsh-http-control/20261104-150055/`（`evidence/`、`logs/`、`runner/`、`isolated/`、`checkout/`）。
配套文档：[compatibility-report.md](compatibility-report.md)、[requirements-matrix.md](requirements-matrix.md)、[http-control-api.md](http-control-api.md)。

## 总体结论

```text
总体结论：部分满足，需要最小补丁
测试对象：fork SHA 15faa6f3f022549549db70534707abbad6cbd4dd；产物 ohdsh-api-facade-0.2.5.tgz
          (SHA256 E52561A0…4A3F99)；DSH 核心 0.2.1-rc.5；隔离 profile "itest"
HTTP+WS 主路径：契约面全部可通；但基线产物在 0.2.1 宿主上所有业务调用失败（F1），
                问答链另需 F2 修正。施加 peer/$events/result 最小补丁后 T04–T14、T16–T19、T22 实测通过。
纯 HTTP 路径：不满足。可区分运行/结束，无法区分“等待用户输入”（T21 FAIL）。
桌面同宿主：隔离宿主的真实 GUI 已证明双向互通（T19 PASS）；真实 desktop profile 未安装，记未测。
必需项：通过 17（其中 15 项需补丁），失败 2（T02 基线、T15），未测 2（T12 批准分支、真实桌面安装）
阻碍交付的问题：F1(严重) F2(严重) F3(严重) F5(中) F6(低) F7(低)
建议：先做 F1+F2 最小补丁并回归，随后接 F3 分页/释放，再谈直接安装复用
实际改动与回退：未修改 fork 业务代码、未提交、未推送、未发布；试验补丁只落在隔离安装内
```

## 1. 采用结论

**部分满足。** 判定依据：

1. 插件作为宿主插件安装、路由挂载、鉴权、白名单、信封、mux、health 全部正常（原始产物）。
2. **原始产物在 0.2.1 宿主上不具备任何业务能力**——`session.list/create/prompt/models/selectModel/cancel/history` 全部 `gateway/internal: Cannot read properties of undefined (reading 'signal')`。这是 peer 契约漂移，不是配置错误。
3. 施加 6 处最小改动后，主路径（创建→选模型→提交→关联→取结果→续聊→取消→问答→审批拒绝→断线→重启）全部实测通过，含真实模型与真实 GUI。
4. 但“恢复”第一版仍不成立：历史只读首帧、无分页、不释放 iterator（F3）。这一点独立于 F1，不能被 WS 通过掩盖。

因此**不能**记为“满足，可直接复用”；也**不是**“不满足当前目标”——核心宿主接口在补丁后完全可用，桌面 GUI 双向互通已验证。

## 2. 测试环境与基线

| 项 | 值 |
| --- | --- |
| fork SHA / 工作区 | `15faa6f3` / 仅 `docs/` 未跟踪 |
| DSH 核心 | `0.2.1-rc.5`（桌面外壳 44.7.0 是另一层，未混用） |
| 隔离宿主 | `D:/temp/.../isolated/dsh-runtime` + `DSH_HOME=…/isolated/home` + profile `itest`，端口 34101 |
| 控制 Key | 本轮随机生成，仅存 `isolated/control-key.txt`，**未进入报告/Git/URL/命令行** |
| 模型凭据 | 仍由 DSH 管理（从 `~/.dsh/.credentials.yaml` 复制 `OPEN_DESIGN_API_KEY` 引用到隔离 home，值为 DSH 存储内容；仅打长度，未打印） |
| 真实模型 | `open-design/deepseek-v4.1-flash`（唯一实测模型） |
| 真实轮次 | 约 20 轮（T05/T06/T07/T10/T11/T12/T13/T14/T15/T16/T17/T18/T19/T22 及回归），在方案 8–16 轮量级附近略超，均已记录 usage 于会话日志 |

## 3. 构建与测试命令（实际退出码）

| 命令 | 退出码 | 统计 |
| --- | --- | --- |
| `pnpm@9.15.9 install --frozen-lockfile` | 0 | 44 包，4.5 s，lockfile 未改 |
| `tsc -p tsconfig.json` | 0 | 8 `lib/*.js` + 8 `lib/types/*.d.ts` |
| `node --test test/*.test.mjs`（8 文件） | 0 | **88 tests / 88 pass / 0 fail / 0 skipped**，837 ms |
| `git diff --exit-code -- lib` | 1（仅换行） | `--ignore-cr-at-eol` 后为空 |
| `npm pack --dry-run --json` | 0 | 22 文件，unpacked 176525 B |
| `node conformance/conformance.mjs` | 0 | **PASS 17 checks** |
| `node docker/smoke.mjs --skip-front` | 0 | **ALL GREEN 6 checks** |
| 隔离宿主 boot | 0 | `dsh web: http://127.0.0.1:34101/` |

## 4. 真实模型与 GUI 验收

- **真实模型**：`CANARY-r2`、`CANARY-final`、`CANARY-FILE-OK`（工具读文件）、`CANARY-B`（双会话隔离）、`UNKNOWN-CHECK`（丢响应恢复）、`RESTART-CANARY-17`（重启后上下文）、`RESUMED-AFTER-RESTART`（中断后续聊）、`DOC-CANARY-22`（新调用方）均按预期取回。
- **GUI 同宿主**（T19）：浏览器打开 `http://127.0.0.1:34101/`（隔离宿主），侧边栏列出 API 创建的会话并按 title 显示；打开 `API Canary Response Request` 可见 API 写入的 `API-CANARY-19`；GUI 发送 `GUI-CANARY-19` 后 API 读到同名答案；API 续聊 `API-CONTINUATION-OK` 在 GUI 显示为第 3 轮；API 促发的提问卡在 GUI 渲染并由 GUI 选 Beta，API 读到 `Beta`。截图：`evidence/screenshots/t11-gui-answer.png`。
- **真实 desktop profile**：`dsh --profile desktop --dump-config` 被桌面 shell 拒绝（`managed exclusively by the Electron application`）；按方案未改用户 DSH 配置、未通过 GUI 插件管理器安装，故**未测**，不记通过。

## 5. 缺陷清单

### F1 — 0.2.x 要求每调用携带 Peer，facade 未提供（严重，阻断）

- 需求/用例：T02 及全部业务用例。
- 环境与基线：DSH 0.2.1-rc.5，`@deepseek-ai/dsh-api-gateway@0.2.1-rc.5`，原始 `0.2.5` 产物。
- 最小复现：安装后 `POST /api-gw/v1/proxy/session.list`（带正确 Key）。
- 预期：`result.ok:true`，`value.items` 为数组。
- 实际：`{"result":{"ok":false,"error":{"code":"gateway/internal","message":"Cannot read properties of undefined (reading 'signal')"}}}`；`/health` 同步显示 `answerer:"fallback"`、`answererError` 同文案。
- 代码位置：`src/index.ts:332`（`invokeRemote(gateway, …)`）、`src/index.ts:401-409`（streamer）、`src/adapter.ts:228-245`（`invokeRemote` 不传 peer）。宿主侧：`dsh-api-gateway/lib/index.js` 的 `assertPeerLive(request.peer, endpoint)`、`prepareInvocation`、`openWireStream`。
- 影响：0.2.x 宿主上插件完全不可用；semver 范围 `^0.2.0-0` 误判为兼容。
- 最小改动建议：`connection.createPeer({principal:{kind:'owner'},interactions:'answer'})` 惰性创建并在 `invoke`/`stream`/`wireStream.open` 三处传 `peer`；建议在 `adapter.GatewayInvoker` 接口上加可选 `peer`，或在 `index.ts` 用一个 `withPeer(gateway)` 包装器集中注入，避免散落。
- 补测项：0.1.7/0.1.2 线回归（peer 是否可省略），以及 peer 释放（`peer.dispose()` 应在插件卸载时调用，避免 Peer 泄漏）。

### F2 — `$events/result` 调用形状不匹配（严重，阻断问答/审批）

- 需求/用例：T11、T12。
- 最小复现：打 F1 补丁后触发一次提问，应答返回 `accepted:true`，但轮次永不恢复；`/health` 显示 `answererFrames` 增长而 `resultOk=0`。
- 预期：应答经 `$events/result` 回传后宿主恢复该轮。
- 实际：`sendResult` 抛 `Invalid URL`（`createSharedFetchHandler` 内 `new URL(request.url)`）；即便改成绝对 URL，peer 也必须作为 **第二参数** `fetch(request, peer)` 传入，否则 `peer.principal` 读取失败/403。
- 代码位置：`src/index.ts:809-817`。
- 影响：所有问答与审批都无法从 API 侧完成；GUI 侧仍可用（所以容易被误判为“API 只是慢”）。
- 最小改动建议：`sharedFetch.fetch(new Request(new URL('/api/$events/result', 'http://ohdsh-internal'), init), ownerPeer())`；并区分「非 owner 403」与「宿主未注册」两种失败，写日志。
- 补测项：问答 + 审批双向（含 GUI 应答）、`kind:'rejected'` 与 `kind:'next'` 分支、`cancel` 帧。

### F3 — 历史只取首帧、无分页、不释放流（严重，阻断恢复需求）

- 需求/用例：T15、T13/T17 的恢复范围。
- 最小复现：fixture（`evidence/t15-stream-fixtures.json`）用 instrumented async iterable 调 `readHistory`：`opens:1, nexts:1, returns:0, done:0`；挂在永不结束的流上 3 s 仍未返回。
- 预期：快照读完后释放 iterator（`return()` 或 AbortSignal），并能按游标续读。
- 实际：`readHistory` 只 `next()` 一次即返回；`FollowRegistry.close()` 只删 Map（`iteratorReleased:false`）。真实宿主上 3 轮历史 `hasMore` 恒 `false`（首帧含全量），传 `cursor/limit/beforeSeq` 被忽略；宿主其实有 `session/page`（`throughSeq/beforeSeq/maxMessages/hasMore`）但未接入。
- 代码位置：`src/adapter.ts:259-296`（`readHistory`）、`src/index.ts:290-313`（history 路由不带分页参数）、`src/streams.ts:186-189`（`close`）、`src/streams.ts:262-265`（`dispose` 不清 pump）。
- 影响：超一页历史不可读；长会话恢复会缺口；每次 history 调用泄漏一个未释放的 follow 迭代器（计数不涨，因为宿主侧流已自然结束，但挂起/异常路径会滞留）。
- 最小改动建议：`readHistory` 用 `try/finally` 调 `iterator.return?.()` 并把 `signal` 传给 `stream()`；history 路由透传 `cursor`/`limit` 并映射到宿主 `session/page`；`FollowRegistry.close` 保留 iterator 引用并调 `return()`，`ControlBridge.dispose` 同时 abort 当前流。
- 补测项：>snapshot 页大小的历史（用 fixture 造，不靠付费轮次）、缺页/重复帧/小数 seq、正常/异常/卸载中断三种释放路径。

### F4 — 无效模型错误文案误导（低）

- 用例 T05。`session.selectModel({provider:'nope',model:'nope'})` 返回 `session/model-unavailable: "Select an available model before sending a message."`，未说明是 provider/model 不存在。
- 建议：区分 `unknown provider` / `unknown model` / `model not routable`，并回显请求的组合（不泄露凭据）。

### F5 — `session.list` 无分页字段（中）

- 用例 T04。响应只有 `{items}`，无 cursor/hasMore；传 cursor 被忽略。宿主 `session/list` 本身只声明 `{cursor?}` 入参，未见 hasMore 语义。
- 影响：会话数增长后无法证明“多页可遍历”，文档必须写明范围或补分页。
- 建议：接宿主 `session/page`，或明确声明 list 为单页并给出上限说明。

### F6 — 版本探测回退 `0.0.1`（低，但会误导运维）

- 用例 T02 诊断。`/health.dshVersion` 与 `host.describe.version` 都是 `0.0.1`。
- 原因：`readHostDshVersion` 从 `import.meta.url` 向上找 `node_modules/@deepseek-ai/{dsh,dsh-base}/package.json`；隔离 profile 的 `node_modules` 是 hoisted 布局且 DSH 包在安装树而非 profile 树，8 层内未命中。
- 影响：`hostStreamSupportsAssistantStream` 因此判为 false（分片直播关闭），兼容性判断无法据版本做；方案 §2 已警告不能用目录 current 证明模型，这里同理。
- 建议：加锚点（`profileContext`/`installAnchor`）或由宿主注入版本；至少把“探测失败”与“真的是 0.0.1”区分开。

### F7 — 卸载不清理候选配置行（低）

- 用例 T01。`dsh plugin --profile itest remove ohdsh-api-facade` 摘掉依赖与 `dsh.profile.bundles` 行，但 `cordis.patch.yml` 里的 `- id: ohdsh-api-facade` 配置行残留，`--dump-config` 告警 `patch: entry "ohdsh-api-facade" not found`。
- 影响：不重复加载，但留配置漂移；用户重装后该行会重新生效（可能是期望，也可能不是）。
- 建议：README 的卸载步骤写明需手工删除该行；或插件提供 `dsh plugin` 之外的移除说明。

### 观察项（非缺陷，但需写进文档）

- O1 `text/plain` + 合法 JSON body 会被接受并执行（`t09-errors.json` 的 `text-plain-content-type` 返回 200 并真的列出会话）。不影响正确性，但文档不应声称强制 `application/json`。
- O2 超过 1 MB body 返回 **502 `body too large`**（应为 413）。属探测/错误码问题，建议改 413。
- O3 `readHistory` 把 `agent/inbox/spliced` 译成 `user/message` 时**丢掉了 `seq`/`time`**（`seq:undefined`），而原生 `user/message` 带 `seq` 与 `data.source.rpcId`。客户端按 seq 去重时该条无法定位；本轮改为从**原生** user/message 的 `source.rpcId` 关联 requestId 才正确。
- O4 冷会话也可 `sandbox-mode`（T17 实测 200 并生效），与源码注释“only live (attached) sessions”不一致；文档应写实测行为。
- O5 问答/审批的 `respond` 对“已在 GUI 回答”的迟到应答返回 `not-pending`，符合方案预期；但 `respond` 的 `bad-response` 也返回 200，调用方必须读 body。
- O6 `session/history` 的单次调用在真实宿主上 125 次平均 5.5–8.2 ms，未发现延迟退化。

## 6. 资源与费用观察

- 计数：125 次 history + 30 次 WS 连接循环后，`answererFrames=44`、`pending=0`、`broadcasts=0` 恒定；插件停用/重启后计数器归位，无每次恢复净增。RSS 173→179 MB（辅助）。
- **但** F3 的 iterator 泄漏不体现在这些计数里：fixture 明确证明 `returns=0`。不要把“计数不涨”当成“无泄漏”。
- 费用：仅用 `deepseek-v4.1-flash` 一个模型，约 20 轮真实轮次；usage 以会话内统计为准（GUI 显示单会话 11.7K–35.4K tok 量级）。不编造金额。

## 7. 回退结果

- 隔离 profile：`remove` 后 `/api-gw/v1/health` → **404**，宿主 GUI 仍可正常打开会话列表与历史（未删会话、未删 profile）。残留 F7 配置行已记录。
- 重新 `add` 后恢复为单条 bundle 记录，端口与 Key 不变。
- **未触碰** `C:/Users/14183/.dsh` 的 desktop profile 与其他插件；未改用户模型配置；未轮换其 Key；未连接 `dfcserver`/`inner`/`tgkw-linux`。

## 8. 实际改动与未执行动作

已做：
- 新增本仓库 `docs/validation/` 下 4 份文档（本次唯一仓库写入）。
- 隔离 checkout 构建/测试；隔离安装与 profile 配置（在 `D:/temp`）。
- 试验补丁只写入 `D:/temp/.../isolated/home/profiles/itest/node_modules/ohdsh-api-facade/lib/index.js`，脚本 `D:/temp/dsh-http-control/experiment-peer-patch.mjs`，前后版本留档。

未做（明示）：
- 未修改 fork 的任何 `src/`、`test/`、`package.json`、`openapi.yaml`；未提交、未推送、未发布。
- 未安装到真实 `desktop` profile；未重启用户桌面宿主。
- 未执行 T12 的“批准写入 canary”分支（需要用户明确选择，本轮只测拒绝）。
- 未运行 `docker/probe-cards.mjs`、未跑 compose、未连 Docker。
- 未对 `dfcserver`/`inner`/`tgkw-linux` 做任何读写。

## 9. 建议的下一步（按成本排序）

1. **F1 + F2 最小补丁**（一个 `withPeer` 包装器 + `$events/result` 调用形状），回归本报告的 T02/T04–T14/T16–T19/T22；这是“能否使用”的分界线。
2. **F3 分页与释放**：`readHistory` 加 `try/finally` + `signal`，history 路由接 `session/page`，`FollowRegistry.close`/`ControlBridge.dispose` 真正 abort。补 fixture 化的释放断言（本轮 fixture 可直接复用）。
3. **F6 版本探测**，否则 `assistantStream` 门控永远关闭、兼容性报告无法自动化。
4. 文档修正：`host.describe.version` 不可信、`session.list` 无分页、冷会话可设 sandbox、`respond` 恒 200 需读 body、body 超限是 502（O1/O2/O4/O5）。
5. 真实桌面安装（需用户在 GUI 插件管理器中确认或明确授权 CLI 通道），随后重跑 T19/T17 的“同一真实宿主”版本。
