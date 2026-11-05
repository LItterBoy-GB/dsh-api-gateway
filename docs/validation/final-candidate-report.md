# 最终候选报告（S1–S3）

日期：2026-11-04。依据：`next-stage-plan.md`。本轮 run-id `20261104-190920`（`D:/temp/dsh-http-control/20261104-190920/`）。

**范围声明：本轮只执行 S1–S3，未安装真实 desktop（S4）。** 因此**不能**宣称满足全部原需求。

## 1. 一句话结论

```text
S1 收尾项：5 项已修 + 3 项补充项已修，全部先有失败反例
S2 产物：ohdsh-api-facade-0.2.6-rc.1.tgz，85821 B
        SHA256 8A8521159649C943E5C86CDCDA2BDADBAF8C7073FFBD99A3BC3290159757D73C
S3 隔离回归：G01/G02/G03/G05/G06/G07/G08 通过；G04 失败（真缺口，未修）
测试：181/181；构建 exit 0；git diff --check 干净
真实桌面：未安装、未验收
```

## 2. S1：反例关闭情况

每项都**先写失败反例**，确认失败，再改代码，最后复跑。

| 编号 | 反例文件 | 修复前 | 修复后 | 结论 |
| --- | --- | --- | --- | --- |
| N01 history 路由无 deadline | `test/n01-history-route.test.mjs` | 4 失败 | 6/6 通过 | 已关闭 |
| N02 answerer 假 ready / 无恢复 | `test/n02-answerer-recovery.test.mjs` | 6 失败 | 6/6 通过 | 已关闭 |
| N03 未知终态误报成功 | `test/s1-counterexamples.test.mjs` | 2 失败 | 通过 | 已关闭 |
| N04 游标负值被接受 | `test/s1-counterexamples.test.mjs` | 3 失败 | 通过 | 已关闭 |
| N05 同文不同 ID 被误删 | `test/s1-counterexamples.test.mjs` | 1 失败 | 通过 | 已关闭 |
| 分页错误分类 | `test/s1-classification.test.mjs` | 2 失败 | 6/6 通过 | 已关闭 |
| Peer 晚就绪 | 同上 | 1 失败 | 通过 | 已关闭 |

### N01 的实际细节

路由确实**没有**把 signal 传给 `readHistory`。修复后由 `requestScope()` 合成三路信号（deadline `historyTimeoutMs` / 客户端断开 / 插件 lifetime），并额外修掉一个计划未点出的第二缺口：**开流阶段无界**——`readHistory` 原先直接 `await streamer.stream()`，宿主接受请求但永不 resolve 时会挂死。现在开流与首帧都同取消竞争，且**迟到返回的流会被释放**（`releaseUnobserved`），不会留在宿主里。读取 history **不调用** `session.cancel`，已有断言。

### N02 的实际细节

`mountRemote` 原先在流对象一拿到就返回，宿主还没发 `ready`；pump 死亡只写日志。现在：只有收到 `ready` 才算挂载成功（有 deadline），状态经 `remoteStatus()` 暴露（`connecting`/`live`/`stopped`/`unavailable` + `generation` + `reason`），`/health` 增加 `answererRemote` / `answererLive`；按 1s/5s/15s 退避重挂，代次隔离防止旧 pump 覆盖新状态，卸载后不再重连。**挂载失败绝不会再把 `answerer` 标成 `remote`。**

### N03/N04/N05

- N03：改为**白名单** `kind === 'completed'`。原先是否定表，任何未知词汇（`future-failure`、`cancelled`、`timeout`…）都被当成成功。
- N04：`throughSeq` 只允许 `>=0` 或空会话哨兵 `-1`；`beforeSeq` 只允许非负；`(-1,-1)` 必须成对；新增 `cursor-out-of-range`。
- N05：**只按消息 ID 去重**，删除按内容签名匹配。内容相同不代表同一条输入。代价已写在代码注释里：id 缺失时会多出一条重复，而不是删掉真实消息。

### 计划未列、本轮另外修掉的

