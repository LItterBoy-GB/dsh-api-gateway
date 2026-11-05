# 修复进度：B0–B6

日期：2026-11-04。基线 `15faa6f3f022549549db70534707abbad6cbd4dd`，DSH `0.2.1-rc.5`。
本轮 run-id：`20261104-180728`（`D:/temp/dsh-http-control/20261104-180728/`）。

> **状态更正（S5，2026-11-04 晚）**：本文原先写“B0–B5 完成”是**不准确**的——它把“代码写完”当成了“收尾项已闭合”。
> 复核发现 B1/B2 的真实边界并未达到：history 路由没有 deadline、answerer 没有 ready 握手与恢复、
> 未知终态会被判成功、游标负值被接受、同文不同 ID 被误删。这些问题在后续 S1 才修（见
> [final-candidate-report.md](final-candidate-report.md) §2）。B4 当时就标了“部分完成”，是对的。
>
> 因此：**B0–B3 的代码与效果成立，但 B1/B2 的完成度当时被高估**；以 `final-candidate-report.md` 为准。

本轮已完成但当时未达标的项，现已在 S1 闭合（N01–N05）；`B4` 的 GUI 新会话跟随已由 S3 的 G04
证实为**真实缺口且未修**。真实 desktop 仍未安装，故整体仍是“部分满足”。

**下文保留当时的原始记录，不追改历史结论。**

**状态：B0–B5 完成，B6 已完成“从候选 tgz 安装到隔离宿主”的验收；真实 desktop profile 仍未安装，故不能宣称“完整满足原需求”。** 未提交、未推送、未发布。

## 汇总

| 批次 | 状态 | 退出条件是否达成 |
| --- | --- | --- |
| B0 修验收工具与场景 | **完成** | 反例测试能抓住“上一轮/子串匹配”实现；原报告勘误可追溯（`report-corrections.md`） |
| B1 Peer + 应答确认 | **完成** | 0.2.1 基业调用恢复；应答未被宿主确认时不再假报 answered |
| B2 流生命周期 | **完成** | 三类挂起（首帧前/首帧后/return 不返回）均有界退出；迟到开流被释放 |
| B3 分页/元数据/关联 | **完成** | 真实宿主 `limit=2` 走 6 页、37 条 seq 无缺口；重复用户消息去重 |
| B4 版本/跟随/纯 HTTP | **部分完成** | 版本探测与 assistantStream 已在真实宿主验证；**GUI 新会话自动跟随未验证**；纯 HTTP 已复验并推翻旧结论 |
| B5 错误码与文档 | **完成** | 413/408/502 分离；接口文档按实测重写 |
| B6 候选包验收 | **部分完成** | 从 tgz 安装 + 隔离宿主全链路通过；**真实 desktop 未验收** |

测试：**152 / 152 通过**（基线 88，新增 64），12 个测试文件。构建 `tsc` 退出 0。

## B0 — 验收工具与场景

| 动作 | 文件 |
| --- | --- |
| 严格关联器（无回退、无子串匹配） | `scripts/validation/lib/correlate.mjs` |
| 三类挂起的可控 stream fixture | `scripts/validation/lib/tracked-stream.mjs` |
| 反例测试（19 条） | `test/correlate.test.mjs` |
| 原报告勘误 | `docs/validation/report-corrections.md` |

关键反例（都会让“错误实现”失败）：requestId 不存在 → `unknown`（不返回 OLD-ANSWER）；请求体里引用别的 requestId → 不劫持；重复锚点 → `unknown`；`error/aborted/interrupted` → 不算成功；turn 先于用户消息开出 → 仍能关联；小数 seq → 不是持久位置。

## B1 — 统一 Peer 与应答确认

新增 `src/host-bridge.ts`：

- 一个 owner Peer（`createPeer({principal:{kind:'owner'}, interactions:'answer'})`）贯穿 `invoke` / `stream` / `wireStream.open` / `$events/result`，因为网关对 `$events/result` 比较 Peer 身份。
- 老宿主无 `createPeer` 时**保持无 peer 的既有形状**，由能力判断而不是函数 arity 或版本猜测决定。
- `sendEventResult` 用 `fetch(request, peer)`（peer 是**第二**参数），并解析信封：只有 `type:'server-response' && result.ok===true` 才算确认；HTTP 200 内的 `result.ok:false` 与 403 都是失败。
- 失败分类：`gateway-unavailable` / `peer-unavailable` / `peer-disposed` / `call-rejected` / `result-rejected` / `transport`。
- `dispose()` 释放 Peer（幂等），插件卸载时调用。

