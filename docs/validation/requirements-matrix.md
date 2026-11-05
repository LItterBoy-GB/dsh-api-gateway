# 需求矩阵：T01–T22 逐项结果

对象：`ohdsh-api-facade@0.2.5`（fork SHA `15faa6f3`）在 DSH `0.2.1-rc.5`。
环境：隔离宿主 `127.0.0.1:34101`，profile `itest`，`DSH_HOME=D:/temp/dsh-http-control/20261104-150055/isolated/home`。
证据根目录：`D:/temp/dsh-http-control/20261104-150055/evidence/`。

状态词：**PASS** 实测通过；**FAIL** 实测失败；**PASS(补丁)** 仅在施加最小补丁后通过；**NOT_RUN** 未执行；**BLOCKED** 环境不可达；**N/A** 不适用。

> 重要口径：表中 **PASS** 一律指“在该项标注的条件下实测通过”。原始 0.2.5 产物（未打补丁）在宿主业务调用上全部 **FAIL**，见 T02 说明。补丁后的结果单列，不覆盖基线。

| 编号 | 级别 | 结果 | 关键证据 | 说明 |
| --- | --- | --- | --- | --- |
| T01 | M | **PASS** | `t01-restored.json`、`logs/e1-*.log`、`itest-package.json.orig` | 安装登记唯一（bundles 仅一行）；重复 add 幂等（`Already up to date`）；`enabled:false` → `/health status=disabled`、业务 503；恢复后路由/计数器归位；卸载后 `/api-gw/v1/health` 变 404 而宿主 GUI 正常。**注意**：`dsh plugin remove` 只摘依赖与 bundle 行，`cordis.patch.yml` 里的配置行残留并告警 `entry "ohdsh-api-facade" not found`（F7） |
| T02 | M | **FAIL（基线）/ PASS(补丁)** | `t02-health-initial.json`、`t02-t03-baseline-probe.json`、`final-probe.json` | 基线：`/health` 200 且 `upstream:"ok"`，但**所有**业务调用返回 `result.ok:false / gateway/internal / Cannot read properties of undefined (reading 'signal')`。缺 Key/错 Key 均 401，`X-API-Key` 与 `Authorization: Bearer` 均可，静态 Key 重启后有效。补丁后才真正可用（F1） |
| T03 | M | **PASS** | `t03-fake-host.json` | fake 宿主计量：`credentials.set` 403/宿主调用 0；未知方法 403/0；method 不匹配 400/0；坏 JSON 400/0；无 Key 401/0；白名单方法 1 次调用。坏信封可诊断 |
| T04 | M | **PASS(补丁)** | `t05-t08-real-chain.json`、`final-real-chain.json` | 会话在 `…/workspaces/t04 中文 路径` 创建成功，非 ASCII 与空格往返不乱码。**分页未验证**：`session.list` 返回 `{items:[…]}`、**无 cursor**，传任意 cursor 被忽略（21 项一次返回）——宿主 `session/list` 本身只收 `{cursor?}`，未见 hasMore 语义（F5） |
| T05 | M | **PASS(补丁)** | 同上 | 目录 `open-design/deepseek-v4.1-flash`，`routable:true`；`selectModel` 返回 `{selected:{provider,model}}`；无效组合 `ok:false / session/model-unavailable`，不静默换默认。但该错误文案是“Select an available model before sending a message.”，与实际原因（provider/model 不存在）不符（F4） |
| T06 | M | **PASS(补丁)** | `t05-t08-real-chain.json` | prompt 提交 31–113 ms 返回 `{accepted:true}`；WS 先就绪再提交；`turn/end` 由持久 seq 关联；同 sessionId 续聊保留上下文。空载接收目标 2 s 内达成（非 SLA） |
| T07 | M | **PASS(补丁)** | `t07-tools.json` | 任务读 `canary.txt` → 工具 `read` 调用 1 次、结果 1 条，最终答案 `CANARY-FILE-OK`，取自该轮最后一条 `assistant/message`，不混 reasoning/chunk |
| T08 | M | **PASS(补丁)** | `t05-t08-real-chain.json` | 第一轮 `turn/end`（seq 19）先到，第二轮 `turn/start`…`turn/end`（seq 28）独立；等待态未被 running/idle 误覆盖；以 durable seq 判定 |
| T09 | M | **PASS(补丁)** | `t09-errors.json` | 区分：未知会话 `session/not-found`；坏 content `gateway/input-invalid`；空 content `gateway/bad-request`；无效模型 `session/model-unavailable`；端口不可达 = 传输层 `TypeError: fetch failed`（非业务结果）；超大 body 502 `body too large` |
| T10 | M | **PASS(补丁)** | `t10-cancel.json` | 确认 `turn/start` 已发生且轮次仍在执行后发 cancel：`{accepted:true}`，随后 `turn/end reason={kind:"aborted",reason:{kind:"user"}}`；历史保留（7 事件），下一轮正常 `completed` |
| T11 | M | **PASS(补丁)** | `t11-question.json`、`screenshots/t11-gui-answer.png` | API 侧：卡片帧 → `/answerer/pending` 同 rpcId → 应答 `accepted:true` → `question/resolved answered` → 轮次 `completed`，答案回显选择。重复/未知 rpcId → `not-pending`；坏信封 → `bad-response`。GUI 侧：API 促发的卡在 GUI 正常渲染，GUI 选 Beta 后 API 读到 `Beta`（双向，见 T19） |
| T12 | M/C | **PASS(补丁，拒绝分支)** | `t12-approval.json` | 隔离 sandbox 触发 `approval/requested`（`toolName:"pwsh"`，原因含 `SetNamedSecurityInfoW … Win32 5`），拒绝 → `approval/resolved rejected`，轮次 `completed`，**`approval-canary.txt` 未产生**。批准分支未执行（需用户明确选择，见 §未测） |
| T13 | M | **PASS(补丁)** | `t13-disconnect.json` | 运行中仅关闭调用方 WS：宿主继续，8 次 HTTP 轮询后 `turn/end`；重连 `/answerer/pending` 为空，历史 20 事件完整含答案；未隐式取消、未重发 |
| T14 | M | **PASS(补丁)** | `t14-unknown.json` | 1 ms 超时制造“已接收但丢响应”：调用方先置 unknown，再从持久历史按 requestId 定位（1 条 user/message）并取到 `UNKNOWN-CHECK`。**重复 requestId 实测被宿主去重**（再提交后仍 1 条 user/message、1 个 turn）——记录为实测事实，不作为插件幂等承诺 |
| T15 | M | **FAIL** | `t15-stream-fixtures.json`、`t15-real-history.json` | 真实宿主 3 轮历史：`hasMore` 恒 `false`，`session.history` 返回全量（首帧即全量快照）；传 `cursor/limit/beforeSeq` 被忽略。**fixture 揭示资源释放缺陷**：`readHistory` 只 `next()` 一次，不 `return()` 也不 abort（`returns:0, done:0`），挂在永不结束的流上会**永久挂起**（3 s 超时实测）；`FollowRegistry.close()` 只删 Map，不结束 iterator（`iteratorReleased:false`）。超一页历史无法验证，因为插件没有分页路径（F2、F3） |
| T16 | M | **PASS(补丁)** | `t16-two-sessions.json` | 两会话 A/B 各自独立 cwd（`t16/a`、`t16/b`）与 canary；A 执行中取消 → `turn/end reason={kind:"aborted",reason:{kind:"user"}}`、无答案；**B 正常完成**（`read` 工具 1 次，答案 `CANARY-B`）；双向交叉检查：A 日志无 B 的 canary/requestId，B 日志无 A 的（无双写串扰）。首次运行因帧过滤不当得到不完整结论，已用持久历史复核并覆盖原证据 |
| T17 | M | **PASS(补丁)** | `t17-state.json`、`t17-after-restart.json` | 重启后静态 Key 仍有效、`/health` 与 `answerer:"remote"` 正常；旧历史 20 事件可读；冷会话续聊答出 `RESTART-CANARY-17`（上下文正确）；冷会话 `sandbox-mode` 返回 200 并生效（**与方案“只 live 会话可用”的假设不同**，实测冷会话可用） |
| T18 | C | **PASS(补丁)** | `t18-state.json`、`t18-after-restart.json` | 运行中 kill 宿主：重启后该轮 `turn/end reason={kind:"interrupted"}`，未自动续跑、未重复副作用（原始 requestId 仍 1 条 user/message）；同会话续聊 `completed`。如实报告为 interrupted |
| T19 | M | **PASS(补丁)** | `t19-same-host.json`、`screenshots/t11-gui-answer.png` | **同一宿主双向互通已用真实 GUI 证明**：GUI 会话列表出现 API 创建的会话（含 title 投影）；GUI 中打开同一 sessionId 看到 API 的 prompt 与回复；GUI 发 `GUI-CANARY-19` → API 读到；API 续聊 `API-CONTINUATION-OK` → GUI 显示。API 促发的提问卡在 GUI 渲染并由 GUI 回答，API 读到 `Beta` |
| T20 | M | **PASS(补丁)** | `t20-resources.json`、`t20-history-leak.json` | 补齐后 125 次 history + 30 次 WS 连接/断开：`answererFrames` 恒 44、`pending` 恒 0、`broadcasts` 恒 0，无常量净增；延迟 8.2→5.5 ms 无退化；宿主 RSS 173→179 MB（辅助趋势）。**注意**：这是 facade 侧可见计数；F2/F3 的 iterator 未释放问题不体现在这些计数里（T15 fixture 已单独证明）。基线无法测此项，因为 history 调用本身全部失败 |
| T21 | M | **FAIL（纯 HTTP 不满足）** | `t21-http-only.json` | 纯 HTTP 可区分运行/结束：`session.list.running` 由 true→false，`session.history` 出现 `turn/end`。**但无法区分“等待用户输入”**：无 WS 时 `/answerer/pending` 只反映**网关已转发**的待答项，未连接 mux 就没有转发，提问期间它仍返回 `{pending:[]}`，且文本与 idle 无法区分。故纯 HTTP 不满足“覆盖运行/等待/结束”的要求 |
| T22 | M | **PASS(补丁)** | `t22-fresh/caller.mjs` | 全新脚本只给 baseUrl + Key + `open-design/deepseek-v4.1-flash`：创建 → 选模型 → 提交 → 取结果 `DOC-CANARY-22` → 续聊仍答出 `DOC-CANARY-22`；cwd 含中文与空格；无需 MCP、无需读源码 |

