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

/** Bounded budget for releasing a stream that arrived after its mount gave up. */
const CLEANUP_TIMEOUT_MS = 2_000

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
  /** Handshake deadline in ms (default `READY_TIMEOUT_MS`); also bounds the open. */
  readyTimeoutMs?: number
  /** Explicit mount generation; defaults to the next one. */
  generation?: number
  /**
   * Plugin/connection lifetime. Aborting it aborts the OPEN as well as the
   * handshake, so an unload never waits on a host that left `openStream` pending.
   */
  signal?: AbortSignal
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
  /** Supervisor hook invoked when THIS generation's pump stops (enables re-mount). */
  private onRemoteStopped: ((generation: number, reason: string) => void) | null = null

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
    // `generation` is captured ONCE and never re-read from mutable state. Reading
    // `this.generation` later is what let a stale mount compare against the newest
    // one and clobber it.
    const generation = options.generation ?? this.generation + 1
    this.generation = Math.max(generation, this.generation)
    const isCurrent = (): boolean => generation === this.generation
    const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS

    // A mount owns its own controller and its own set of pending cards. Lifetime
    // cancellation and unmount both abort THIS controller only.
    const controller = new AbortController()
    /** Cards this mount created; a stale teardown may only touch these. */
    const owned = new Set<string>()

    // The deadline must cover the OPEN as well as the handshake: the timer used to
    // start only after `openStream` resolved, so a host that never resolves the
    // open left the mount pending forever.
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    let handshakeDone = false
    let settleReady: (clientId: string) => void = () => {}
    let failReady: (error: Error) => void = () => {}
    const ready = new Promise<string>((resolve, reject) => { settleReady = resolve; failReady = reject })
    ready.catch(() => { /* surfaced through the await below */ })
    const finish = (): void => { handshakeDone = true; if (readyTimer !== undefined) clearTimeout(readyTimer) }
    const failOnce = (error: Error): void => {
      if (handshakeDone) return
      finish()
      failReady(error)
    }

    // Lifetime: an unload during the open must abort it, not wait for the host.
    const onLifetimeAbort = (): void => {
      controller.abort()
      failOnce(new Error('remote event stream mount aborted by plugin unload'))
    }
    const lifetime = options.signal
    if (lifetime !== undefined) {
      if (lifetime.aborted) onLifetimeAbort()
      else lifetime.addEventListener('abort', onLifetimeAbort, { once: true })
    }

    if (isCurrent()) this.status = { state: 'connecting', generation, reason: null }
    readyTimer = setTimeout(() => {
      failOnce(new Error(`remote event stream did not become ready within ${readyTimeoutMs}ms`))
      // Abort the open so a host that never resolves it is released too.
      controller.abort()
    }, readyTimeoutMs)
    // Deliberately NOT unref'd: this timer is what settles a live mount promise, so
    // it must keep the loop alive until it either fires or is cleared.

    let source: AsyncIterable<unknown>
    // Save the opening promise so a stream that arrives AFTER we gave up can still
    // be closed. Reading an unassigned field here was dead code: it neither closed
    // the late source nor scheduled its cleanup.
    const opening = carrier.openStream(REMOTE_EVENT_STREAM_ENDPOINT, REMOTE_EVENT_STREAM_PAYLOAD, controller.signal)
    try {
      // Race the open against the same deadline/lifetime signal.
      source = await this.raceAbort(opening, controller.signal)
    } catch (error) {
      finish()
      lifetime?.removeEventListener('abort', onLifetimeAbort)
      if (isCurrent()) {
        this.status = { state: 'unavailable', generation, reason: `stream open failed: ${String((error as Error)?.message ?? error)}` }
      }
      // Cancel THIS generation's signal first, then arrange bounded cleanup of the
      // eventual source. cleanupNeverWins below guarantees this cannot overwrite the
      // original error, start a pump, or touch a newer generation.
      controller.abort()
      void opening.then(
        (late) => this.cleanupLateSource(late, CLEANUP_TIMEOUT_MS),
        () => { /* the open failed; nothing to release */ },
      )
      throw error
    }

    // The pump runs for the stream's lifetime and owns every status transition.
    void this.pumpRemote(source, carrier, controller.signal, {
      owned,
      onReady: (clientId) => {
        if (handshakeDone) return
        finish()
        settleReady(clientId)
        if (isCurrent()) this.status = { state: 'live', generation, reason: null }
      },
      onStop: (reason) => {
        const wasReady = handshakeDone
        finish()
        lifetime?.removeEventListener('abort', onLifetimeAbort)
        // ONLY the current generation may rewrite the shared status.
        if (isCurrent()) this.status = { state: 'stopped', generation, reason }
        if (!wasReady) failReady(new Error(`remote event stream stopped before ready: ${reason}`))
        // Tell the supervisor so it can re-mount. Without this a stream that ends
        // after `ready` stopped answering cards until the host was reloaded.
        this.onRemoteStopped?.(generation, reason)
      },
    })

    try {
      await ready
    } catch (error) {
      controller.abort()
      lifetime?.removeEventListener('abort', onLifetimeAbort)
      throw error
    }

    return () => {
      controller.abort()
      lifetime?.removeEventListener('abort', onLifetimeAbort)
      if (isCurrent()) {
        this.status = { state: 'stopped', generation, reason: 'unmounted' }
      }
      // Release ONLY this mount's cards: a stale teardown used to reject every
      // pending entry, including cards the newer generation was serving.
      for (const rpcId of owned) {
        const entry = this.pending.get(rpcId)
        if (entry === undefined) continue
        this.pending.delete(rpcId)
        this.pendingBroadcasts.delete(rpcId)
        entry.reject(new Error('gateway unloaded'))
      }
      owned.clear()
    }
  }

  /**
   * Register the supervisor's stop handler.
   *
   * Called once by the plugin; the handler receives the generation that stopped so
   * it can decide whether a re-mount is still wanted.
   */
  setRemoteStopHandler(handler: ((generation: number, reason: string) => void) | null): void {
    this.onRemoteStopped = handler
  }

  /** Resolve `promise` or reject as soon as `signal` aborts, without leaking a listener. */
  private async raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw new Error('aborted before start')
    let settled = false
    try {
      return await Promise.race([
        promise.then((value) => { settled = true; return value }, (error) => { settled = true; throw error }),
        new Promise<never>((_, reject) => {
          const fail = (): void => {
            if (!settled) reject(new Error('aborted while opening the remote event stream'))
          }
          signal.addEventListener('abort', fail, { once: true })
          promise.then(
            () => signal.removeEventListener('abort', fail),
            () => signal.removeEventListener('abort', fail),
          )
        }),
      ])
    } finally {
      settled = true
    }
  }

  /**
   * Release a stream that arrived after its mount already gave up.
   *
   * The mount is gone, so this only closes the stream: it must never start a pump,
   * touch the shared status, or reject another generation's cards. Both the
   * iterator acquisition and `return()` are bounded, and every failure is swallowed
   * so cleanup can never replace the error that caused the abandonment.
   *
   * @param source - the late stream from the abandoned open.
   * @param timeoutMs - budget for `return()`; a hostile stream must not hold the loop.
   */
  private async cleanupLateSource(source: AsyncIterable<unknown>, timeoutMs: number): Promise<void> {
    try {
      const iterator = source[Symbol.asyncIterator]()
      const released = (iterator as { return?: (value?: unknown) => Promise<unknown> }).return
      if (typeof released !== 'function') return
      let timer: ReturnType<typeof setTimeout> | undefined
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        if (typeof timer === 'object' && timer !== null) (timer as { unref?: () => void }).unref?.()
      })
      await Promise.race([
        Promise.resolve().then(() => released.call(iterator, undefined)).then(() => undefined, () => undefined),
        bounded,
      ])
      if (timer !== undefined) clearTimeout(timer)
    } catch {
      // A stream that cannot be iterated needs no cleanup, and a throw from
      // `return()` must not escape: the original mount error is the real story.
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
    hooks: {
      owned: Set<string>
      onReady: (clientId: string) => void
      onStop: (reason: string) => void
    },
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
          frame.request as Record<string, unknown>, eventEntries, hooks.owned, carrier, signal,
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
    owned: Set<string>,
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
      // Record ownership: only THIS mount may reject the card on teardown.
      owned.add(rpcId)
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
      // Record ownership: only THIS mount may reject the card on teardown.
      owned.add(approvalId)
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
