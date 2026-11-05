# 原验收结论勘误

日期：2026-11-04。对象：`docs/validation/acceptance-report.md`、`requirements-matrix.md`、`compatibility-report.md`、`http-control-api.md`（上一轮，run-id `20261104-150055`）。

**本文修正上一轮报告的错误结论、降低其置信度、或补上其缺失的因果。** 原始文档与原始证据保留不动；本文件与 `fix-progress.md`、`acceptance-report-fixed.md` 是本轮的勘误与复验记录。

## 1. 结论性勘误

### C1 — F2 的“Invalid URL 根因”表述错误（勘误，代码已按正确原因修）

- 上一轮写：“`Request` 还必须用绝对 URL，否则 handler 内 `new URL(request.url)` 抛 `Invalid URL`”。
- **实际**：原始代码用的 `'http://ohdsh-internal/api/$events/result'` **本来就是合法绝对 URL**。试验时把它改写成 `new URL(...)` 只得到等价的 `Request.url`，不构成修复。
- 真正的失败是**调用参数顺序**：`createSharedFetchHandler().fetch` 的签名是 `fetch(request, peer)`，peer 在**第二**个参数。试验期间先传成 `fetch(ownerPeer(), request)`，才出现 `Invalid URL`（第一个参数被当成 `Request`，`.url` 为 undefined）。
- 影响：上一轮把“过程现象”写成了根因。本轮 `src/host-bridge.ts` 的 `sendEventResult` 明确按 `fetch(request, peer)` 调用，并有单测断言 peer 是第二参数。

### C2 — F3 “永久挂起”的因果不成立（勘误）

- 上一轮写：fixture 证明 `readHistory` 会让“挂在永不结束的流上永久挂起”。
- **实际**：旧 fixture 的 `hang:true` 在 `next()` **开头**就阻塞，首帧根本没发出去，测到的是“首帧永不到”，不是“读到快照后不释放”。
- 本轮把三种挂起分开：`before-first-frame`、`after-first-frame`、`uncooperative`（`return()` 也永不结束）。重写后的 `readHistory` 在三种情况下都有界退出（`test/lifecycle.test.mjs`）。

### C3 — F5 “会话列表丢数据”不能认定（降级为文档项）

- 上一轮把 `session.list` 无 cursor/hasMore 列成隐患（F5）。
- **实际**：目标宿主 `session/list` 返回完整可见 `items`，并忽略 cursor；`session/page` 是**历史**分页，不是会话列表分页。把它接到 `session.list` 是错的。
- 本轮按“完整可见集合、无分页”记入文档，不实现列表分页。

### C4 — T20 的“无泄漏”证明力不足（降级为“压力观察”）

- 上一轮 T20 PASS 引用 `answererFrames`/`pending`/`broadcasts` 恒定与进程 RSS。
- **实际**：这些是累计量，不是活跃 follow/control 数；RSS 还混入 runner 自身。
- 本轮：T20 结论降级为**压力观察**；资源释放由 `test/lifecycle.test.mjs` 的精确计数（活跃注册、iterator `return` 次数、超时收尾、control 代数）证明，不引用累计量当无泄漏证据。

### C5 — T21 “纯 HTTP 不支持”证据不足，且结论错误（推翻）

- 上一轮 T21 判 FAIL，理由是“无 WS 时 `/answerer/pending` 为空”。
- **实际**：上一轮的 runner 只让模型数数，结束后才查一次 pending，**从未制造等待中的问题**；`pending` 的建立不依赖外部 WS 连接数。
- 本轮独立复验（`evidence/cand-http-only.json`）：**不建立任何 mux**，提交真实提问 →
  - 第 3.4 s 起 `/answerer/pending` 返回 1 条（含 `rpcId`、`sessionId`、完整 `questions`）；
  - 期间 `session.list.running === true`，`correlateRequest` 返回 `pending`（不误报完成）；
  - 仅用 HTTP `POST /respond` 作答 → `turn/end completed`，答案 `Beta`，`answererResultDelivered=1`。
- **修正结论：纯 HTTP 能覆盖“运行 / 等待 / 结束”三态**；实时增量仍需 WS。T21 由 FAIL 改为 **PASS**。

