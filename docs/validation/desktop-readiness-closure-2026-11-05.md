# 真实 desktop 复核的关闭报告

日期：2026-11-05。回应：[desktop-readiness-review-2026-11-05.md](desktop-readiness-review-2026-11-05.md)。
基线提交 `f3166a6`。

## 1. 结论

```text
R1–R5 与 4 项"其他"：全部关闭，均有失败反例 → 修复 → 通过的证据
测试：202/202（原 187 + 新增 15），默认入口现用发现机制，G04/R1/R4 不再漏跑
构建：tsc exit 0；git diff --check 干净（此前 host-bridge.d.ts 尾空格已从源头修掉）
新候选：0.2.6-rc.2，89540 B
       SHA256 687F48AE54F4D87B871E175D1391BBE83849936C2696378A4A32FA21B0A7FDAC
隔离回归：G01/G02/G03/G04/G05/G06/G07/G08 在 rc2 上全部通过
真实 desktop：仍未安装（本轮不进入 S4）
```

复核的判断是对的：187 项通过只说明旧断言成立，不覆盖它点出的故障路径。逐条核实后**全部属实**，我没有发现误报。

## 2. R1：ready 后断流不自动恢复

**复核实测**：mount→ready→结束流→等 1600ms→open 次数仍为 1、`live:false`。

**根因**：`scheduleRecovery()` 只在 `mountRemote()` 的 catch 里调用。ready 成功后 pump 退出只写状态，没人通知 supervisor。

**修法**：`Answerer` 增加 `onRemoteStopped` 回调（`setRemoteStopHandler`），pump 的 `finally` 带 generation 通知；supervisor 只对当前代安排退避重挂，卸载时清空回调。另外把此前对 ready timer 的 `unref()` 去掉——那个 timer 要负责 settle 一个活的 mount promise，unref 会让它永远等不到。

**证据**：`test/r1-answerer-supervision.test.mjs` 用真实 Cordis + 真实插件 + 可结束的假宿主流，驱动「挂载成功 → 主动结束流 → **无需手工第二次 mountRemote** → 观察到第二次 open」。这是复核明确要求、而旧用例没有的形态。

## 3. R2：旧代清理破坏新代

**复核实测**：mount 1 → mount 2 → 第 2 代收到新卡 → 调第 1 代 unmount → `state:stopped`、`pending:0`。

**根因**：`if (this.status.generation === this.generation)` **两侧都是共享可变状态**，等于恒真；且 unmount 遍历整个 `this.pending`。

**修法**：`generation` 在挂载时捕获一次，之后只用局部 `isCurrent()`；每次挂载持有自己的 `owned: Set<string>`，卡创建时登记（`owned.add(rpcId)`）；teardown 只拒绝自己那一代的卡。

**证据**：三条用例——旧 unmount 后新代仍 `live`、旧 unmount 后新卡仍 pending 且仍能用**新 clientId** 回填、旧代晚到的 ready 不能接管状态。旧代 `results.length === 0`。

## 4. R3：开流阶段不受 ready 超时控制

**复核实测**：`readyTimeoutMs=20ms` + openStream 永不返回 → 93ms 后仍 pending。

**根因**：`readyTimer` 在 `await carrier.openStream(...)` **之后**才设；`mountRemote` 也不接 lifetime。

**修法**：timer 在 open **之前**建立并同时 arm；`openStream` 用 `raceAbort()` 与同一 signal 竞争；新增 `MountRemoteOptions.signal`，plugin lifetime 中止会 abort 开流；失败时清理 listener。

**证据**：open 永不返回被 deadline 限时拒绝；lifetime abort 能打断卡在 open 的挂载（不 `hung`）；超时后迟到返回的 source 不会被采纳为 live pump。

## 5. R4：G01 跨会话应答风险

**复核指出的风险**：`entries[0]` 可能答用户别的会话。

**修法**：只接受 `payload.sessionId === 本轮 sessionId` **且** `method === 'question/requested'` **且**问题带字符串 `id` 的卡；发送前再核 `ownedIds.has(rpcId)`，否则**抛错拒绝**；只统计不采用的外部卡数量（`foreignSeen`）。

**真实宿主验证（这条最关键）**：先让会话 X 留一张真实的待答卡，再跑 G01——

```text
foreignSeen: 7            ← 外部卡被看见 7 次
adoptedSession: 本轮会话   ← 一次都没采用
respond: accepted          ← 只答自己的
foreign card still pending: true   ← X 的卡完好未动
```

