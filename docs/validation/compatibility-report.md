# 兼容性报告：ohdsh-api-facade 0.2.5 在 DSH 0.2.1-rc.5 上的实测

日期：2026-11-04（Asia/Shanghai）。执行者：DeepSeek Harness。

**这是兼容性实测报告，不是“可直接交付”结论。** 本轮完成了 E0–E3 与隔离宿主的 E4 等价验证；真实桌面 profile（`desktop`）**未安装本插件**，因此“桌面同宿主”一项以隔离宿主 GUI 双向互通为证据，真实桌面仍记未测。

## 1. 测试基线

| 项 | 值 |
| --- | --- |
| fork 仓库 | `H:/GitHub/dsh-api-gateway`，remote `LItterBoy-GB/dsh-api-gateway` |
| fork SHA | `15faa6f3f022549549db70534707abbad6cbd4dd`（工作区仅多出 `docs/` 未跟踪） |
| 包版本 | `ohdsh-api-facade@0.2.5` |
| 产物 tarball | `ohdsh-api-facade-0.2.5.tgz`，56939 B，SHA256 `E52561A08C9D5A7A309A52E892C484CACF15D31B4BA33F624D9E92361E4A3F99` |
| OS | Windows 10.0.19045 x64 |
| 桌面外壳版本 | 44.7.0（Electron 外壳，**不等于** DSH 核心版本） |
| DSH 核心版本 | `0.2.1-rc.5`（`@deepseek-ai/dsh`、`dsh-base`、`dsh-api-gateway`、`dsh-api-session-controller` 等同钉） |
| 关键运行时依赖 | `@deepseek-ai/cordis@4.0.5`、`schemastery@3.18.5`、Node 24.21.0（桌面内置）/ 22.22.2（PATH） |
| 测试用 Node | 22.22.2（PATH）与 24.21.0（桌面内置 runtime） |
| pnpm | PATH `11.7.0`；CI 基线 `pnpm@9.15.9` 经 `npm exec --package=pnpm@9.15.9` 隔离使用 |
| 本轮 run-id | `20261104-150055`，全部临时数据在 `D:/temp/dsh-http-control/20261104-150055/` |

### 1.1 宿主加载链（实测）

- CLI 入口：`<install>/resources/app.asar` 内 `/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`（`dsh` bin）。
- 桌面宿主进程：`DeepSeek Harness.exe`（Electron），实际 HTTP 监听 `127.0.0.1:49697`，由进程 53144 持有。
- 桌面 shell 只允许 Electron 管理 `desktop` profile：`dsh --profile desktop --dump-config` → `error: profile "desktop" is managed exclusively by the Electron application`。这是宿主的刻意限制，不是插件问题。
- `desktop` profile 组合：`cordis.yml`（空根）+ `package.json` 的 `dsh.profile.bundles`（`@deepseek-ai/dsh-base`、`dsh-web-app`、`dsh-frpc-remote`、`dsh-mermaid`、`dshmarket`、三个 experimental bundle）+ `cordis.patch.yml` 用户层。`patchReload: live`。
- `web` profile 组合（`--dump-config` 成功，1292 行）含 `webServer`、`typert-gateway`、`session`、`connection`、`api-remotes` 等 200+ 条目；这是隔离宿主使用的模板。
- 隔离宿主：把 app.asar 的 `/dsh` 子树（15605 个 asar 内文件 + 1583 个 `app.asar.unpacked` 原生文件，共 17188 文件 / 405.7 MB）解包到 `D:/temp/.../isolated/dsh-runtime`，用桌面自带 `node.exe`（24.21.0）驱动，`DSH_HOME` 指向 `D:/temp/.../isolated/home`，profile 名 `itest`，端口 34101。

## 2. 目标宿主真实 Remote 描述符（实测提取）

从 `<runtime>/node_modules/@deepseek-ai/*/lib/typert.host.js` 导入 `TYPERT.invocations` 得到 71 个可调用端点，命名空间：

```
account(11), job(3), remoteAccess(1), fileReferences(1), session(19),
skills(1), credentials(3), settings(5), terminal(8), directoryPicker(3),
workspace(11), workspaceFiles(5)
```

`session/*` 是插件的主路径（参数形状为 strict codec，`additionalProperties:false`）：

