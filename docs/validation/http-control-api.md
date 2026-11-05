# DSH HTTP 控制接口：实测调用文档

适用对象：`ohdsh-api-facade@0.2.5`（fork `15faa6f3` + 本轮 B1–B5 修复）在 **DSH 0.2.1-rc.5** 宿主上。
修复版从**候选 tgz** 安装即用，不需要任何手工改动 `node_modules`。未修复的原始 0.2.5 在 0.2.1 上所有业务调用返回内部错误，不要照本文直接调用。

实测日期：2026-11-04。样例取自隔离宿主（`127.0.0.1:34111`）的真实响应，Key 已脱敏。

> 本轮相对上一版的实质变化：`/health` 与 `host.describe` 增加 `hostVersion`（`known`/`source`）和 `capabilities`；`session.history` 增加**可选**分页（`cursor`/`limit` → `nextCursor`/`throughSeq`/`truncated`）；轮次关联规则改为“seq 包含关系”，不再用“用户消息之后第一个 turn/start”；**纯 HTTP 可在不建 WS 的情况下判定等待状态并完成应答**（已实测，见 §6）。

## 1. 配置

```json
{
  "baseUrl": "http://127.0.0.1:<宿主端口>/api-gw/v1",
  "tokenEnv": "DSH_CONTROL_TOKEN",
  "timeoutMs": 30000
}
```

- `baseUrl` 含**一次**路由前缀 `/api-gw/v1`（默认值）。不要再拼。
- 控制 Key 与模型 Key 无关；模型凭据仍由 DSH 管理。
- `timeoutMs` 只限制单次 HTTP，不限制整个任务。

宿主组合配置（profile 的 `cordis.patch.yml`）实测最小集：

```yaml
- id: ohdsh-api-facade
  name: ohdsh-api-facade
  config:
    prefix: /api-gw/v1
    enabled: true
    apiKeys: ['<随机控制Key>']     # 持久；重启后仍有效
    allowKeyProvision: false        # 关闭无钥 bootstrap
    allowFullAccess: false          # 禁止 danger-full-access
    exposeErrors: true              # 本地调试；公网部署设 false
    corsOrigin: 'http://127.0.0.1:<端口>'
```

`dsh --profile <name> --dump-config` 应只出现一条 `ohdsh-api-facade`。

## 2. 路由

| HTTP | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 否 | 插件与分发器存活；**不代表业务可用** |
| GET | `/` | 否 | 服务索引与端点清单 |
| POST | `/proxy/<method>` | 是 | RPC 信封；`method` 必须在白名单 |
| POST | `/respond`、`/proxy/respond` | 是 | 应答提问/审批（`client-response` 信封） |
| GET | `/answerer/pending` | 是 | 网关**已转发**的待答项（断线恢复用） |
| POST | `/sessions/{sessionId}/sandbox-mode` | 是 | 普通 JSON：`{"mode":"read-only"}` / `workspace-write` |
| GET | `/events.mux`、`/proxy/events.mux` | 是（升级头） | WebSocket，**仅下行** |
| POST | `/key` | 一次性 | 已配 `apiKeys` 时恒 403 |
| POST | `/admin/enable`、`/admin/rotate-key` | `X-Admin-Key` | 未配 adminKey 时禁用 |

鉴权头：`X-API-Key: <key>` 或 `Authorization: Bearer <key>`（两者实测均可用）。WS 握手同样用 `X-API-Key`，**不要把 Key 放 URL**。

## 3. 信封与错误

请求：

```json
{ "type": "client-request", "rpcId": "<调用方唯一id>", "method": "session.list", "payload": {} }
```

成功：

```json
{ "type": "server-response", "rpcId": "<原样回显>", "result": { "ok": true, "value": { ... } } }
```

业务失败**仍是 HTTP 200**，必须读 `result.ok`：

```json
{ "type": "server-response", "rpcId": "…",
  "result": { "ok": false, "error": { "code": "session/not-found",
             "message": "session \"session-x\" not found" } } }
```

