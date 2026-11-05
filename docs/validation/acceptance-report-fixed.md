# 修复后验收报告（候选包 × DSH 0.2.1-rc.5 × 隔离宿主）

日期：2026-11-04。执行者：DeepSeek Harness。
配套：[report-corrections.md](report-corrections.md)（原结论勘误）、[fix-progress.md](fix-progress.md)（分批实现与回退）、[http-control-api.md](http-control-api.md)（调用契约）、[requirements-matrix.md](requirements-matrix.md)（原始需求矩阵）。

## 1. 总体结论

```text
总体结论：部分满足 —— 基础与恢复能力已修好并从 tgz 验证；真实 desktop 仍未验收
候选产物：ohdsh-api-facade-0.2.5.tgz，75017 B，
          SHA256 7020CB8A22C36EA2D1770DD5818036612108FB6747BA2C62147C077F07FCE56C
源码基线：fork 15faa6f3 + 本轮 B1–B5 改动（未提交）
宿主版本：DSH 0.2.1-rc.5（/health.hostVersion = {known:true, source:"dsh-package"}）
测试宿主：全新 DSH_HOME + 全新 profile "cand"，端口 34111，仅从 tgz 安装
HTTP+WS 主路径：通过（真实模型、工具、问答、审批拒绝、取消、分页）
纯 HTTP 路径：通过（含等待态发现与纯 HTTP 应答）——修正上一轮 FAIL
桌面同宿主：隔离宿主 GUI 未在本轮重跑；真实 desktop profile 未安装 → 未测
必需项：通过 19，失败 0，未测 3（T16 重跑、T18 重跑、真实桌面）
建议：可以进入“真实 desktop 安装验收”，不要跳过该步直接宣布交付
```

“可用”的分层（本报告严格区分）：

- **基础调用恢复**：B1 完成，已在真实宿主验证。
- **稳定使用候选**：B1+B2+B3 完成，已在真实宿主验证。
- **满足原需求**：还需 B6 的真实 desktop 同宿主验证。**本轮未达成这一步。**

## 2. 产物与安装证据

| 项 | 值 |
| --- | --- |
| 候选包 | `ohdsh-api-facade-0.2.5.tgz`，75017 B，SHA256 `7020CB8A…FCE56C`（与安装到 profile 的文件同哈希） |
| 打包内容 | `lib/*.js`（10）、`lib/types/*.d.ts`（10）、`cordis.patch.yml`、`README*.md`、`LICENSE`、`openapi.yaml` |
| 安装命令 | `dsh plugin --profile cand add <tgz>` |
| 安装后核验 | `lib/index.js` 含 `host-bridge`/`history-paging`，**不含**实验期手写 `ownerPeer` 补丁 |
| 隔离环境 | `D:/temp/dsh-http-control/20261104-180728/isolated/home-candidate`，未复用上一轮 `node_modules` |
| 模型 | `open-design/deepseek-v4.1-flash`（凭据仍由 DSH 管理，只复制 ref） |

## 3. 按产物 × 宿主 × 子场景分列

### 3.1 基线包（未修复的 0.2.5，`15faa6f3` 构建）× DSH 0.2.1 × 隔离宿主

| 子场景 | 结果 | 证据 |
| --- | --- | --- |
| 健康/鉴权/白名单/信封/mux | 通过 | `20261104-150055/evidence/t02-t03-baseline-probe.json` |
| 任何宿主业务调用（list/create/prompt/models/selectModel/cancel/history） | **全部失败** `gateway/internal: Cannot read properties of undefined (reading 'signal')` | 同上 |
| 问答/审批卡片 | 不可用（`answerer:"fallback"`） | `t02-health-initial.json` |

**这是本轮修复的对象，未被本轮结果覆盖或隐藏。**

### 3.2 候选包（本轮修复）× DSH 0.2.1 × 隔离 web 宿主（34111）