`src/answerer.ts`：**先投递、后确认**。`sendRemoteResult` 返回布尔；未确认时广播 `question/resolved` / `approval/resolved` 的 `outcome:'delivery-failed'`，不再假报 `answered`/`rejected`。计数 `stats.resultDelivered/resultFailures` + `lastResultError` 进入 `/health`。

`src/index.ts` 的 6 处宿主调用点全部改走 `hostBridge`；删除手写的 peer/arity 分支。

测试：`test/host-bridge.test.mjs` 13 条（peer 复用、peer-less 老宿主、同身份、peer 失效替换、dispose、确认语义、200 内拒绝、403、坏 JSON、错误分类）；`test/answerer.test.mjs` 新增 2 条（投递失败不得报 answered / 不得报 allowed-once）。

## B2 — 流生命周期

`src/adapter.ts::readHistory`：

- 合成独立 AbortController（与调用方 signal 合并）→ **取消历史读取不会取消会话**。
- 首帧等待与取消竞争，首帧永不到时有界失败。
- `finally` 里先 abort 再 `iterator.return()`，两者都有界（`HISTORY_CLEANUP_TIMEOUT_MS = 2000`），且不覆盖业务错误。

`src/streams.ts::FollowRegistry`：

- 每条流记录 `controller + iterator + pump + generation + stopping`。
- `close()`/`dispose()`：abort → `return()` → 有界等 pump 结束；返回是否有注册。
- 开流未完成时 close/dispose → 记入 `pendingCloses`，迟到到达的流被**释放且不入册**（`stats.lateOpens`）。
- pump 的 `finally` 只在自己仍是当前代时删除注册，**旧代不会驱逐新代**。
- `ensure()` 用 `pending` 保证并发幂等。

`src/streams.ts::ControlBridge`：

- `dispose()`：置 disposed、递增代、清 timer、abort 正在阻塞的 `next`、等 `loopDone`（有界）、清 `running`。
- 重连只在 `!disposed && generation === this.generation` 时排程；旧代不能恢复。
- `start()` 幂等（`running` 时不重复开流）。

测试：`test/lifecycle.test.mjs` 17 条，覆盖三种挂起、`return()` 永不返回、迟到开流、旧代不驱逐、dispose 有界、control 重连与停止。

## B3 — 分页、事件元数据、轮次关联

`src/history-paging.ts`（新）：

- 游标 = base64url(`v1:<sessionId>:<throughSeq>:<beforeSeq>`)，**不透明**、绑定会话、校验版本/长度/单调性。
- `limit` 校验（1..200，默认 50）。
- `nextCursor` 只从**最早持久 seq** 推出；`throughSeq` 整轮固定。
- `pagingOutcome`：`hasMore:true` 但无位置 → `capabilityGap`，不伪装完整。
- 无 `session/page` 的老宿主 → 带 cursor 的请求 501 `paging_unsupported`。

`src/adapter.ts`：

- `readHistory` 支持 `maxMessages`（**第一页也遵守 limit**，实测发现并修掉“第一页忽略 limit”）。
- 返回 `rawRecords` / `throughSeq`，游标从原始记录推。
- `probeHostDshVersion()`：先走 `createRequire.resolve` 再走目录上溯；返回 `{version, source, known, detail}`，不再把协议兜底值伪装成版本。
- `translateRecords`：spliced 副本与原生 `user/message` **去重**（先按 id，再按内容签名）。实测修复前一条 prompt 在历史里出现两条，其一无 `seq`、无 `source.rpcId`。

`src/index.ts`：history 路由支持 `cursor`/`limit`，返回 `throughSeq`/`nextCursor`/`truncated`；第一页恒给 `throughSeq`。

真实宿主验证（`evidence/cand-paging.json`）：4 轮会话，`limit=2` 首 页 `hasMore:true`，共 6 页、37 条持久 seq，覆盖 `0→44`、无重复无缺口；`throughSeq` 恒 44；4 轮全部可关联；坏游标 400 `cursor-malformed`。

## B4 — 版本、能力、GUI 跟随、纯 HTTP

- **版本（完成）**：真实宿主 `/health` 从 `dshVersion:"0.0.1"` 变为 `"0.2.1-rc.5"`，`hostVersion:{known:true,source:"dsh-package"}`；`host.describe` 同步。
- **能力（完成）**：`capabilities.assistantStream` 变 `true`，实测 mux 收到 70–214 个 `assistant/chunk`（小数 seq `16.5/16.666…`）。这是 F6 的实际危害：旧版把真实 0.2.1 判成不支持，直播类型机被静默关闭。
- **GUI 新会话自动跟随（未验证）**：本轮**没有**重跑“WS 已连接后 GUI 新建会话”的自动跟随。列为未完成门槛，不记通过。
- **纯 HTTP（完成并推翻旧结论）**：`evidence/cand-http-only.json`，全程不建 mux：
  - 第 3.4 s 起 `/answerer/pending` = 1（含 rpcId/sessionId/完整 questions）；
  - 期间 `running:true`，关联为 `pending`（不误报完成）；
  - 仅 `POST /respond` 作答 → `turn/end completed`、答案 `Beta`、`answererResultDelivered` 0→1。
  - 结论：**纯 HTTP 可覆盖运行/等待/结束**；实时增量仍需 WS。

