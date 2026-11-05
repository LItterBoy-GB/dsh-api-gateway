/**
 * ohdsh-api-facade — 0.1.2 应答器（respond 桥）。
 *
 * manager 的问答/审批走老契约：mux 收到 question/approval 帧 → respond 回填。
 * 两条挂载路径（index.ts 择一）：
 *
 * 1. **mountRemote（首选，方案 A）**：进程内远程事件客户端——宿主把
 *    user-questions/request、approval/request 瀑布经 web-app 的 remotes 桥
 *    转发进 typertGateway 的 `$events` 流；facade 以浏览器同款流程订阅、
 *    翻译成老帧广播、等 manager respond、经 `$events/result` 认领。
 *    依据：remotes 桥在无远程客户端时无限期占住瀑布（占位实测 134 秒，
 *    manager 收不到任何帧）；进程内客户端认领后瀑布立即结算。
 * 2. **mount(ctx)（兜底）**：直接挂 Cordis 瀑布监听器——仅用于没有
 *    web-app/remotes（无 `$events` 能力）的部署；监听顺序在 remotes 之后，
 *    只处理「无人认领」的请求。
 *
 * 0.1.2 的正缝词汇（0.1.2-rc.1 源码实证）：
 * - AskUserQuestionAnswerItem {id, selected, custom?} ≡ manager QuestionAnswer
 * - ApprovalOutcome 'allowed-once'|'rejected'|'cancelled'|'unavailable'
 *   ⊇ manager decideApproval 词汇（直通）
 * - 拒绝语义：manager declineQuestion = not-ok + error.code 'cancelled'；
 *   0.1.2 UI 等价 = 以 code 'ASK_CANCELLED' 拒绝 waterfall（ui-user-questions
 *   的 cancel() 行为）。错误对象按 name/message/code 复原成 UserQuestionError
 *   —— 这正是 dsh-user-questions restoreUserQuestionError 支持的跨 worker 形。
 */
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {
  AskUserQuestionAnswer, AskUserQuestionAnswerItem, AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'

/** manager 拒绝问题的标记：settle 对它 reject，监听器凭它把「认领并失败」与「超时让位」分开。 */
class ManagerDeclined extends Error {
  constructor() {
    super('the user cancelled ask_user_question')
    this.name = 'ManagerDeclined'
  }
}

/** 0.1.2 ApprovalOutcome 全集；manager 只发 allowed-once/rejected，其余直通备用。 */
const APPROVAL_OUTCOMES: ReadonlySet<string> = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

/**
 * 进程内远程事件流的 carrier（index.ts 用 typertGateway.wireStream 与
 * 宿主 connection.rpc 装配——与浏览器 ClientRemoteEvents 同一套 wire 词汇）。
 *
 * 端点与载荷 = 0.1.2 网关协议常量（packages/api/gateway/src/stream-protocol.ts）：
 * - 流：`$events`，payload `{ args: {} }`；首帧 ready{ clientId, host }；
 *   其后 waterfall{ event, eventId, agentId, request } / cancel{ eventId } / emit。
 * - 认领：RPC `$events/result`，args = { clientId, eventId, outcome }，
 *   outcome ∈ {kind:'result',value?} | {kind:'next'} | {kind:'rejected',error}。
 * 常量按协议钉死在本地（facade 保持与 dsh 仓库解耦的既有风格）。
 */
export interface RemoteEventCarrier {
  openStream: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<AsyncIterable<unknown>>
  sendResult: (args: unknown, signal: AbortSignal) => Promise<unknown>
  /** 每收到一帧回调（诊断计数用；kind=帧类型，event=瀑布事件名）。 */
  onFrame?: (kind: string, event?: string) => void
}

const REMOTE_EVENT_STREAM_ENDPOINT = '$events'
const REMOTE_EVENT_STREAM_PAYLOAD = { args: {} }

/** manager 不回应的最长期限（超时让位给链上其它应答器，如浏览器 UI）。 */
export const ANSWER_TIMEOUT_MS = 10 * 60_000

/**
 * How long the `$events` handshake may take before the mount is declared failed.
 * Without this the caller waits forever on a host that accepts the stream and
 * never sends `ready`.
 */
export const READY_TIMEOUT_MS = 15_000

/** Lifecycle of the remote answerer, as reported by `remoteStatus()`. */
export interface RemoteStatus {
  /** `connecting` = stream open, no ready yet; `live` = pumping cards. */
  state: 'connecting' | 'live' | 'stopped' | 'unavailable'
  /** Mount counter; lets a stale pump be told apart from the current one. */
  generation: number
  /** Why it stopped (or why it could not start); null while healthy. */
  reason: string | null
}

/** Options for `mountRemote`. */
export interface MountRemoteOptions {
  /** Handshake deadline in ms (default `READY_TIMEOUT_MS`). */
  readyTimeoutMs?: number
  /** Explicit mount generation; defaults to the next one. */
  generation?: number
}

const mintId = (): string => `apigw-${randomBytes(16).toString('hex')}`

export class Answerer {
  private readonly pending = new Map<string, PendingEntry>()
  /**
   * 卡片链(2026-09-17):挂起项的原广播载荷——manager 的恢复通道
   * (`GET {prefix}/answerer/pending`) 按需取回;断线窗口/manager 重启后,
   * 卡片帧只广播过一次,没有这份载荷就永远恢复不了。
   */
  private readonly pendingBroadcasts = new Map<string, { method: 'question/requested' | 'approval/requested'; payload: Record<string, unknown> }>()
  private disposers: Array<() => void> = []
  /**
   * Delivery accounting. `resultDelivered` counts outcomes the host confirmed;
   * `resultFailures` counts ones it did not. A confirmation frame (`answered` /
   * `rejected`) is only broadcast for the former.
   */
  readonly stats = { resultDelivered: 0, resultFailures: 0 }
  /** Last delivery failure, for /health diagnostics (never question content). */
  lastResultError: string | null = null
  /** Mount counter for the remote answerer; only the newest may report status. */
  private generation = 0
  /** Remote answerer lifecycle, surfaced by `remoteStatus()` and `/health`. */
  private status: RemoteStatus = { state: 'stopped', generation: 0, reason: 'not mounted' }

  constructor(
    private readonly broadcast: (json: string) => void,
    private readonly log: (line: string) => void,
  ) {}

  /** 挂起项的恢复载荷清单(诊断/恢复端点用;rpcId 与 payload 原样)。 */
  pendingList(): Array<{ rpcId: string; method: 'question/requested' | 'approval/requested'; payload: Record<string, unknown> }> {
    const out: Array<{ rpcId: string; method: 'question/requested' | 'approval/requested'; payload: Record<string, unknown> }> = []
    for (const [rpcId, entry] of this.pendingBroadcasts) {
      out.push({ rpcId, ...entry })
    }
    return out
  }

  /** 挂载两个 waterfall 监听器；返回卸载器（fiber 销毁时调用）。 */
  mount(ctx: Context): () => void {
    const onQuestions = ctx.on('user-questions/request', async (
      request: AskUserQuestionRequest,
      next: () => Promise<AskUserQuestionAnswer>,
    ): Promise<AskUserQuestionAnswer> => {
      const rpcId = mintId()
      const sessionId = request.agent?.id ?? ''
      const payload: Record<string, unknown> = { type: 'question/requested', sessionId, questions: request.questions }
      this.pendingBroadcasts.set(rpcId, { method: 'question/requested', payload })
      this.broadcast(JSON.stringify({
        type: 'server-request',
        rpcId,
        method: 'question/requested',
        payload,
      }))
      try {
        // respond 值 = { sessionId, answer: { answers: [...] } }；认领返回值 = { answers }。
        const value = await this.awaitAnswer(rpcId, request.signal) as { answer?: { answers?: unknown } } | null | undefined
        const answers = (value?.answer?.answers ?? []) as AskUserQuestionAnswerItem[]
        this.broadcastResolved('question/resolved', sessionId, rpcId, 'answered', null)
        return { answers }
      } catch (error) {
        if (error instanceof ManagerDeclined) {
          this.broadcastResolved('question/resolved', sessionId, rpcId, 'cancelled', null)
          // 与 ui-user-questions cancel() 一致：waterfall 抛错 = 认领并失败。
          // 不带 ASK_CANCELLED 抛错而 next() 会让浏览器 UI 重问一遍同一问题。
          throw { name: 'UserQuestionError', message: 'the user cancelled ask_user_question', code: 'ASK_CANCELLED' }
        }
        this.log(`[ohdsh-api-facade] question ${rpcId} unanswered (${String((error as Error)?.message ?? error)}), delegating`)
        return next()
      }
    })

    const onApprovals = ctx.on('approval/request', async (
      request: ApprovalRequest,
      next: () => Promise<ApprovalOutcome>,
    ): Promise<ApprovalOutcome> => {
      const approvalId = mintId()
      const payload: Record<string, unknown> = {
        type: 'approval/requested',
        sessionId: request.agent.id,
        approvalId,
        toolName: request.toolName,
        callId: request.callId ?? null,
        reason: request.reason ?? null,
      }
      this.pendingBroadcasts.set(approvalId, { method: 'approval/requested', payload })
      this.broadcast(JSON.stringify({
        type: 'server-request',
        rpcId: approvalId,
        method: 'approval/requested',
        payload,
      }))
      try {
        // respond 值 = { sessionId, approvalId, outcome }；outcome 词汇直通。
        const value = await this.awaitAnswer(approvalId, request.signal) as { outcome?: unknown } | null | undefined
        const outcome = value?.outcome
        if (typeof outcome === 'string' && APPROVAL_OUTCOMES.has(outcome)) {
          this.broadcastResolved('approval/resolved', request.agent.id, approvalId, outcome, approvalId)
          return outcome as ApprovalOutcome
        }
        return next()
      } catch (error) {
        this.log(`[ohdsh-api-facade] approval ${approvalId} unanswered (${String((error as Error)?.message ?? error)}), delegating`)
        return next()
      }
    })

    this.disposers = [onQuestions, onApprovals]
    return () => {
      for (const dispose of this.disposers) dispose()
      this.disposers = []
      for (const entry of this.pending.values()) entry.reject(new Error('gateway unloaded'))
      this.pending.clear()
    }
  }

  private awaitAnswer(id: string, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.pendingBroadcasts.delete(id)
        reject(new Error('answer timeout'))
      }, ANSWER_TIMEOUT_MS)
      const onAbort = (): void => {
        clearTimeout(timer)
        this.pending.delete(id)
        this.pendingBroadcasts.delete(id)
        reject(new Error('cancelled'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const entry: PendingEntry = {
        resolve: (value) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          this.pending.delete(id)
          this.pendingBroadcasts.delete(id)
          resolve(value)
        },
        reject: (reason) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          this.pending.delete(id)
          this.pendingBroadcasts.delete(id)
          reject(reason)
        },
      }
      this.pending.set(id, entry)
    })
  }

  // ---- 进程内远程事件客户端应答器（方案 A：browser 同款流程，无监听顺序依赖）----

  /**
   * Open the `$events` stream and pump frames: waterfall frames are translated to
   * the old mux shape and broadcast, and the manager's respond claims them through
   * `$events/result`.
   *
   * A mount only SUCCEEDS once the host's `ready` frame arrives. Returning as soon
   * as the stream object exists is what let the caller mark itself remote while the
   * host had not registered this client yet — cards then never arrived, with
   * `/health` still claiming `remote`.
   *
   * @param carrier - stream opener plus result delivery.
   * @param options - `readyTimeoutMs` bounds the handshake; `generation` labels this
   *   mount so a stale pump cannot rewrite a newer status.
   * @returns unmount function (aborts the stream, rejects every pending card).
   * @throws when the open fails, when `ready` misses the deadline, or when the first
   *   frame is not `ready`.
   */
  async mountRemote(carrier: RemoteEventCarrier, options: MountRemoteOptions = {}): Promise<() => void> {
    const controller = new AbortController()
    const generation = options.generation ?? this.generation + 1
    this.generation = Math.max(generation, this.generation)
    const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS
    this.status = { state: 'connecting', generation: this.generation, reason: null }

    // The ready handshake: settled by the pump, or rejected by the deadline.
    let settleReady: (clientId: string) => void = () => {}
    let failReady: (error: Error) => void = () => {}
    const ready = new Promise<string>((resolve, reject) => { settleReady = resolve; failReady = reject })
    ready.catch(() => { /* surfaced through the await below */ })
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    let handshakeDone = false
    const done = (): boolean => handshakeDone
    const finish = (): void => { handshakeDone = true; if (readyTimer !== undefined) clearTimeout(readyTimer) }

    let source: AsyncIterable<unknown>
    try {
      source = await carrier.openStream(REMOTE_EVENT_STREAM_ENDPOINT, REMOTE_EVENT_STREAM_PAYLOAD, controller.signal)
    } catch (error) {
      this.status = { state: 'unavailable', generation: this.generation, reason: `stream open failed: ${String((error as Error)?.message ?? error)}` }
      throw error
    }

    readyTimer = setTimeout(() => {
      if (done()) return
      finish()
      failReady(new Error(`remote event stream did not become ready within ${readyTimeoutMs}ms`))
    }, readyTimeoutMs)
    ;(readyTimer as { unref?: () => void }).unref?.()

    // The pump runs for the stream's lifetime, but it now owns the handshake and
    // every status transition.
    void this.pumpRemote(source, carrier, controller.signal, {
      onReady: (clientId) => {
        if (done()) return
        finish()
        settleReady(clientId)
        this.status = { state: 'live', generation: this.generation, reason: null }
      },
      onStop: (reason) => {
        const wasReady = done()
        finish()
        // Only the current generation may rewrite the status: a stale pump
        // finishing must not mark a newer mount dead.
        if (this.status.generation === this.generation) {
          this.status = { state: 'stopped', generation: this.generation, reason }
        }
        if (!wasReady) failReady(new Error(`remote event stream stopped before ready: ${reason}`))
      },
    })

    try {
      await ready
    } catch (error) {
      controller.abort()
      throw error
    }

    return () => {
      controller.abort()
      if (this.status.generation === this.generation) {
        this.status = { state: 'stopped', generation: this.generation, reason: 'unmounted' }
      }
      for (const [rpcId, entry] of this.pending) {
        entry.reject(new Error('gateway unloaded'))
        this.pending.delete(rpcId)
      }
    }
  }

  /** Current remote-answerer state, for `/health` and recovery decisions. */
  remoteStatus(): RemoteStatus {
    return { ...this.status }
  }

  /** Whether a live `$events` pump is answering cards right now. */
  isRemoteLive(): boolean {
    return this.status.state === 'live'
  }

  private async pumpRemote(
    source: AsyncIterable<unknown>,
    carrier: RemoteEventCarrier,
    signal: AbortSignal,
    hooks: { onReady: (clientId: string) => void; onStop: (reason: string) => void },
  ): Promise<void> {
    // eventId → 挂起项的 respond rpcId（cancel 帧到达时据此拒绝挂起项）。
    const eventEntries = new Map<string, string>()
    let clientId: string | null = null
    let stopReason = 'stream ended'
    try {
      for await (const value of source) {
        if (signal.aborted) { stopReason = 'aborted'; return }
        if (value === null || typeof value !== 'object') continue
        const frame = value as Record<string, unknown>
        carrier.onFrame?.(
          typeof frame.type === 'string' ? frame.type : 'unknown',
          typeof frame.event === 'string' ? frame.event : undefined,
        )
        if (clientId === null) {
          if (frame.type === 'ready' && typeof frame.clientId === 'string') {
            clientId = frame.clientId
            hooks.onReady(clientId)
            continue
          }
          // A stream that skips the handshake is unusable: fail loudly instead of
          // pumping frames whose result could never be claimed.
          stopReason = `first frame was ${String(frame.type)}, expected ready`
          this.log('[ohdsh-api-facade] remote event stream did not begin with ready — closing')
          return
        }
        if (frame.type === 'cancel' && typeof frame.eventId === 'string') {
          const rpcId = eventEntries.get(frame.eventId)
          eventEntries.delete(frame.eventId)
          if (rpcId !== undefined) this.pending.get(rpcId)?.reject(new Error('the host cancelled the request'))
          continue
        }
        if (frame.type !== 'waterfall'
          || typeof frame.eventId !== 'string'
          || typeof frame.agentId !== 'string'
          || typeof frame.event !== 'string') continue
        if (frame.request === null || typeof frame.request !== 'object') continue
        // agentId 即 sessionId（0.1.2 host agent 上下文身份 = agent.id，wire 类型
        // 就是 SessionId——core/agent/src/index.ts 实证），manager 按它路由。
        void this.handleRemoteWaterfall(
          frame.event, frame.eventId, clientId, frame.agentId,
          frame.request as Record<string, unknown>, eventEntries, carrier, signal,
        )
      }
    } catch (error) {
      stopReason = String((error as Error)?.message ?? error)
      this.log(`[ohdsh-api-facade] remote event stream ended (${stopReason})`)
    } finally {
      for (const rpcId of eventEntries.values()) this.pending.get(rpcId)?.reject(new Error('remote answerer disposed'))
      // Always report the stop: a silently dead pump is exactly what made this
      // defect invisible (health said "remote" while no card could arrive).
      hooks.onStop(stopReason)
    }
  }

  private async handleRemoteWaterfall(
    event: string,
    eventId: string,
    clientId: string,
    sessionId: string,
    request: Record<string, unknown>,
    eventEntries: Map<string, string>,
    carrier: RemoteEventCarrier,
    signal: AbortSignal,
  ): Promise<void> {
    if (event === 'user-questions/request') {
      const rpcId = mintId()
      eventEntries.set(eventId, rpcId)
      const payload: Record<string, unknown> = {
        type: 'question/requested',
        sessionId,
        questions: Array.isArray(request.questions) ? request.questions : [],
      }
      this.pendingBroadcasts.set(rpcId, { method: 'question/requested', payload })
      this.broadcast(JSON.stringify({
        type: 'server-request',
        rpcId,
        method: 'question/requested',
        payload,
      }))
      try {
        // respond 值 = { answer: { answers } }；认领值 = { answers }（与 ctx.on 路径同形）。
        const value = await this.awaitAnswer(rpcId) as { answer?: { answers?: unknown } } | null | undefined
        const answers = (value?.answer?.answers ?? []) as AskUserQuestionAnswerItem[]
        // Deliver FIRST, confirm SECOND. `answered` is only broadcast once the host
        // acknowledged the outcome; a swallowed delivery failure used to emit a
        // false confirmation and leave the turn waiting forever.
        const delivered = await this.sendRemoteResult(carrier, clientId, eventId, { kind: 'result', value: { answers } }, signal)
        if (delivered) {
          this.broadcastResolved('question/resolved', sessionId, rpcId, 'answered', null)
        } else {
          this.broadcastResolved('question/resolved', sessionId, rpcId, 'delivery-failed', null)
        }
      } catch (error) {
        if (error instanceof ManagerDeclined) {
          const delivered = await this.sendRemoteResult(carrier, clientId, eventId, {
            kind: 'rejected',
            error: { name: 'UserQuestionError', message: 'the user cancelled ask_user_question', code: 'ASK_CANCELLED' },
          }, signal)
          this.broadcastResolved('question/resolved', sessionId, rpcId, delivered ? 'cancelled' : 'delivery-failed', null)
        } else {
          this.log(`[ohdsh-api-facade] question ${rpcId} unanswered (${String((error as Error)?.message ?? error)}), delegating`)
          const delivered = await this.sendRemoteResult(carrier, clientId, eventId, { kind: 'next' }, signal)
          this.broadcastResolved('question/resolved', sessionId, rpcId, delivered ? 'cancelled' : 'delivery-failed', null)
        }
      } finally {
        eventEntries.delete(eventId)
      }
      return
    }
    if (event === 'approval/request') {
      const approvalId = mintId()
      eventEntries.set(eventId, approvalId)
      const payload: Record<string, unknown> = {
        type: 'approval/requested',
        sessionId,
        approvalId,
        toolName: typeof request.toolName === 'string' ? request.toolName : '',
        callId: typeof request.callId === 'string' ? request.callId : null,
        reason: typeof request.reason === 'string' ? request.reason : null,
      }
      this.pendingBroadcasts.set(approvalId, { method: 'approval/requested', payload })
      this.broadcast(JSON.stringify({
        type: 'server-request',
        rpcId: approvalId,
        method: 'approval/requested',
        payload,
      }))
      try {
        // respond 值 = { outcome }；认领值 = outcome 字符串（词汇直通）。
        const value = await this.awaitAnswer(approvalId) as { outcome?: unknown } | null | undefined
        const outcome = value?.outcome
        if (typeof outcome === 'string' && APPROVAL_OUTCOMES.has(outcome)) {
          // Same ordering rule as questions: confirm only after the host accepted it.
          const delivered = await this.sendRemoteResult(carrier, clientId, eventId, { kind: 'result', value: outcome }, signal)
          if (delivered) this.broadcastResolved('approval/resolved', sessionId, approvalId, outcome, approvalId)
          else {
              this.broadcastResolved('approval/resolved', sessionId, approvalId, 'delivery-failed', approvalId)
          }
        } else {
          await this.sendRemoteResult(carrier, clientId, eventId, { kind: 'next' }, signal)
        }
      } catch (error) {
        this.log(`[ohdsh-api-facade] approval ${approvalId} unanswered (${String((error as Error)?.message ?? error)}), delegating`)
        const delivered = await this.sendRemoteResult(carrier, clientId, eventId, { kind: 'next' }, signal)
        this.broadcastResolved('approval/resolved', sessionId, approvalId, delivered ? 'cancelled' : 'delivery-failed', approvalId)
      } finally {
        eventEntries.delete(eventId)
      }
    }
  }

  /**
   * Deliver one outcome to the host.
   * @returns true when the host CONFIRMED it; false when delivery failed (the
   *   failure is logged and counted, and the caller must not broadcast success).
   */
  private async sendRemoteResult(
    carrier: RemoteEventCarrier,
    clientId: string,
    eventId: string,
    outcome: { kind: 'result'; value?: unknown } | { kind: 'next' } | { kind: 'rejected'; error: unknown },
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      await carrier.sendResult({ clientId, eventId, outcome }, signal)
      this.stats.resultDelivered += 1
      return true
    } catch (error) {
      this.stats.resultFailures += 1
      this.lastResultError = String((error as Error)?.message ?? error)
      this.log(`[ohdsh-api-facade] remote result delivery failed (${this.lastResultError})`)
      return false
    }
  }

  private broadcastResolved(
    method: 'question/resolved' | 'approval/resolved',
    sessionId: string,
    id: string,
    outcome: string,
    approvalId: string | null,
  ): void {
    const payload: Record<string, unknown> = { type: method, sessionId, outcome }
    if (method === 'question/resolved') payload.questionRpcId = id
    else payload.approvalId = approvalId ?? id
    this.broadcast(JSON.stringify({ type: 'server-request', rpcId: id, method, payload }))
  }

  /**
   * manager 的 respond 到达：解析 client-response 信封，回填挂起项。
   * not-ok + code 'cancelled'（manager declineQuestion）按老契约算已认领，
   * 但以 ManagerDeclined 拒绝挂起项，让监听器走 ASK_CANCELLED 路径。
   */
  settle(envelope: { rpcId?: unknown; result?: { ok?: unknown; value?: unknown; error?: { code?: unknown; message?: unknown } } }): { found: boolean } {
    const id = typeof envelope.rpcId === 'string' ? envelope.rpcId : ''
    const entry = this.pending.get(id)
    if (entry === undefined) return { found: false }
    const result = envelope.result
    if (result?.ok === true) {
      entry.resolve(result.value)
    } else {
      const code = typeof result?.error?.code === 'string' ? result.error.code : ''
      const message = typeof result?.error?.message === 'string' ? result.error.message : 'manager rejected'
      entry.reject(code === 'cancelled' ? new ManagerDeclined() : new Error(message))
    }
    return { found: true }
  }

  pendingCount(): number {
    return this.pending.size
  }

  /** 挂起项的 respond rpcId 清单（诊断/探针用）。 */
  pendingIds(): string[] {
    return [...this.pending.keys()]
  }
}