### C6 — 任务关联工具本身会误判（工具缺陷，已重写）

- 上一轮的 `runner/lib/correlate.mjs`：找不到 `requestId` 时**回退最后一轮**，并用 JSON 字符串包含判断。
- 这会让“错轮答案”通过——正是复核指出的风险。本轮在仓库内重写为 `scripts/validation/lib/correlate.mjs`：只认原生 `user/message.data.source.rpcId`、窗口用 seq 包含关系、无回退、重复锚点即 unknown、`error/aborted/interrupted` 不算成功。19 条反例测试见 `test/correlate.test.mjs`。

### C7 — 通过/失败总数口径混用（重列）

- 上一轮“17 项通过”把“原始产物失败 + 补丁后通过”混在同一条（T02），未区分产物、宿主与子场景。
- 本轮按“**产物 × 宿主 × 子场景**”分列，见 `acceptance-report-fixed.md` §3。基线包（未修复的 0.2.5）在 0.2.1 上仍然是业务全失败，本轮没有改变这个事实，只是不再把它与修复版混算。

## 2. 保持成立、本轮补齐的项

| 项 | 上轮判定 | 本轮 |
| --- | --- | --- |
| F1 Peer 缺失 | 成立，阻断 | 成立。已实现 `src/host-bridge.ts`，并在真实 0.2.1 从 tgz 验证 |
| F3 历史只有首帧、无分页 | 成立 | 成立。已接 `session/page`，真实宿主 limit=2 走 6 页、37 条 seq 无缺口 |
| F6 版本探测回退 `0.0.1` | 成立且影响功能 | 成立。已加解析器探测 + `hostVersion.known/source`；真实宿主恢复 `0.2.1-rc.5`，`assistantStream` 变为 true |
| F4 模型错误文案 | 宿主生成 | 保持“保留宿主错误码”，文档补充请求组合便于定位，不重写业务 |
| F7 卸载残留 | 组合覆盖项差异 | 保持；本轮只补文档说明，不让插件自删用户配置 |
| O3 spliced 丢 seq | 观察项 | **升级为缺陷并修复**：0.2.x 会把同一 prompt 同时写成 `agent/inbox/spliced` 与原生 `user/message`，旧翻译会产出无 seq 的重复用户消息（实测一条 prompt 变两条） |
| T19 隔离 GUI 双向 | 有效 | 有效，仍限于隔离宿主；真实 desktop **仍未验收** |

## 3. 降低置信度、不再引用的项

- **T18 运行中重启**：上一轮只做了一次，且复用同一 runner 的软断言。本轮未重跑，结论保留但标注“单次观察”。
- **T16 双会话隔离**：上一轮首次运行结论不完整（帧过滤过早结束）；本轮**未重跑**该用例，只在 `requirements-matrix` 中保留上一轮修正后的证据，标注“单次观察”。
- **T20 资源**：如 C4，降级为压力观察。
- **“88 tests 全绿”**：本轮测试总数变为 152（新增 64），88 只是基线，不再作为整体健康度指标。
- **`git diff -- lib` 的换行解释**：上一轮推断 `autocrlf` 是唯一原因，但没有核对真实字节。本轮实测：`git ls-files --eol` 全部 `i/lf`，工作区 `w/crlf`，且新增 `.gitattributes`（精确到 `*.ts/*.js/*.json/*.yml/*.md`）后，`lib` 的差异只剩真实内容差异（225/46 行这种），不再有 16 个“内容相同却显示修改”的文件。

## 4. 原证据定位

| 结论 | 原始证据 |
| --- | --- |
| 基线业务全失败 | `20261104-150055/evidence/t02-t03-baseline-probe.json` |
| 旧 correlate 的回退行为 | `20261104-150055/runner/lib/correlate.mjs`（保留未删） |
| 旧 fixture 的 hang 语义 | `20261104-150055/runner/run-fixtures-t15.mjs`（保留未删） |
| 旧 T21 | `20261104-150055/evidence/t21-http-only.json` |
| 旧 T20 | `20261104-150055/evidence/t20-resources.json`、`t20-history-leak.json` |
| 本轮复验 | `20261104-180728/evidence/cand-*.json` |