实测错误分类：

| 场景 | HTTP | 形态 |
| --- | --- | --- |
| 缺 Key / 错 Key | 401 | `{"error":"unauthorized"}` |
| 方法不在白名单 | 403 | `{"error":"method_not_allowed"}` —— **不触达宿主** |
| 信封 `method` 与路径不一致 | 400 | `{"error":"method_mismatch"}` |
| JSON 损坏 | 400 | `{"error":"bad_json","detail":…}` |
| 插件 `enabled:false` | 503 | `{"error":"service_disabled"}`（`/health` 仍 200，`status:disabled`） |
| body > 1 MB | 502 | `{"error":"upstream_unreachable","detail":"body too large"}`（实为超限，见验收报告 O2） |
| 未知会话 | 200 | `result.ok:false`，`code:"session/not-found"` |
| 参数破坏 codec | 200 | `result.ok:false`，`code:"gateway/input-invalid"` |
| 空 prompt 内容 | 200 | `result.ok:false`，`code:"gateway/bad-request"` |
| 无效模型 | 200 | `result.ok:false`，`code:"session/model-unavailable"` |
| 端口不可达 | — | 传输层 `TypeError: fetch failed`，**不是**业务结果 |

`Content-Type` 实际上未被强制：`text/plain` + 合法 JSON 会被接受（O1）。

## 4. 方法

| method | payload | 返回（实测） |
| --- | --- | --- |
| `session.list` | `{}` 或 `{"cursor":"…"}` | `{items:[{sessionId,updatedAt,agentAvailable,formatStatus,sessionId,running,blank?,cwd?,projections{kind,asOfSeq,values}}]}`；**无 cursor/hasMore** |
| `session.create` | `{"cwd":"…","sessionId?","agentPreset?","workspaceId?"}` | `{sessionId, agentPreset?}` |
| `session.models` | `{}` | `{current:{provider,model,reasoningEffort?}, routable:bool, groups:[{id,name,models:[{id,name,reasoning}]}], failures:[]}` |
| `session.selectModel` | `{"sessionId","provider","model","reasoningEffort?"}` | `{selected:{provider,model,reasoningEffort?}}` |
| `session.prompt` | `{"sessionId","requestId","mode":"queue"\|"steer","content":[…],"clientTimeZone?"}` | `{accepted:true}`（接收凭据，**非答案**） |
| `session.history` | `{"sessionId","cursor?"(新),"limit?"(新)}` | `{events, hasMore, projections, throughSeq?, nextCursor?, truncated?}`；**不传 cursor 时行为与旧版一致** |
| `session.cancel` | `{"sessionId"}` | `{accepted:true}` |
| `session.rename` | `{"sessionId","title"}` | 宿主值 |
| `session.fork` | `{"sessionId","atSeq?"}` | 新会话 |
| `session.updateQueue` | `{"sessionId","itemId","action"}` | 宿主值 |
| `host.describe` | `{}` | `{version, allowFullAccess, hostVersion:{known,source}}` —— `known:false` 时 `version` 是协议兜底值，**不是宿主版本** |

`content` 形如 `[{"type":"text","text":"…"}]`，也支持 `{"type":"image","mediaType","data"}` 与 `{"type":"file","receiptId"}`。

### 4.1 历史分页（本轮新增，兼容扩展）