1. **业务错误码被吞**：两处 `session.*` 错误处理只读 `error.code`，而宿主码在 `detail.code`，导致 `unknown-session`/`forbidden` 全被折叠成 `gateway/internal`。已加 `businessCode()`。
2. **`git diff --check` 的真实根因**：`lib/types/adapter.d.ts` 的尾随空格来自**源码**——带成员注释的联合类型会被 `tsc` 输出成 `export type X = ` 后换行。已在源头改成单行联合 + 块注释，**没有手改 lib 声明**。
3. 另两处 EOF 空行与一处行尾空格（`||` 折行）同样在源头修掉。

## 3. S2：产物与源码身份

| 项 | 值 |
| --- | --- |
| 包 | `ohdsh-api-facade-0.2.6-rc.1.tgz` |
| 大小 | 85821 B |
| SHA256 | `8A8521159649C943E5C86CDCDA2BDADBAF8C7073FFBD99A3BC3290159757D73C` |
| 内容 | 26 文件：10 个 `lib/*.js`、10 个 `lib/types/*.d.ts`、`cordis.patch.yml`、2 个 README、LICENSE、`openapi.yaml`、`package.json` |
| 源码 | fork `15faa6f3` + 本轮 S1 改动（未提交） |
| 构建 | `tsc -p tsconfig.json`，exit 0；src→lib 与声明均已重建且比源码新 |
| 复现性 | 连续两次 `npm pack` 得到**相同 SHA256**（`candidate-*.tgz` 与 `candidate-final-*.tgz` 一致） |
| 旧包 | `20261104-180728/candidate-final.tgz`（0.2.5，`7020CB8A…`）保留未动 |

### 验收入口已进仓库

- `pnpm smoke` → `scripts/validation/smoke.mjs`：**此前 CI 引用了 `pnpm smoke` 但脚本不存在**（会静默跳过）。现已实现，显式读 `DSH_GATEWAY_BASE`/`DSH_GATEWAY_KEY`，不打印 Key，无配置时 SKIP 且 exit 0，**有配置但失败时 exit 1**（已实测两种退出码）。
- `scripts/validation/acceptance.mjs`：G01/G02/G05/G07 的真实回归入口，`DSH_ACCEPT_CASES` 选择用例，需 GUI 的 G03/G04 和需重启的 G06 报 `REQUIRES-OPERATOR` 而**不**静默算通过。
- `scripts/validation/lib/correlate.mjs`：已随仓库提供，不再只存在于 `D:/temp`。

### 文档

`README.zh.md`、`README.md`、`openapi.yaml` 已同步：history 分页契约、`historyTimeoutMs`、业务错误码透传、`delivery-failed` 语义、`answererRemote`/`answererLive`、纯 HTTP 可用 + 实时增量仍需 WS。README 的支持矩阵新增 `0.2.1-rc.5` 实测行，并**明确写出 0.1.x 走廊未被 0.2.6-rc.1 重新实测**——旧行不能被当成本产物的结论。

## 4. S3：G01–G08

全新 `DSH_HOME` + 全新 profile `g`，**只**从上面的 tgz 安装（`installed version=0.2.6-rc.1`，未沿用手改 `node_modules`）。

| 用例 | 结果 | 证据 | 关键读数 |
| --- | --- | --- | --- |
| G01 纯 HTTP | **PASS** 5/5 | `evidence/g01.json` | 未开 mux：pending 可见、`running:true`、仅 HTTP 作答 → `completed`/`Beta`、`delivered:1` |
| G02 应答流状态 | **PASS** 2/2 | `evidence/g02.json` | `answererLive:true`、`state:live`、`mode` 与 `live` 一致 |
| G03 GUI 双向 | **PASS** | `evidence/g03.json` + 截图 | API 会话出现在 GUI；GUI 输入 `GUI-SIDE-OK` 被 GUI 回答且 API 读到；GUI 锚点有 seq 与 rpcId |
| G04 GUI 新会话跟随 | **FAIL** | `evidence/g04.json` | mux 已连（101），GUI 新建会话期间收到 **0 帧**；同一监听器在 API 活动下收到 **83 帧** |
| G05 会话隔离 | **PASS** 4/4 | `evidence/g05.json` | A/B 答案不串；取消 A 后 B 完好；A 仍可续聊 |
| G06 运行中重启 | **PASS** | `evidence/g06.json` | `status:unknown`、`reason:turn-interrupted`、答案未泄漏、续聊 `G06-CONTINUATION-OK` |
| G07 分页/重复输入 | **PASS** 5/5 | `evidence/g07.json` | `limit=2` 截断、5 页覆盖到 `throughSeq=35`、3/3 轮可关联、**同文两条 prompt 保留为 2 个锚点**、坏游标 400 |
| G08 路由生命周期 | **PASS** | `evidence/g08.json` | 放弃的读取 63ms 返回、**未取消该轮**、连打 12 次全成功且无泄漏 |

