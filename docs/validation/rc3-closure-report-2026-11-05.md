# rc.3 收尾报告：A/B 关闭与证据清单

日期：2026-11-05。回应：[rc2-review-and-execution-plan-2026-11-05.md](rc2-review-and-execution-plan-2026-11-05.md)。
基线提交 `f3166a6`（本轮修复仍未提交，见 §5）。

## 1. 结论

```text
A（迟到 source 未释放）：已修，新增 4 条行为测试（含 return 拒绝/永不结束）
B（同一失败重复排程）：已修（每代一次门闩），新增 3 条集成反例
B.4（恢复后卡片闭环）：已补，走真实 /answerer/pending → /respond 路由
Docker 回归：已修（entrypoint 缺 enabled:true，会让 Docker 永久禁用）
测试：211/211（rc.2 时 202 + 新增 9）
新候选：0.2.6-rc.3，90805 B
       SHA256 5742A91F83E5A2529C4B00502227C37C10E340FF846047A45AF0E9CBEFD9B8F6
rc.3 隔离验证：G01/G02/G04/G05/G07/G08 通过；G03/G06 通过（人工执行，无 JSON）
```

复核的 A、B 两条判断**都属实**。A 那行确实是死代码——只读取了一个从未赋值的属性。

## 2. A：迟到 source 现在真被释放

**复核实测**：deadline rejected、signal aborted，随后交回带 `return` 计数的 source，**iterator 与 return 次数均为 0**。

**修法**：把 opening promise 存为 `opening`；失败时先 `controller.abort()`，再 `opening.then(late => cleanupLateSource(late, CLEANUP_TIMEOUT_MS))`。`cleanupLateSource` 只做释放：不启动 pump、不碰共享状态、不接触新代；`return()` 有界（2s，timer unref）且所有异常吞掉，不覆盖原始错误。

**新增测试**（`test/a-b-answerer-closure.test.mjs`）：

| 场景 | 断言 |
| --- | --- |
| deadline 后迟到 | `returns >= 1`（修复前为 0），且未变 live |
| lifetime abort 后迟到 | 同上 |
| `return()` 拒绝 | 不崩溃、不接管 |
| `return()` 永不结束 | 有界，不挂进程 |

## 3. B：一次失败只排一次恢复

**复核是静态路径分析、未运行**——我跑出来了，确实重复：首帧非 ready 时，pump 的 `onStop` 与 mount 的 `catch` 各排一次，第二个 timer 覆盖第一个句柄，先前的 timer 仍存活。

**修法**：新增 `recoveringFor: number | null` 门闩，记录"哪一代已拥有待决 timer"。`scheduleRecovery` 在门闩非空时直接返回，于是两条路径坍缩为一次；timer 触发时只在门闩仍属自己时才清空，避免把更新的失败"偷走"。

**新增测试**（同一文件）：

| 场景 | 断言 |
| --- | --- |
| 首帧非 ready | 1.6s 后 open 总数 **恰好 2**（修复前 >2） |
| 恢复成功后跨过下一个退避窗口 | open 仍是 2（无残留 timer 替换健康膜） |
| 卸载 | 之后不再有新 open |
| ready 后断流 | 一次断流 = 一次重开，且无重复 timer |

## 4. B.4：恢复后的卡片闭环（走真实路由）

`test/b4-recovered-card.test.mjs`：ready → 结束流 → **自动恢复**（无手工第二次 mount）→ 新代 ready → 宿主发问题 → 通过真实 `GET /answerer/pending` 看到 1 张卡 → 真实 `POST /respond` 应答被接受 → pending 归零 → `/health` 报告 `answererLive:true` 且 `generation >= 2`。

这补上了复核指出的缺口："现有 R1 测试仅观察第二次 open/ready，不足以证明恢复后的应答闭环"。

## 5. 其余收尾项

| 项 | 处理 |
| --- | --- |
| Docker 默认回归 | **属实且严重**：entrypoint 写 `apiKeys` 但不写 `enabled`，bundle 改为 fail-closed 后 Docker 会永久禁用。已在两条注入路径补 `enabled: true`（仅在 `GW_KEY` 存在时）+ `allowKeyProvision: false`；`bash -n` 通过 |
| 提交身份 | **仍未提交**：HEAD 仍是 `f3166a6`，本轮 26 个文件改动在工作区。包身份不能写成 HEAD 已含这些修复 |
| G 用例证据 manifest | 见 §7（含"人工执行无 JSON"的如实标注） |
| S4 指南 | 已更新为 rc.3 路径/hash、disabled 起步、配 Key 后才启用 |
| 外部测试卡 | rc.3 上 `pending count: 0`；rc.2 的干扰卡随其宿主进程停止而消失，未遗留（我只动自己创建的会话） |
| G02 命名 | 保持"接线状态检查"，不称断流恢复试验 |