- `limit`：正整数，逻辑消息数（映射宿主 `maxMessages`），默认 50，上限 200；非正整数或超限 → **HTTP 400** `{"error":"bad_request"}`。
- `cursor`：服务端返回的**不透明**串，绑定 `sessionId + throughSeq + beforeSeq`。篡改、跨会话、超长、版本不符 → **HTTP 400** `{"error":"bad_cursor","reason":"cursor-malformed|cursor-session-mismatch|cursor-too-long|cursor-version-unsupported|cursor-not-advancing"}`。无效 cursor **不会**被静默忽略。
- `throughSeq`：第一页锚点（宿主快照 cursor），整轮翻页**保持固定**，因此翻页过程中产生的新事件不会让窗口漂移。
- `nextCursor`：仅当还有更早历史且能推出位置时给出。`hasMore:true` 但无可用位置 → 返回 `hasMore:false` + `truncated:true` + `reason:"no-paging-position"`，**不伪造完整**。
- 语义：**向后翻页**（第 1 页是最近的尾部）。要得到升序全量，把每一页按顺序**前插**（`older.concat(seen)`）。

实测（真实宿主，`limit=2`）：6 页共 37 条持久 seq，覆盖 `0 → 44`，无重复无缺口；`throughSeq` 始终 44。

```json
// 请求第二页
{"sessionId":"session-…","cursor":"MTpzZXNzaW9u…","limit":2}
// 响应
{"events":[…],"hasMore":true,"projections":null,"throughSeq":44,"nextCursor":"MTpzZXNzaW9u…"}
```

分页能力依赖宿主 `session/page`；没有该能力的老宿主对**带 cursor** 的请求返回 **HTTP 501** `{"error":"paging_unsupported"}`，不带 cursor 的调用照旧可用。

## 5. 一次任务的标准顺序（实测可用）

```text
1. GET  /health                       → status ok（仅存活）
2. POST /proxy/session.models         → 确认 provider/model 在 groups 里且 routable
3. POST /proxy/session.create         → sessionId
4. POST /proxy/session.selectModel    → 固定本轮模型（不选会走宿主默认）
5. 建立 WS /events.mux（可选，但问答必需）
6. POST /proxy/session.prompt         → {accepted:true} + 自己的 requestId
7. 观察 WS 或轮询 history，直到「本轮」的 turn/end
8. POST /proxy/session.history        → 取该轮最后一条 assistant/message
9. 同一 sessionId 续聊；并行任务用独立会话
```

### 5.1 关联本轮结果（必须，不能取“最后一条 assistant”）

持久事件实测形状（节选）：

```json
{"type":"user/message","seq":9,"time":1793779048007,
 "data":{"content":[{"type":"text","text":"…"}],
         "source":{"kind":"user","rpcId":"<你的 requestId>","clientTimeZone":"Asia/Shanghai"},
         "role":"user","id":"…"}}
{"type":"turn/start","seq":5,"data":{"turn":1}}
{"type":"assistant/message","seq":18,"data":{"message":{"content":[{"type":"text","text":"…"}]},"usage":{…}}}
{"type":"turn/end","seq":19,"data":{"turn":1,"reason":{"kind":"completed"}}}
```

正确关联（本轮修正了上一版的错误顺序）：

1. 只认 `data.source.rpcId === 你的 requestId` 的**原生** `user/message` 作为锚点；
   - 正文里“提到”另一个 requestId **不算**；
   - 没有 `seq` 的 `user/message` 是派生副本，**不算**；
   - 出现多个锚点 = 重复提交，按 `unknown` 处理，不要取第一条。
2. 在 `turn/start.seq ≤ anchorSeq ≤ turn/end.seq` 的**窗口**里找本轮。
   **注意**：0.2.1 可能先发 `turn/start`（seq 5）再追加用户消息（seq 9），所以**不能**用上一版写的“用户消息之后第一个 turn/start”。
3. 窗口内**最后一条** `assistant/message` 才是最终答案；窗口外的一律不用。
4. `turn/end.data.reason.kind` 是终态词汇。

`turn/end` 的 `reason.kind` 实测词汇：`completed`、`aborted`（`reason:{kind:"user"}`）、`interrupted`（宿主重启）、`error`（带 `error.message/code`）。**只有 `completed` 算成功**；`error/aborted/interrupted` 即使有部分 assistant 文本也必须报 `unknown`/失败，不能当答案。