| 子场景 | 结果 | 证据 | 关键读点 |
| --- | --- | --- | --- |
| 健康与版本 | **通过** | `cand-probe.json` | `dshVersion:"0.2.1-rc.5"`、`hostVersion.known:true/source:"dsh-package"`、`capabilities.assistantStream:true` |
| 鉴权（无钥/错钥 401；Bearer 可用） | 通过 | `cand-probe.json` | 未授权不触达宿主 |
| 白名单（`credentials.set` 403，0 宿主调用） | 通过 | `cand-probe.json` | fake 宿主计量见 `20261104-150055/evidence/t03-fake-host.json` |
| 创建会话（中文+空格路径） | **通过** | `cand-chain-dedup.json` | `create.ok:true`，cwd 原样往返 |
| 模型目录/选模型/无效组合拒绝 | **通过** | 同上 | `routable:true`；无效组合 `session/model-unavailable` |
| 提交任务 → 关联 → 取结果（含工具） | **通过** | 同上 | `correlated: ok/completed`，答案 `DEDUP-FILE-OK`，`tools:["read"]` |
| 同会话续聊保上下文 | **通过** | 同上 | 第二个 requestId 也关联到 `ok`，答案同 token |
| 直播 typing chunks | **通过** | 同上 | 70 个 `assistant/chunk`，小数 seq `16.5/16.666…` |
| 历史分页（真实宿主） | **通过** | `cand-paging.json` | `limit=2` 首 页 `hasMore:true`；6 页 37 seq，覆盖 0→44，无重复无缺口；`throughSeq` 恒 44 |
| 坏游标/跨会话游标 | **通过（拒绝）** | 同上 | 400 `bad_cursor`/`cursor-malformed` |
| 问答卡（API 侧） | **通过** | `cand-question.json` | 卡片→pending→应答→`completed`，答案 `Beta`，`delivered:1` |
| 审批（拒绝分支） | **通过** | `cand-approval.json` | `approval/requested` → 拒绝 → `completed`；**`approval-canary.txt` 未创建** |
| 取消运行中任务 | **通过** | `cand-cancel.json` | `aborted/user`；关联器正确判为非成功；随后续聊 `AFTER-CANCEL` |
| 纯 HTTP 等待态 + 应答 | **通过** | `cand-http-only.json` | 不建 mux：`pending=1`（3.4 s 起）、`running:true`、关联 `pending`；仅 HTTP 作答 → `completed`/`Beta`/`delivered:1` |
| 会话列表 | 通过（无分页） | `cand-probe.json` | 完整可见集合 |

### 3.3 未测（不记通过）

| 项 | 原因 |
| --- | --- |
| 真实 `desktop` profile 安装 / 重启 | 桌面 shell 拒绝 CLI 管理 `desktop`；需用户经 GUI 或明确授权 CLI |
| 隔离 GUI 双向互通（T19 重跑） | 本轮未打开浏览器；上一轮在旧构建上已验证过（`20261104-150055/evidence/screenshots/t11-gui-answer.png`），但**不能**直接当作候选包结论 |
| WS 已连接后 GUI 新建会话的自动跟随 | 未验证 |
| T16 双会话隔离 / T18 运行中重启 | 本轮未重跑；沿用上一轮单次观察，置信度已降 |
| 审批“批准”分支 | 需用户明确授权写 canary；未自动批准 |
| 0.1.x 宿主回归 | 无真实老宿主；仅有 peer-less 分支单测 |

## 4. 旧失败的关闭证据

| 原缺陷 | 关闭依据 | 仍需注意 |
| --- | --- | --- |
| F1 Peer 缺失（业务全失败） | `src/host-bridge.ts` + `test/host-bridge.test.mjs`（13）+ 真实宿主 `cand-probe.json` 全绿 | 老宿主走 peer-less 分支，未在真实 0.1.x 验证 |
| F2 `$events/result` 调用形状 | `sendEventResult` 按 `fetch(request, peer)`；`cand-question.json`/`cand-approval.json` 的 `delivered` 计数 | 原“Invalid URL 是根因”已勘误（C1） |
| F2b 假确认 | `test/answerer.test.mjs` 两条：投递失败 → `delivery-failed`，不报 `answered`/`allowed-once` | — |
| F3 历史只有首帧/无分页 | `src/history-paging.ts` + `test/history-paging.test.mjs`（13）+ 真实 6 页走查 | 老宿主 501 `paging_unsupported` |
| F3b 流不释放 | `test/lifecycle.test.mjs`（17）：三类挂起均有界退出，`return()` 计数为 1 | 用 fixture 证明，不是靠累计计数 |
| F6 版本回退 0.0.1 | `probeHostDshVersion()` + 真实 `/health` | 影响功能：旧值会关掉直播 chunks，本轮已恢复 |
| O3 重复用户消息 | `translateRecords` 去重 + `test/proxy.test.mjs` 三条 | 一条 prompt 从 2 条事件回到 1 条 |
| F5 列表分页 | 不实现；文档写明“完整可见、无分页” | 不再作为隐患 |
| 错误码 | 413/408/502/503 分离 | 旧版 `upstream_unreachable` 不再误用于超限 |
| 换行噪音 | `.gitattributes` 精确归一 + `git ls-files --eol` 全 `i/lf` | 只归一常见类型，未做全库 renormalize |