外部卡至今仍是 pending，说明它从未被回答过。

## 6. R5：bundle 默认不是"没有入口"

**复核属实且比描述更严重**：`cordis.patch.yml` 只 insert 一行、不带 config，于是生效的是 schema 默认 `enabled:true / apiKeys:[] / allowKeyProvision:true`——**装完即启用，且首次发钥通道敞开**。

**修法**：bundle 改为 fail-closed：`enabled:false`、`allowKeyProvision:false`、`allowFullAccess:false`、`exposeErrors:false`，并在文件里写明分阶段启用方式。

**真实宿主验证（隔离 profile，仅 bundle 默认值）**：

| 阶段 | health | POST /key |
| --- | --- | --- |
| 装完、未配置 | `status:disabled` `enabled:false` `apiKeySet:false` | **503** `service_disabled` |
| 配置 key 并启用 | `status:ok` `enabled:true` `apiKeySet:true` | **403** `key_already_provisioned` |

这满足复核要求的「配置完成前保持禁用、关闭 bootstrap，配置 Key 后才启用」。

## 7. 其他四项

| 项 | 修法 | 证据 |
| --- | --- | --- |
| 默认测试漏 G04 | `test` 脚本改为 `node --test "test/*.test.mjs"`（发现机制），不再手写清单 | 202 项，含 g04/r1/r4 |
| CI smoke 会误 SKIP | smoke 同时接受 `DSH_GATEWAY_BASE`/`DSH_AGW_BASE`；workflow 统一为前者并补 `DSH_GATEWAY_KEY`；**已配置但不可达 → exit 1**，不准降为 SKIP | 不可达 exit=1、未配置 exit=0（两种都实测） |
| G05 只测完成后取消 | A 用长任务，先确认 `turn/start` 无 `turn/end`，**在运行中**取消；B 并发跑完 | `sawAStart:true`、`turnEndKinds:["aborted"]`、B 不受影响 |
| 最终包缺项 | 在 rc2 上重跑全部 G 用例 | 见 §8 |
| 提交检查未通过 | 尾空格根因是**带成员注释的联合类型**与**构造参数上的 JSDoc** 被 `tsc` 内联；三处都从源头改成块注释 | 全仓 `[ \t]+$` 为 0，`git diff --check` 干净 |

顺带修正了一处我自己的假象：R5 的修法一开始让 `transport` 成员重复，是我脚本误加，已回退到原本的 6 个成员。

## 8. rc2 隔离回归（全新 profile，仅从 tgz 安装）

| 用例 | 结果 | 关键读数 |
| --- | --- | --- |
| G01 纯 HTTP | 6/6 | 含新增 `no foreign card was adopted` |
| G01 + 外部卡干扰 | 6/6 | `foreignSeen:7`，只答自己的 |
| G02 应答器状态 | 2/2 | `live`、generation 1 |
| G03 GUI 双向 | 通过 | API 会话出现在 GUI；GUI 输入被 API 读到（seq + rpcId） |
| G04 GUI 新会话跟随 | 通过 | 纯 GUI 活动 **21 个 session/event 帧** |
| G05 运行中取消 | 7/7 | `aborted` + B 完好 + A 可续聊 |
| G06 重启中断 | 通过 | `turn-interrupted`、无答案泄漏、续聊正常 |
| G07 分页/重复输入 | 5/5 | 5 页覆盖到 `throughSeq:35`、同文两条保留为 2 锚点 |
| G08 路由生命周期 | 通过 | 放弃读取 69ms 返回、未取消轮次、12/12 读取 |

## 9. 仍未做

- **真实 desktop 安装（S4）**：未做。等你决定走 GUI。
- **R1 在真实宿主上的中断注入**：未做。需要改宿主内部才能强杀 `$events`，我不动宿主代码；R1 的证据是插件层集成测试（真实插件 + 真实 Cordis + 可控宿主流），比真实宿主更可控地证明了「流断后自动重挂」。
- **审批"批准"分支**：未做。
- **0.1.x 宿主**：未回归。

## 10. 待你决定

1. 是否提交本轮（21 个文件改动，未 commit）。
2. 是否进入 S4：包在 `D:/temp/dsh-http-control/20261104-190920/rc2/ohdsh-api-facade-0.2.6-rc.2.tgz`，
   `SHA256 687F48AE…B0A7FDAC`。装完会是**禁用**状态，需要在 profile patch 里配 key 并启用——
   这一步我可以写，但要你确认后才动你的 profile。