`assistant/chunk` 的 `seq` 可能是小数（实测 `16.5`、`16.666…`），**只用于直播**，不能作恢复游标，也不是持久位置（分页游标永远来自原始记录）。

## 6. 状态判定与纯 HTTP 边界（本轮实测修正）

| 状态 | 可用信号 | 纯 HTTP 是否可判 |
| --- | --- | --- |
| accepted/queued | prompt 返回 `{accepted:true}` | 是 |
| running | `session.list` 的 `running:true` 且 `agentAvailable:true`；history 有 `turn/start` 无 `turn/end` | 是 |
| waiting_input | `/answerer/pending` 非空（含 `rpcId`/`sessionId`/`questions`） | **是（实测）** |
| waiting_approval | `/answerer/pending` 中 `method:"approval/requested"` | **是（同上机制）** |
| completed/failed/cancelled | `turn/end.reason.kind` | 是 |
| unknown | 传输错误/重启后无法核实 | 是（但要明确标 unknown） |

**结论修正：纯 HTTP 能覆盖“运行 / 等待 / 结束”三态。** 上一版“无 WS 时 pending 必空”的推断不成立。

实测（完全未建立 mux）：提交一个会触发 `ask_user_question` 的任务后，第 ~3.4 s 起 `GET /answerer/pending` 返回 1 条；此时 `session.list.running === true`，关联结果为 `pending`（没有误报完成）；随后**仅**用 HTTP `POST /respond` 作答，本轮 `completed`，答案是所选 `Beta`，`/health.answererResultDelivered` 从 0 → 1。

实时增量（打字机 chunk、投影变化）仍然只有 WS 提供；纯 HTTP 轮询 `session.history` 只能看到持久事件，不含 `assistant/chunk`。

## 7. WebSocket

- URL：`ws(s)://<host>/api-gw/v1/events.mux`（或 `/proxy/events.mux`），握手头 `X-API-Key`。
- **仅下行**：发送任何 data frame 会被 `1008 downlink only` 关闭（实测）。
- 帧形：

```json
{ "type":"server-request", "rpcId":"apigw-…", "method":"session/event",
  "payload": { "type":"session/event", "sessionId":"session-…",
               "event": { "type":"turn/end","seq":19,"time":…,"data":{…} } } }
```

- 另有 `session/projection`（逐 key）、`question/requested`、`question/resolved`、`approval/requested`、`approval/resolved`。
- 帧按 `payload.sessionId` 过滤；未知类型保留诊断，不要靠文本猜结束。
- 断线：不取消任务。重连后先读 `/answerer/pending` + `session.history`，再恢复直播。临时 chunk 丢失可接受，最终答案必须能从 history 取回。

## 8. 提问与审批

待答卡（WS 帧，实测）：

```json
{"type":"server-request","rpcId":"apigw-8e91…","method":"question/requested",
 "payload":{"type":"question/requested","sessionId":"session-…",
   "questions":[{"id":"left_or_right","question":"Which side do you pick?",
     "header":"Left or Right",
     "options":[{"label":"Left","description":"…"},{"label":"Right","description":"…"}]}]}}
```

应答（普通 JSON，不是 RPC 信封）：

```json
{"type":"client-response","rpcId":"apigw-8e91…",
 "result":{"ok":true,"value":{"sessionId":"session-…",
   "answer":{"answers":[{"id":"left_or_right","selected":["Left"]}]}}}}
```

审批：

```json
{"type":"client-response","rpcId":"<approval rpcId>",
 "result":{"ok":true,"value":{"sessionId":"session-…","approvalId":"apigw-…","outcome":"rejected"}}}
```

`outcome` 只用 `allowed-once` / `rejected` / `cancelled` / `unavailable`。**默认拒绝**，批准必须有用户明确选择。

回执恒 HTTP 200：`{"accepted":true}`；未见/已答/迟到 → `{"accepted":false,"reason":"not-pending"}`；信封类型不对 → `{"accepted":false,"reason":"bad-response"}`。**必须读 body**。

