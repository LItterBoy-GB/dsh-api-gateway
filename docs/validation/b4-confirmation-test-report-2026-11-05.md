# B.4 补测报告：恢复后宿主确认闭环

日期：2026-11-05。回应：[rc3-review-result-2026-11-05.md](rc3-review-result-2026-11-05.md)。

## 1. 结论

```text
复核指出的两点都属实，且都已修正
运行时与打包内容：未变（26/26 文件与 rc.3 逐字节一致）
包：沿用 rc.3，SHA256 5742A91F83E5A2529C4B00502227C37C10E340FF846047A45AF0E9CBEFD9B8F6
测试：211/211 通过（数量不变，但两条 B.4 现在断言真实投递）
```

复核是对的，而且指出了我**两次**犯的同类错误。

## 2. 问题一：B.4 的假宿主会被判失败，测试却没断言

`test/b4-recovered-card.test.mjs` 的 shared Fetch 原先固定返回 `new Response('{}')`。
HostBridge 只认 `type:'server-response'` 且 `result.ok === true`，所以那个响应会被判
`result-rejected`。而测试只断言 `accepted:true`、`pending === 0`、`live`、`generation >= 2`
——这四项在投递失败时**全都成立**：本地 settle 本来就会清 pending，流 live 也不代表答案交给了宿主。

**这不是"测试不够严格"，是那条用例在证明一件它没验证的事。**

### 修正后的成功分支

假 Fetch 现在：

1. 解析请求体、记录**完整信封与收到的 peer**；
2. 返回合法 `server-response`，**回显请求 rpcId**，`result:{ok:true}`。

断言（全部为真行为）：

| 断言 | 实际值 |
| --- | --- |
| 恰好一次投递尝试 | `resultCalls.length === 1` |
| 信封形状 | `type:'client-request'`、`method:'$events/result'` |
| 使用**恢复后**的 clientId | `payload.args.clientId === 'client-2'` |
| eventId 正确 | `'ev-after-recovery'` |
| answers 正确 | `{ answers: [{ id: 'q1', selected: ['yes'] }] }` |
| 同一个 owner Peer | `delivery.peer === peer`（身份相等，不是结构相等） |
| 投递计数 | `answererResultDelivered: 1`、`answererResultFailures: 0` |
| 无残留错误 | `answererLastResultError === null` |
| 卡已清空 | `pending` 长度 0 |

写这条时我发现自己的一个错误假设：我原以为 `clientId` 在信封顶层，实际在 `payload.args` 下
（`sendEventResult` 把 claims 包在 `payload:{args}` 里）。第一次运行就因此失败
（`undefined !== 'client-2'`），按真实结构改正后才通过。

## 3. 问题二：拒绝分支

新增独立用例：假宿主返回 **HTTP 200 但 `result.ok:false`**，断言：

- `answererResultDelivered === 0`（**不得**增加）
- `answererResultFailures === 1`（必须增加）
- `answererLastResultError` 非空且匹配拒绝原因
- 本地回执仍是 `accepted:true`（本地接受 ≠ 宿主确认，这正是要区分的）

成功与拒绝两条分支现在明确分开。

## 4. 问题三：占位断言

`test/a-b-answerer-closure.test.mjs` 里的
`test('B.4: after an automatic recovery…')` 结尾是 `assert.ok(true, 'card path exercised')`
——什么也没断言，却与真实用例同名，会夸大覆盖。

**这是我删除失败留下的**：上一轮我用 `node -e` 删除它，那条命令报了语法错误，但文件没变，
我误以为已删。同类错误本轮已第二次（另一次是 R5 的 `transport` 成员重复）。教训是**不能凭命令
"看起来跑了"就认定生效，必须回读文件确认**。

现已删除该 41 行占位块；`a-b-answerer-closure.test.mjs` 剩 7 条真实测试，全部通过。

## 5. 运行时与包未变（已逐字节核对）

复核说"若只有测试/报告变化，可沿用 rc.3"。我用脚本把 rc.3 tgz 解开，与当前工作区**全部 26 个
打包文件**逐一比对（LF 归一后）：

```text
packaged files compared: 26
identical (LF-normalised): 26
RESULT: rc.3 still describes the working tree (tests/reports only)
```

所以：**不升 rc.4，不重跑真实模型场景，hash 不变**。

## 6. 完整默认测试

```text
# tests 211
# pass 211
# fail 0
```

用仓库默认入口 `npm test`（发现机制，非手写清单）。构建 `tsc` exit 0，`git diff --check` 干净。

测试数量与上轮相同（211），因为删掉了一个空壳测试、新增了一条拒绝分支——净变化为 0。

## 7. 仍未做

- 真实 desktop 安装（S4）：未做。
- 0.1.x 宿主回归：未做。
- 审批"批准"分支：未做。