## B5 — 错误码与文档

- body 超限 → **413** `body_too_large`（原 502 `upstream_unreachable`）。
- body 读超时 → **408** `body_timeout`。
- 宿主传输失败 → **502** `host_transport_failed`；peer 不可用 → **503**；宿主业务拒绝 → 200 + `result.ok:false`（保持业务错误身份）。
- `src/index.ts` 的错误映射收敛为一个 `bodyOrTransportFailure()`，四个路由共用。
- `.gitattributes`：精确到 `*.ts/*.js/*.d.ts/*.json/*.yml/*.yaml/*.md` 的 `eol=lf`。此前 Windows `autocrlf=true` 会把重建的 `lib/` 判成 16 个“修改”；现在 `git ls-files --eol` 全为 `i/lf`，`lib` 只剩真实内容差异。
- `docs/validation/http-control-api.md` 按实测定稿：分页契约、关联规则（seq 包含而非“之后第一个 turn”）、纯 HTTP 能力、错误码、已知边界。

## B6 — 候选包验收

- 候选包：`ohdsh-api-facade-0.2.5.tgz`，最终散列见 `acceptance-report-fixed.md`。
- 安装方式：**全新 `DSH_HOME` + 全新 profile `cand`**，只 `dsh plugin --profile cand add <tgz>`，**没有**复制任何实验 `node_modules`，也**没有**手工改 `lib`。
- 验证安装的确实是修复版：`lib/index.js` 含 `host-bridge`/`history-paging`，且**不含**任何实验期的手写 `ownerPeer` 补丁。
- 结果：`cand-chain-dedup.json`、`cand-paging.json`、`cand-question.json`、`cand-approval.json`、`cand-cancel.json`、`cand-http-only.json`。

## 修改文件清单

源码（新增 2）：`src/host-bridge.ts`、`src/history-paging.ts`
源码（修改 4）：`src/index.ts`、`src/adapter.ts`、`src/streams.ts`、`src/answerer.ts`
测试（新增 4）：`test/host-bridge.test.mjs`、`test/lifecycle.test.mjs`、`test/history-paging.test.mjs`、`test/correlate.test.mjs`
测试（修改 3）：`test/streams.test.mjs`、`test/proxy.test.mjs`、`test/answerer.test.mjs`
工具（新增）：`scripts/validation/lib/correlate.mjs`、`scripts/validation/lib/tracked-stream.mjs`
配置：`package.json`（test 脚本纳入新文件）、`.gitattributes`（LF 归一）
产物：`lib/*.js`、`lib/types/*.d.ts` 由 `tsc` 重新生成
文档：`docs/validation/report-corrections.md`、`fix-progress.md`、`acceptance-report-fixed.md`、`http-control-api.md`

## 未完成 / 未测

1. **真实 desktop profile 安装与重启**：桌面 shell 拒绝 CLI 管理 `desktop` 的配置导出（`managed exclusively by the Electron application`）。需要用户通过 GUI 插件管理器安装，或明确授权 CLI 通道。**没有**替用户改配置。
2. **GUI 新会话自动跟随**：WS 已连接后由 GUI 新建会话的增量可见性。
3. **T16 双会话、T18 运行中重启**：本轮未重跑，沿用上一轮单次观察，已标注置信度。
4. **审批“批准”分支**：只测了拒绝（方案要求不得自动批准）。`approval-canary.txt` 未被创建。
5. **老宿主回归（0.1.x）**：`host-bridge` 有 peer-less 分支与单测，但没有真实 0.1.x 宿主可跑。

## 回退

- 代码回退：本轮改动未提交，`git checkout -- src lib test package.json .gitattributes` + 删除新增文件即可回到 `15faa6f3`；`docs/validation/` 为本轮新增，可直接删除。
- 部署回退：在 test profile 里 `dsh plugin --profile <name> remove ohdsh-api-facade`。**注意**：CLI 只摘依赖与 bundle 行，`cordis.patch.yml` 里的 `- id: ohdsh-api-facade` 配置行会残留（`--dump-config` 报 `patch: entry ... not found`）；要彻底回退需手工删该行（已在文档注明，插件不自删用户配置）。
- 隔离环境：`D:/temp/dsh-http-control/20261104-180728/` 整体可删；不含用户凭据（只含 DSH 凭据的 ref 副本，用于隔离宿主）。