| 方法 | 参数 |
| --- | --- |
| `session/list` | `_request={cursor?:string}` |
| `session/create` | `request={workspaceId?,cwd?,sessionId?,agentPreset?}` |
| `session/prompt` | `request={requestId,sessionId,mode:'queue'|'steer',content[],clientTimeZone?}` |
| `session/cancel` | `request={sessionId}` |
| `session/follow` | `request={address, assistantStream?, maxMessages?, turnWindow?}`（**stream**） |
| `session/control` | 无参数（**stream**，host-wide projections） |
| `session/modelCatalog` | 无参数 |
| `session/selectModel` | `request={sessionId,provider,model,reasoningEffort?}` |
| `session/page` | `request={address, throughSeq, beforeSeq?, maxMessages?, turnWindow?}` |
| `session/projections` | `request={sessionId}` |
| `session/rename` / `fork` / `updateQueue` / `attachment` | 与 facade 映射一致 |

**关键结论**：0.2.1 里有真实分页端点 `session/page`（`throughSeq` / `beforeSeq` / `hasMore`），而 facade 的 `session.history` 只用 `session/follow` 首帧，**未接通 `session/page`**。

### 2.1 0.2.1 的 Peer 契约（本轮最重要的兼容性发现）

`dsh-api-gateway@0.2.1-rc.5` 的 `invoke()` / `stream()` / `wireStream.open()` 都先执行：

```js
assertPeerLive(request.peer, endpoint)   // 读 peer.signal.aborted
```

即 **每个调用必须携带一个 live Peer**，Peer 由 `connection.createPeer({principal:{kind:'owner'},interactions:'answer'})` 提供（宿主自己的 `browserPeer` 即此形状）。`$events/result` 还要求 `peer.principal.kind === 'owner'` 且 `peer.interactions === 'answer'`。

facade 0.2.5 的 `GatewayInvoker.invoke(request)` 只传 `{namespace,method,args,signal}`，**没有 peer**，因此在本机 0.2.1 宿主上每一个宿主调用都失败：

```
{"type":"server-response","rpcId":"…","result":{"ok":false,
 "error":{"code":"gateway/internal",
          "message":"Cannot read properties of undefined (reading 'signal')"}}}
```

同一原因让 answerer 的远程事件客户端挂载失败，`/health` 退化为 `answerer:"fallback"` 并报 `answererError:"Cannot read properties of undefined (reading 'signal')"`。

peerDependencies 声明的是 `^0.1.2-rc.1 || ^0.2.0-0`，semver 上覆盖 0.2.1-rc.5，但 **API 形状已漂移**——这正是方案 §2 警告“peer 范围不代表兼容”的实例。

## 3. 最小补丁验证（仅在隔离安装内做实验，未改仓库）

为了判断“部分满足”还是“不满足”，在隔离安装的 `lib/index.js` 上施加了 6 处最小改动并重跑全流程。补丁脚本：`D:/temp/dsh-http-control/experiment-peer-patch.mjs`，修改前后文件留档在 `evidence/facade-index.js.orig` 与 `evidence/facade-index.patched.js`。

1. 新增惰性 `ownerPeer()`：`connection.createPeer({principal:{kind:'owner'},interactions:'answer'})`，每插件生命周期一个。
2. unary：`invokeRemote({invoke:(r)=>gateway.invoke({...r,peer:ownerPeer()})}, …)`（`invokeRemote` 本身签名不变，避免改公开面）。
3. follow/control streamer：`gateway.stream({...request, peer: ownerPeer()})`。
4. `session.history` 的 follow 流：同上包装。
5. `$events` wire stream：duplex(arity-5) 槽位传 `ownerPeer()`。
6. `$events/result`：`sharedFetch.fetch(new Request(new URL('/api/$events/result','http://ohdsh-internal'), …), ownerPeer())`
   —— **两个坑**：`createSharedFetchHandler().fetch` 签名是 `(request, peer)`（peer 在第二参数，不是第一）；`Request` 还必须用绝对 URL，否则 handler 内 `new URL(request.url)` 抛 `Invalid URL`。任一错误都会让提问回答永远无法回传宿主（本轮先遇到 `Invalid URL`，`resultCalls=1, resultOk=0`，修正后才 `resultOk=1`）。

补丁后：unary 恢复、模型目录恢复、问答/审批卡片与回传恢复（`answerer:"remote"`、`answererFrames` 增长、`resultOk=1`）。

## 4. 构建与现有测试（E1）