恢复：断线或 GUI 未渲染时，`GET /answerer/pending` 返回 `{pending:[{rpcId,method,payload}]}`，可据此重建卡片。**该端点不依赖 mux 连接**（本轮实测：完全未建 WS 时仍返回待答项），所以纯 HTTP 客户端也能发现并回答。已答/迟到再答 → `not-pending`。

## 9. 本轮修复要点（对应代码）

| 文件 | 作用 |
| --- | --- |
| `src/host-bridge.ts`（新） | 唯一宿主调用边界：一个 owner Peer 贯穿 unary / follow / control / `$events` / `$events/result`；老宿主无 `createPeer` 时保持无 peer 的既有形状；失败分类为 `gateway-unavailable`/`peer-unavailable`/`peer-disposed`/`call-rejected`/`result-rejected`/`transport` |
| `src/answerer.ts` | 应答**先投递、后确认**：`$events/result` 未被宿主确认时广播 `delivery-failed`，不再假报 `answered`；`stats.resultDelivered/Failures` 可观测 |
| `src/streams.ts` | `FollowRegistry` 每条流带 controller/iterator/pump/generation；`close()`/`dispose()` 真正 abort + `return()` + 有界等待；迟到开流被释放且不入册；旧代 pump 不能驱逐新注册。`ControlBridge.dispose()` 取消阻塞中的 `next`、停 timer、禁止重连 |
| `src/adapter.ts` | `readHistory` 合成独立 AbortSignal，首帧等待可取消，`finally` 先 abort 再 `return()`（有界，默认 2 s）；`probeHostDshVersion()` 记录版本来源；`translateRecords` 去重 spliced 副本 |
| `src/history-paging.ts`（新） | 不透明版本化游标（绑定 session/throughSeq/beforeSeq）、limit 校验、`session/page` 请求构造、能力缺口如实报告 |
| `src/index.ts` | 接入上述模块；history 路由支持分页；`/health` 与 `host.describe` 暴露 `hostVersion`/`capabilities`；body 超限 → 413、超时 → 408、宿主传输失败 → 502，不再统一伪报 `upstream_unreachable` |

安装方式与原来一致（`dsh plugin --profile <name> add <tgz 或 git 源>`），不需要手工改 `node_modules`。回退见 `fix-progress.md` §回退。

## 10. 可复制的调用样例（PowerShell 7）

Key 从环境读取，不打印。