### G06 第一次是无效实验（必须记录）

第一次我让模型“1 到 100 逐条解说”，它在 11:41:21 就完成，而我在 11:41:41 才重启——**该轮从未被中断**，报告 `completed` 是正确的。改成提交后立即 kill，才拿到真实的 `interrupted`。第一次的结论作废。

### G04 是真实缺口，不是监听器问题

先证明监听通道本身正常：API 触发活动时同一监听器收到 83 帧（含 `session/event` 与 `session/projection`）。再在 mux 已连接的前提下只由 GUI 新建会话，收到 0 帧。定位：`registry.ensure()` 只在 `session.create` / `session.prompt` / mux 握手路径被调用，**没有任何订阅监听“宿主侧新建/唤醒会话”**，所以 GUI 建的会话永远不会被 follow。

**按计划这次不实施修复**（S3 是回归阶段；修复需新增订阅并设计卸载释放），已在 G04 证据里写清诊断与所需改动。

## 5. 未测 / 未做

| 项 | 状态 |
| --- | --- |
| 真实 desktop 安装验收（S4） | **未做**。需要 GUI 插件管理入口；本轮未触碰你的桌面 profile |
| 真实桌面上的 GUI 双向与重启 | 未做（S4 内容） |
| 审批"批准"分支 | 未做。本轮 G 系列只测拒绝，未自动批准任何权限请求 |
| 0.1.x 宿主回归 | 未做。只有 peer-less 分支单测 |
| G04 修复 | **未做**，仅定位 |

## 6. 未要求也未执行

没有 `git commit`、`git push`、npm publish；没有操作 `dfcserver`/`inner`/`tgkw-linux`；没有改用户 `~/.dsh` 配置；没有在承载本任务的宿主上重启；隔离宿主（34121）已停，你的桌面宿主（PID 53144，端口 49697）全程未动。

## 7. 回退

本轮改动**未提交**，且已在上轮工作之上。安全回退只回退本轮：

- 快照：`D:/temp/dsh-http-control/20261104-190920/snapshots/pre-s1-tracked.patch`（本轮开始前的已跟踪改动）+ `pre-s1-untracked.txt`（文件清单）+ `tree/`（未跟踪文件副本）。
- 只撤本轮新增：删除 `test/n01-history-route.test.mjs`、`test/n02-answerer-recovery.test.mjs`、`test/s1-counterexamples.test.mjs`、`test/s1-classification.test.mjs`、`scripts/validation/smoke.mjs`、`scripts/validation/acceptance.mjs`。
- 只撤本轮修改：`git checkout -- src .gitattributes package.json` 后再按需恢复上轮快照——**不要**用早先报告里那条会清掉前几轮成果的整段 `git checkout`。
- 部署回退：`dsh plugin --profile <name> remove ohdsh-api-facade`；注意 `cordis.patch.yml` 里的配置行会残留，需手工删（配置是用户的，插件不自删）。
- 隔离环境：`D:/temp/dsh-http-control/20261104-190920/` 整体可删。

## 8. 下一步建议

1. 先修 G04（宿主侧会话创建/唤醒的订阅），否则真实桌面里“GUI 新建会话 → API 立刻可见”会失败。
2. 修完在隔离宿主复跑 G04，再进 S4。
3. S4 需要你在 GUI 里点几下（插件管理 → 添加本地 tgz），我提供绝对路径、hash、备份与回退步骤；我不会绕过 Electron 的托管限制去改 desktop 配置。
