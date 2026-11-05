# G04 修复报告：GUI 新建/唤醒会话的 mux 跟随

日期：2026-11-05。承接 [final-candidate-report.md](final-candidate-report.md) §4 中唯一失败的 G04。
run-id `20261104-190920`。

## 1. 结论

```text
缺陷：已确认并修复
真实环境复验：通过（纯 GUI 会话从 0 帧 → 25 个 session/event 帧）
回归：G01/G02/G05/G07 全绿；测试 187/187
产物：ohdsh-api-facade-0.2.6-rc.1.tgz，87564 B
     SHA256 924C76B568E3212B6D55C150B88EDC983E8A2F59ABD5FDD6E2A9F023A108EBA2
真实桌面：仍未安装（S4 未做）
```

## 2. 根因

`registry.ensure()` 只在三个位置被调用：

- `session.create` 路由
- `session.prompt` 路由
- mux 握手时遍历一次 `sessions.list()`

**没有任何地方订阅宿主的会话生命周期事件。** 所以 GUI 自己新建或唤醒的会话永远不入 follow 集合，
mux 对它的活动保持沉默。上一轮测得 GUI 活动 0 帧、API 活动 83 帧，就是这个原因。

宿主侧的证据（`dsh-api-session-controller/lib/index.js`）：

```js
ctx.on("session/created", (session) => {
  ctx.emit("api-session/added", this.listState.summaryFor(session));
});
ctx.on("session/disposed", (session) => {
  ctx.emit("api-session/removed", session.id);
});
ctx.on("agent/created", publishAgentAvailability);
ctx.on("agent/disposed", publishAgentAvailability);
```

`agent/created` / `agent/disposed` 的再发布会重新发 `api-session/added`——这是**冷唤醒**路径上
唯一会到达的信号，所以只订阅 `session/created` 是不够的。

## 3. 修法

新增 `subscribeSessionLifecycle()`（`src/index.ts`），订阅五个事件：

| 事件 | 动作 | 覆盖 |
| --- | --- | --- |
| `session/created` | `ensure(id)` | 本进程内新建 |
| `api-session/added` | `ensure(id)` | 新建 + 冷唤醒（controller 的列表侧发布） |
| `agent/created` | 从 `{agent:{session}}` 取 id 后 `ensure` | 会话冷唤醒、Agent 变常驻 |
| `session/disposed` | `close(id)` | 释放，保证之后重建能再次跟随 |
| `api-session/removed` | `close(id)` | 同上（列表侧） |

要点：

- **幂等**：`registry.ensure()` 自己幂等（`entries`/`pending` 双检），所以同一会话的多条事件只产生一条 follow。
- **载荷形状不统一**：`session/created` 传会话对象，`api-session/added` 传 summary 或裸 id，`agent/*` 套在 `agent.session` 里。新增 `sessionIdOf()` 统一接受三种形状——否则会静默漏掉正好那条关键事件。
- **卸载先退订**：teardown 里先清 `disposeLifecycle`，再 dispose registry，避免拆解过程中宿主事件把 follow 重新拉起来。
- **老宿主兼容**：没有这些事件的宿主在 `ctx.on` 处就失败，被 catch 成 debug 日志，继续走原来的 API 路径。
- mux 握手时的一次性 `followAllKnownSessions()` 保留，只负责补齐"连接时已存在"的会话；枚举抛错也不会打断握手。

## 4. 失败反例（先失败后通过）

`test/g04-session-follow.test.mjs`，修复前 **5 失败**，修复后 **6/6 通过**：

1. 宿主创建会话（无任何 API 调用）→ 必须开 follow
2. `api-session/added` 也必须开 follow
3. 一个会话多条事件 → **只开一条** follow（幂等）
4. 卸载后再发事件 → **不得**再开 follow（两条路径都测）
5. 会话 disposed 后再 created → 能重新跟随（不会被卡在"已释放"集合里）
6. store 抛错不能打断生命周期接线

## 5. 真实环境复验

全新 `DSH_HOME` / profile `g`，从上面的 tgz 安装，真实 GUI（Playwright 驱动）。

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| mux 已连，GUI 新建**空**会话 | 0 帧 | 0 帧（**正确**：空会话本就没有事件） |
| mux 已连，GUI **打开**已有会话 | — | 20 帧（projection） |
| mux 已连，GUI 对会话**发 prompt** | 0 帧 | **46 帧，其中 25 个 `session/event`** |

GUI 侧完成的回答 `GUIONLY-AFTERFIX`，API 侧同会话读到同一个 prompt 与答案，锚点带 `seq` 与 `rpcId`。
证据：`evidence/g04-gui-only.json`、`evidence/g04-regression.json`、`evidence/g07-regression.json`。

### 上一轮 G04 结论的一处方法错误（必须记录）

上一轮我用「GUI 新建会话后 mux 收到 0 帧」判定失败。**新建的空会话本身不产生任何事件**，
所以 0 帧在那个场景下是正确结果，不能单独作为缺陷证据。真正的证据是本次的对照：
同一监听器对 API 活动收 83 帧、对 GUI 活动收 0 帧——**活动**才有可比性。

也就是说：缺陷是真实的（`ensure` 确实没被调用），但我上一轮给出的那条具体观察不足以证明它。
本报告用「GUI 真实发 prompt → 25 个 session/event」重新证明，这个证据是站得住的。

## 6. 回归

| 用例 | 结果 |
| --- | --- |
| 单元 + 集成测试 | 187/187（新增 6 条 G04） |
| G01 纯 HTTP | 5/5 |
| G02 应答器状态 | 2/2 |
| G05 会话隔离 | 4/4 |
| G07 分页 / 重复输入 | 5/5 |
| 构建 | `tsc` exit 0 |
| `git diff --check` | 干净 |

G03、G06、G08 未在本轮重跑：它们不经过 `registry.ensure` 的新订阅路径，且上一轮已通过；
但**严格说**它们跑的是旧包，若要做到每个用例都对应最终产物，需要再跑一轮。

## 7. 仍未做

- **真实 desktop 安装（S4）**：未做。需要你在 GUI 里操作插件管理，或用明确授权走 CLI。
- G03 / G06 / G08 在最终包上重跑：未做（见 §6）。
- 审批"批准"分支：未做，未自动批准任何权限。
- 0.1.x 宿主：未回归；新订阅在老宿主上走 catch 降级路径。

## 8. 回退

- 代码：本轮新增 `test/g04-session-follow.test.mjs`；修改 `src/index.ts`（`subscribeSessionLifecycle`、
  `sessionIdOf`、`agentSessionOf`、`followAllKnownSessions`、teardown 退订）。未提交。
- 部署：`dsh plugin --profile <name> remove ohdsh-api-facade`；`cordis.patch.yml` 配置行需手工删。
- 隔离环境：`D:/temp/dsh-http-control/20261104-190920/` 可删。

## 9. 下一步

G04 已闭合，S4 的前置条件（S1–S3 全绿）现已满足。S4 需要你在 GUI 里完成安装动作：

1. 包：`D:/temp/dsh-http-control/20261104-190920/candidate-g04-0.2.6-rc.1.tgz`
2. SHA256：`924C76B568E3212B6D55C150B88EDC983E8A2F59ABD5FDD6E2A9F023A108EBA2`
3. 我会先做只读核对（当前桌面版本/PID/端口/profile）并备份将要改动的配置，再给你具体步骤。
   不会绕过 Electron 的托管限制去改 desktop 配置。