| 步骤 | 命令 | 结果 |
| --- | --- | --- |
| 隔离 clone | `git clone --no-hardlinks --no-checkout` + `git checkout --detach 15faa6f` | 退出 0 |
| 安装 | `pnpm@9.15.9 install --frozen-lockfile --store-dir …` | 退出 0，4.5 s，44 包，lockfile 未改写 |
| 构建 | `tsc -p tsconfig.json` | 退出 0，产出 `lib/*.js`（8 个）+ `lib/types/*.d.ts`（8 个） |
| 单测 | `node --test test/*.test.mjs`（8 个文件） | 退出 0，**88 tests / 88 pass / 0 fail / 0 skipped**，837 ms |
| 产物一致性 | `git diff --exit-code -- lib` | 见下 |
| 打包 | `npm pack --dry-run --json` | 退出 0，22 个文件，unpacked 176525 B |

**`git diff -- lib` 的 16 个文件全部是换行差异**：本机 `core.autocrlf=true`，提交产物是 LF，重新构建后工作区变成 CRLF。用 `git diff --ignore-cr-at-eol --stat lib` 对比为**空**，即内容与提交产物一致。这是本机 Git 配置问题，不是发布产物问题；换一台 `core.autocrlf=false` 的机器或加 `.gitattributes` 归一化即可。

打包清单含 `lib/*.js`、`lib/types/**/*.d.ts`、`cordis.patch.yml`、`README.md`、`README.zh.md`、`LICENSE`、`openapi.yaml`，符合方案验收；开发测试文档未被打进运行时。

## 5. 探针与测试入口的可用性

| 入口 | 结果 | 备注 |
| --- | --- | --- |
| `conformance/conformance.mjs` | **PASS 17 checks**（打补丁后的隔离宿主） | 需 `SMOKE_BASE` + `SMOKE_KEY` + `CONFORMANCE_CWD`；会创建会话 |
| `docker/smoke.mjs --skip-front` | **ALL GREEN 6 checks** | `--skip-front` 规避了 `/` 必须 404 的 nginx 假设；未用 `--model`（其 cwd 硬编码 `/workspace`） |
| `docker/probe-cards.mjs` | 未运行 | 硬编码 `/workspace` 与自动 allowed-once，按方案不在本机原样跑 |
| `pnpm smoke` | 不存在 | `package.json` 无该脚本，CI 该分支不可用（与方案一致） |

`smoke`/`conformance` 都会打印 Key 前缀（`itk-fc84…`）。本轮全程使用一次性测试 Key，未使用用户真实 Key。

## 6. 依赖与 peer 约束

- 安装时 pnpm 报 `Issues with peer dependencies found`（未阻断）：peer 要求 `@deepseek-ai/cordis ^4.0.1`、`dsh-sandbox-policy|dsh-session|dsh-settings ^0.1.2-rc.1 || ^0.2.0-0`、`schemastery ^3.18.1`，而 profile 的依赖树由 DSH 安装提供（`autoInstallPeers:false`、`nodeLinker:hoisted`）。宿主实际提供 `cordis 4.0.5` / `schemastery 3.18.5`，**均可加载**，未使用 `--legacy-peer-deps`。
- 运行时 `import` 只有 `@deepseek-ai/cordis`（类型）、`dsh-host-webserver`（类型）、`dsh-session`（类型）、`dsh-sandbox-policy`（值：`setSandboxMode`）、`dsh-settings`（类型）、`schemastery`（值）、`ws`（值）。宿主树全部具备。

## 7. 兼容性结论

| 维度 | 结论 |
| --- | --- |
| 安装到 0.2.1-rc.5 profile | **成功**，无 peer 阻断，bundle 登记唯一 |
| 插件加载、路由挂载、鉴权、白名单 | **成功**（补丁前后都是） |
| 宿主业务调用（list/create/prompt/models/selectModel/cancel/history） | **未打补丁：全部失败**；打 peer 补丁后**全部可用** |
| 问答/审批卡片链 | **未打补丁：不可用**（`answerer:fallback`）；打 peer 补丁 + `$events/result` 修正后**双向可用** |
| 版本自报 | `host.describe.version` 与 `/health.dshVersion` 都是 `0.0.1`（读不到 `dsh`/`dsh-base` 锚点），**不能用于兼容性判断**（缺陷 F6） |
| 桌面 profile 直接安装 | **未测**：桌面 shell 拒绝 CLI 管理 `desktop`，需 GUI 插件管理器或 `manageDesktopProfile` 通道；本轮按方案未改用户 DSH 配置 |

**判定：部分满足，需要最小补丁。** 缺口是 4 处结构性契约漂移（peer、`$events/result` 调用形状、版本探测、`session/page` 未接入），不是“整体不兼容”。详见 `acceptance-report.md` 的缺陷清单。