```powershell
$base = 'http://127.0.0.1:34101/api-gw/v1'
$headers = @{ 'X-API-Key' = $env:DSH_CONTROL_TOKEN }

function Invoke-DshRpc([string]$Method, [hashtable]$Payload) {
    $rpcId = [guid]::NewGuid().ToString()
    $body = @{ type='client-request'; rpcId=$rpcId; method=$Method; payload=$Payload } |
              ConvertTo-Json -Depth 20 -Compress
    $reply = Invoke-RestMethod -Method Post -Uri "$base/proxy/$Method" -Headers $headers `
        -ContentType 'application/json; charset=utf-8' `
        -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30
    if ($reply.result.ok -ne $true) {
        throw "DSH $Method failed: $($reply.result.error.code) $($reply.result.error.message)"
    }
    $reply.result.value
}

$session = (Invoke-DshRpc 'session.create' @{ cwd = 'D:/temp/work 中文' }).sessionId
Invoke-DshRpc 'session.selectModel' @{ sessionId=$session; provider='open-design'; model='deepseek-v4.1-flash' } | Out-Null

$requestId = 'pwsh-' + [guid]::NewGuid().ToString()
Invoke-DshRpc 'session.prompt' @{
    sessionId = $session; requestId = $requestId; mode = 'queue'
    content = @(@{ type='text'; text='Reply with exactly PWSH-OK.' })
    clientTimeZone = 'Asia/Shanghai'
} | Out-Null

# 轮次关联：只认原生 user/message 的 data.source.rpcId，用 seq 窗口包含关系，
# 取窗口内最后一条 assistant/message（详见 §5.1）。缺失锚点/重复锚点/非 completed → unknown。
function Get-TurnResult([object]$History, [string]$RequestId) {
    $events = $History.events | Where-Object { $null -ne $_.event } |
        Sort-Object { $_.event.seq }
    $anchors = $events | Where-Object {
        $_.event.type -eq 'user/message' -and $_.event.data.source.rpcId -eq $RequestId
    }
    if ($anchors.Count -ne 1) { return @{ status='unknown'; reason='anchor-missing-or-duplicate' } }
    $anchorSeq = $anchors[0].event.seq

    # 找包含 anchorSeq 的 [turn/start, turn/end] 窗口（宿主可能先开 turn 再追加消息）
    $start = $null; $window = @()
    foreach ($e in $events) {
        if ($e.event.type -eq 'turn/start' -and $e.event.seq -le $anchorSeq) { $start = $e.event.seq; $window = @() }
        elseif ($null -ne $start) { $window += $e }
        if ($e.event.type -eq 'turn/end' -and $null -ne $start -and $e.event.seq -ge $anchorSeq) {
            $reason = $e.event.data.reason.kind
            if ($reason -ne 'completed') { return @{ status='unknown'; reason=$reason } }
            $asst = $window | Where-Object { $_.event.type -eq 'assistant/message' } | Select-Object -Last 1
            if ($null -eq $asst) { return @{ status='unknown'; reason='no-assistant-message' } }
            $text = ($asst.event.data.message.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { $_.text }) -join ''
            return @{ status='ok'; answer=$text; turnEndSeq=$e.event.seq }
        }
    }
    return @{ status='pending' }
}

for ($i = 0; $i -lt 120; $i++) {
    $history = Invoke-DshRpc 'session.history' @{ sessionId = $session }
    $result = Get-TurnResult $history $requestId
    if ($result.status -eq 'ok') { $result.answer; break }
    if ($result.status -eq 'unknown') { throw "turn failed: $($result.reason)" }
    Start-Sleep -Seconds 1
}
```

大于一页的历史（真实宿主默认 50 条逻辑消息）要用分页补齐：

```powershell
$page = Invoke-DshRpc 'session.history' @{ sessionId = $session; limit = 50 }
$all = @($page.events)
while ($page.nextCursor) {
    $page = Invoke-DshRpc 'session.history' @{ sessionId = $session; cursor = $page.nextCursor; limit = 50 }
    $all = @($page.events) + $all          # 向后翻页：新的更早，前插
}
if ($page.truncated) { Write-Warning "history is truncated: $($page.reason)" }
```

Node/其他语言同理：只依赖 `fetch`，无需 MCP、无需读插件源码。

## 11. 已知边界（实测）

- `session.list` 是完整可见集合，**无分页**（宿主 `session/list` 忽略 cursor）；`session.history` 有分页（§4.1），默认页大小 50。
- `host.describe.version` 在修复版由 `hostVersion.known` 标注来源；`known:false` 时它是协议兜底值 `0.0.1`，**不要用于兼容性判断**。
- 冷会话也能设 `sandbox-mode`（与源码注释不同，实测 200 且生效）。
- 同一 `requestId` 重复提交会被宿主去重（实测只产生 1 条 user/message、1 个 turn）——但**不要据此宣称幂等契约**，这是宿主行为，可能随版本变化。
- 同一 prompt 在旧翻译下会以 `agent/inbox/spliced` + 原生 `user/message` 出现两次；修复版已去重，只留带 seq 的原生事件。
- 文本“完成”、HTTP 200、idle 都不是成功证据；只认 `turn/end.reason.kind` + 对应轮次的 `assistant/message`。
- 取消后的轮次 `reason.kind` 是 `aborted`，**不是**错误也不含答案；续聊要用新的 requestId。