## 5. 纯 HTTP 与 HTTP+WS 两条结论

- **HTTP+WS（主路径）**：通过。实时增量（`assistant/chunk`、`session/projection`）只在 WS；终态与答案以持久 `turn/end` + `assistant/message` 为准。
- **纯 HTTP**：通过。可判运行/等待/结束，可发现待答项并完成应答。**但**：无实时增量；长任务需轮询；大历史必须用分页（§4.1）否则只能拿到一页。

两条结论始终单列，互不替代。

## 6. 复现方式

```powershell
# 1) 构建与测试
pnpm install --frozen-lockfile
pnpm build
npm test                 # 152 tests

# 2) 打包（得到候选 tgz）
npm pack --ignore-scripts

# 3) 全新隔离宿主（不要复用实验 node_modules）
$env:DSH_HOME = 'D:/temp/dsh-http-control/<run-id>/isolated/home-candidate'
dsh plugin --profile cand add ./ohdsh-api-facade-0.2.5.tgz
dsh --profile cand --no-open --port 34111 --host 127.0.0.1

# 4) 验收脚本（本轮 runner）
node D:/temp/dsh-http-control/<run-id>/runner/run-candidate-chain.mjs   <base> <keyFile> <out> <cwd> <tag>
node D:/temp/dsh-http-control/<run-id>/runner/run-candidate-cases.mjs   <base> <keyFile> <out> <cwd> paging|question|approval|cancel
node D:/temp/dsh-http-control/<run-id>/runner/run-http-only.mjs         <base> <keyFile> <out> <cwd>
```

Probe 失败必须非零退出：本轮的 runner 在断言不满足时 `throw`（非 0 退出），不“打印 JSON 后退出 0”。

## 7. 阻碍“满足原需求”的剩余项

1. **真实 desktop profile**：安装（GUI 插件管理器或授权 CLI）、重启、验证 Key 仍有效、历史可读、冷会话续聊。
2. **同一真实桌面的双向互通**：GUI 建会话 → API 看见；API 提交 → GUI 可见；GUI 回答 API 促发的提问。
3. **WS 已连接后 GUI 新建会话的自动跟随**（增量可见性）。
4. 建议补一次 T16/T18 的候选包重跑，把上一轮的单次观察升级为可复现证据。

在上述完成前，结论保持“**部分满足**”：可以在隔离宿主上放心使用，但**不能**声称已完成桌面交付验收。

## 8. 本轮实际改动

- 源码：新增 `src/host-bridge.ts`、`src/history-paging.ts`；修改 `src/index.ts`、`src/adapter.ts`、`src/streams.ts`、`src/answerer.ts`。
- 测试：新增 4 个文件、修改 3 个；总数 88 → **152**。
- 工具：新增 `scripts/validation/lib/{correlate,tracked-stream}.mjs`。
- 配置：`package.json`（test 脚本）、`.gitattributes`（EOL 归一）。
- 产物：`lib/` 由 `tsc` 重新生成。
- 文档：本文件、`report-corrections.md`、`fix-progress.md`、更新后的 `http-control-api.md`。

**未做**：没有 `git commit`、`git push`、npm publish；没有改用户 `~/.dsh` 配置；没有操作 `dfcserver`/`inner`/`tgkw-linux`；没有自动批准任何权限请求；没有在承载本任务的宿主上重启。