## 汇总

- **PASS**（原始产物即可）：T03（fake 宿主，不依赖 peer）
- **PASS(补丁)**：T01、T04、T05、T06、T07、T08、T09、T10、T11、T12(拒绝分支)、T13、T14、T16、T17、T18、T19、T20、T22
- **FAIL**：T02（原始产物）、T15（资源释放 + 无分页）、T21(纯 HTTP，见下)
- **NOT_RUN**：T12 批准分支（需用户明确授权 canary 写入）；真实桌面 profile 安装与重启
- **N/A**：无

关闭 FAIL 所需的最小补丁：F1（peer）、F2（`$events/result` 调用形状）、F3（history/follow 释放与 `session/page` 分页）、F6（版本探测）。详见 `acceptance-report.md`。

## 必需项缺口清单

| 缺口 | 影响用例 | 是否阻断“直接安装复用” |
| --- | --- | --- |
| F1 0.2.x Peer 契约 | T02/T04–T14/T16–T19/T22 | **是**（原始产物在本机 0.2.1 完全不能用） |
| F2 `$events/result` 调用形状 | T11/T12 | **是**（问答/审批无法回传） |
| F3 history 只取首帧、无条件释放、未接 `session/page` | T15 | **是**（恢复需求第一版即失败） |
| F5 `session.list` 无分页字段 | T04 | 否（会话数量少时可接受，需写明边界） |
| F6 版本探测回退 `0.0.1` | T02 诊断、兼容性判断 | 否（但会误导运维） |
| F7 卸载残留候选行 | T01 | 否（只产生告警，不重复加载） |