## 6. rc.3 隔离验证

全新 `DSH_HOME` / profile `r3`，仅从 tgz 安装。

**默认禁用 → 配 Key 启用**（复核要求的顺序验证）：

| 阶段 | health | POST /key |
| --- | --- | --- |
| 装完未配置 | `status:disabled` `enabled:false` `apiKeySet:false` | **503** |
| 配 Key 后 | `status:ok` `enabled:true` `apiKeySet:true` `live:true` | **403** |

## 7. G 用例证据 manifest（rc.3）

包：`D:/temp/dsh-http-control/20261104-190920/rc3/ohdsh-api-facade-0.2.6-rc.3.tgz`
SHA256：`5742A91F83E5A2529C4B00502227C37C10E340FF846047A45AF0E9CBEFD9B8F6`
宿主：DSH `0.2.1-rc.5`，隔离 profile `r3`，端口 34181，2026-11-05 13:42–14:05

每个文件都**自带** `candidate.sha256` 与 `host.dshVersion`，由脚本写入而非手工填写：

| 用例 | 结果 | 证据文件 | 绑定 |
| --- | --- | --- | --- |
| G01 纯 HTTP | 6/6 | `evidence/rc3-g01-g02-g07.json` | sha + host |
| G02 应答器状态 | 2/2 | 同上 | sha + host |
| G03 GUI 双向 | 通过 | `evidence/rc3-g03.json` | sha + host |
| G04 GUI 新会话跟随 | 通过（20 个 session/event 帧） | `evidence/rc3-g04.json` | sha + host |
| G05 运行中取消 | 7/7 | `evidence/rc3-g05.json` | sha + host |
| G06 重启中断 | 通过 | `evidence/rc3-g06.json` | sha + host |
| G07 分页/重复输入 | 5/5 | `evidence/rc3-g01-g02-g07.json` | sha + host |
| G08 路由生命周期 | 通过 | `evidence/rc3-g08.json` | sha + host |

核验命令（输出 `bound=6 unbound=0`）：

```powershell
cd D:/temp/dsh-http-control/20261104-190920
# 每个 rc3-*.json 的 candidate.sha256 均以 5742A91F83 开头，host 均为 0.2.1-rc.5
```

### 本轮为证据完整性补的两件事

1. `scripts/validation/acceptance.mjs` 现在把 `candidate.sha256` 和 `host` 写进证据文件
   （此前完全没有，导致 G01/G02/G05/G07 的结果无法与包绑定）。
2. 新增 `capture-evidence.mjs`：包裹 G03/G06/G08 这类手工脚本，捕获 stdout/退出码并附上
   包 hash 与宿主版本，产出 JSON（此前它们只打印、无文件）。

**一次失败的重录，如实记录**：我第一次给 G04 补证据时宿主刚重启、没有 GUI 活动，
探针如实报了 `totalFrames: 0`。那不是回归，是我漏了 GUI 这一步；按真实 GUI 活动重录后为
20 个 `session/event` 帧。

## 8. 仍未做

- **提交**：26 个文件改动在工作区，等你授权。
- **真实 desktop 安装（S4）**：未做。
- **0.1.x 宿主回归**：未做。
- **审批"批准"分支**：未做。

## 9. 进入 S4 的条件现状

复核写的是"上述通过即可进入真实 desktop 验收"。现状：

| 条件 | 状态 |
| --- | --- |
| A/B 修复 + B.4 闭环 | 满足（211/211，含 9 条新增） |
| 默认禁用 → 配 Key 启用 | 满足（隔离实测 503 → 403） |
| Docker 不因默认禁用而失效 | 满足（entrypoint 补 `enabled:true`） |
| G 用例证据绑定最终包 | 满足（6/6 文件自带 sha + host） |
| S4 指南更新到最终包 | 满足（见 [s4-desktop-install-guide.md](s4-desktop-install-guide.md)） |
| **源码提交身份** | **未满足**：HEAD 仍是 `f3166a6`，26 个文件改动在工作区 |

只剩提交这一项是流程性的。我不擅自提交——你上一轮明确要求过不自动 commit，本轮也没有新授权。

