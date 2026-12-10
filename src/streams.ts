/**
 * ohdsh-api-facade — 0.1.2 mux 桥（每会话 follow 流 → 老 mux 帧广播）。
 *
 * 0.1.2 无全量事件广播：直播流 = 每会话一条 `session/follow` 流
 * （快照帧 + SessionEventEntry 增量）。本模块维护「会话 → 活跃流」注册表，
 * 把增量事件与快照投影翻译成老 mux 帧形（server-request 信封）广播给
 * 所有已连接的下行 WS 客户端（mirror 0.1.1 全量广播语义，manager 本地按
 * sessionId 过滤）。
 *
 * 生命周期纪律（B2）：每条流都有 controller + iterator + pump + generation，
 * close/dispose 真正取消并 await 收尾；开流未完成时卸载 → 迟到成功的流立即
 * 收尾且不入册；旧代的 finally 不能删除同 sessionId 的新注册项。
 */

/** Upper bound on stream cleanup: an uncooperative iterator must not stall unload. */
export const STREAM_CLEANUP_TIMEOUT_MS = 2_000

export interface StreamFrame {
  type?: unknown
  event?: unknown
  projections?: unknown
  /** 0.2.x opt-in live members: {type:'assistant-stream', frame} (dsh-facts §18.13). */
  frame?: unknown
}

export interface SessionStreamer {
  stream(request: { namespace: string; method: string; args: Record<string, unknown>; signal?: AbortSignal }): Promise<AsyncIterable<unknown>>
}

export interface MuxBroadcaster {
  send(json: string): void
}

/**
 * 宿主线门控：follow 请求的 `assistantStream:true` 标志与随之而来的
 * `{type:'assistant-stream'}` 流成员，在 0.2.x 线上经源码+实测双验证
 * （dsh-api-session-controller types/history.js:179、index.js:1539；
 * dsh-facts §18.13）。0.1.x 宿主对该标志的 schema 容忍度未验证，0.1.7 线
 * 未验证——门控保守：仅 0.2 及以上开启；协议号回退（'0.0.1'）与无法解析
 * 的版本一律视为不支持，保持该线上已验证的原请求形状。
 */
export const hostSupportsAssistantStream = (version: string): boolean => {
  const m = /^(\d+)\.(\d+)/.exec(version)
  if (m === null) return false
  return Number(m[1]) > 0 || Number(m[2]) >= 2
}

/**
 * 一个 opt-in 直播成员帧（0.2.x `{type:'assistant-stream', frame}` 的 frame）→
 * 冻结的 0.1.x 持久事件形 `{type:'assistant/chunk', seq, data:{chunk}}`，装进老
 * session/event 信封——manager 的 eventPayload case 'assistant/chunk'（chunkJson
 * 词汇 text-delta/reasoning-delta/tool-call-delta/usage/finish）两代宿主同源
 * （dsh-llm lib 实证），直通即可复活打字机。start/end 尝试生命周期帧无老 wire
 * 对应 → null（不广播）。
 */
export const buildChunkFrame = (sessionId: string, frame: unknown, seq: number): string | null => {
  const f = frame as { chunk?: unknown } | null
  if (f === null || typeof f !== 'object' || f.chunk === undefined) return null
  return buildEventFrame(sessionId, { type: 'assistant/chunk', seq, data: { chunk: f.chunk } })
}

/** 老 mux 帧：server-request 信封 + session/event payload。 */
export const buildEventFrame = (sessionId: string, event: unknown): string => {
  const rpcId = `apigw-${Math.random().toString(16).slice(2, 10)}`
  return JSON.stringify({
    type: 'server-request',
    rpcId,
    method: 'session/event',
    payload: { type: 'session/event', sessionId, event },
  })
}

/**
 * 快照投影 → 逐 key 的 session/projection 帧（老契约：一次一个 key）。
 * `values` 的每个顶层键一帧；manager 的 extractProjectionUsage/Title 按 key 认领。
 * seq 取投影水位 asOfSeq（老契约帧形带 seq）。
 */
export const buildProjectionFrames = (sessionId: string, projections: unknown): string[] => {
  const block = projections as { asOfSeq?: unknown; values?: Record<string, unknown> } | null | undefined
  const values = block?.values
  if (values === undefined) return []
  const seq = typeof block?.asOfSeq === 'number' ? block.asOfSeq : 0
  return Object.entries(values).map(([key, value]) => buildProjectionFrame(sessionId, key, value, seq))
}

/** 单条 live 投影增量 → 老 session/projection 帧（control 流逐条投递）。 */
export const buildProjectionFrame = (sessionId: string, key: string, value: unknown, seq: number): string => {
  const rpcId = `apigw-${Math.random().toString(16).slice(2, 10)}`
  return JSON.stringify({
    type: 'server-request',
    rpcId,
    method: 'session/projection',
    payload: { type: 'session/projection', sessionId, key, value, seq },
  })
}

/** Settle `promise`, or give up after `ms`. Used only for cleanup. */
const settleWithin = async (promise: Promise<unknown>, ms: number): Promise<'settled' | 'timeout'> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => 'settled' as const, () => 'settled' as const),
      new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** One registered follow stream and everything needed to end it deterministically. */
interface FollowEntry {
  readonly sessionId: string
  /** Generation: bumped per registration so a stale pump cannot evict a new one. */
  readonly generation: number
  readonly controller: AbortController
  iterator: AsyncIterator<unknown> | null
  pump: Promise<void> | null
  /** Set once someone asked to stop it (close/dispose). */
  stopping: boolean
}

/** 会话 follow 流注册表：幂等 ensure、事件泵、广播、关闭。 */
export class FollowRegistry {
  private readonly entries = new Map<string, FollowEntry>()
  /** Sessions whose open is in flight; keeps ensure() idempotent under concurrency. */
  private readonly pending = new Set<string>()
  /** Sessions whose in-flight open was cancelled before its stream arrived. */
  private readonly pendingCloses = new Set<string>()
  private generation = 0
  private disposed = false
  /** Diagnostic accessors for lifecycle assertions (tests and /health). */
  readonly stats = { opened: 0, closed: 0, lateOpens: 0, cleanupsTimedOut: 0 }

  /**
   * @param streamer - host stream opener (one follow per session).
   * @param broadcast - sink for translated frames.
   * @param log - diagnostic sink.
   * @param assistantStream - opt-in live typing: when the host supports it, follow
   *   requests carry `assistantStream:true` and the pump translates
   *   `{type:'assistant-stream'}` back to the old `assistant/chunk` wire shape.
   *   `false` (default) means the verified request shape adds not one byte.
   * @param cleanupTimeoutMs - bounded budget for releasing a stalled iterator.
   *
   * Documented here rather than per-parameter: a JSDoc attached to a constructor
   * parameter is inlined into the emitted signature with a trailing space, which
   * makes `git show --check` fail on a generated artifact.
   */
  constructor(
    private readonly streamer: SessionStreamer,
    private readonly broadcast: (json: string) => void,
    private readonly log: (line: string) => void,
    private readonly assistantStream: boolean = false,
    private readonly cleanupTimeoutMs: number = STREAM_CLEANUP_TIMEOUT_MS,
  ) {}

  /** 打开该会话的 follow 流并启动泵（幂等：含开流中的会话，防并发双开）。 */
  ensure(sessionId: string): void {
    if (this.disposed) return
    if (this.entries.has(sessionId) || this.pending.has(sessionId)) return
    this.pending.add(sessionId)
    void this.start(sessionId)
  }

  private async start(sessionId: string): Promise<void> {
    const generation = ++this.generation
    const cancelledEarly = this.pendingCloses.delete(sessionId)
    const entry: FollowEntry = {
      sessionId, generation, controller: new AbortController(), iterator: null, pump: null, stopping: cancelledEarly,
    }
    try {
      this.stats.opened += 1
      const stream = await this.streamer.stream({
        namespace: 'session',
        method: 'follow',
        args: {
          request: {
            address: { kind: 'session', sessionId },
            ...(this.assistantStream ? { assistantStream: true } : {}),
          },
        },
        signal: entry.controller.signal,
      })
      // The plugin may have been unloaded (or this session closed) while the open
      // was still in flight: release the late stream instead of registering it.
      // The cancellation flag is re-read here because close() can arrive DURING
      // the await, after the synchronous check above.
      if (this.disposed || entry.stopping || this.pendingCloses.delete(sessionId)) {
        entry.stopping = true
        entry.controller.abort()
        this.stats.lateOpens += 1
        await this.releaseLateStream(stream)
        return
      }
      entry.iterator = stream[Symbol.asyncIterator]()
      this.entries.set(sessionId, entry)
      entry.pump = this.pump(entry)
    } catch (error) {
      this.log(`[ohdsh-api-facade] follow ${sessionId} open failed: ${String((error as Error)?.message ?? error)}`)
    } finally {
      this.pending.delete(sessionId)
    }
  }

  /** Close a stream that arrived after its registration was cancelled. */
  private async releaseLateStream(stream: AsyncIterable<unknown>): Promise<void> {
    const iterator = stream[Symbol.asyncIterator]()
    const returned = (iterator as { return?: (value?: unknown) => Promise<unknown> }).return
    if (typeof returned === 'function') {
      const outcome = await settleWithin(Promise.resolve().then(() => returned.call(iterator, undefined)), this.cleanupTimeoutMs)
      if (outcome === 'timeout') {
        this.stats.cleanupsTimedOut += 1
        this.log('[ohdsh-api-facade] late follow stream cleanup timed out')
      }
    }
  }

  private async pump(entry: FollowEntry): Promise<void> {
    const { sessionId, iterator } = entry
    // 小数 seq 状态（mirror 宿主自家客户端的排序戏法，controller client.js:1414）：
    // 直播 chunk 定位在最后一个持久事件之后、下一个持久 seq 之前——
    // seq = base + 1 - 1/(n+1)，间隙内单调递增且永不触到 base+1。
    let durableSeq = 0
    let liveBase: number | null = null
    let liveCount = 0
    try {
      if (iterator === null) return
      for await (const frame of { [Symbol.asyncIterator]: () => iterator }) {
        if (entry.stopping) break
        const f = frame as StreamFrame
        if (f.type === 'snapshot') {
          for (const json of buildProjectionFrames(sessionId, f.projections)) this.broadcast(json)
          continue
        }
        if (f.type === 'assistant-stream') {
          const live = f.frame as { type?: unknown; startedAfterSeq?: unknown } | null | undefined
          if (live !== null && typeof live === 'object') {
            if (live.type === 'start') {
              if (typeof live.startedAfterSeq === 'number') liveBase = live.startedAfterSeq
              liveCount = 0
              continue
            }
            liveCount += 1
            const seq = (liveBase ?? durableSeq) + 1 - 1 / (liveCount + 1)
            const json = buildChunkFrame(sessionId, live, seq)
            if (json !== null) this.broadcast(json)
            else liveCount -= 1 // 非 chunk 帧（end/未知形状）：不占小数槽位
          }
          continue
        }
        if (f.type === 'event' && f.event !== undefined) {
          const ev = f.event as { seq?: unknown } | null
          if (ev !== null && typeof ev === 'object' && typeof ev.seq === 'number') {
            durableSeq = Math.max(durableSeq, ev.seq)
            liveBase = null
            liveCount = 0
          }
          this.broadcast(buildEventFrame(sessionId, f.event))
        }
      }
    } catch (error) {
      if (!entry.stopping) this.log(`[ohdsh-api-facade] follow ${sessionId} stream ended: ${String((error as Error)?.message ?? error)}`)
    } finally {
      // Only the CURRENT generation may remove itself: a stale pump must not
      // delete a newer registration for the same session.
      const current = this.entries.get(sessionId)
      if (current !== undefined && current.generation === entry.generation) this.entries.delete(sessionId)
    }
  }

  /**
   * End one session's stream: abort its controller, release the iterator, and
   * wait for the pump to settle (bounded).
   *
   * An open that is still in flight has no iterator yet, so it cannot be aborted
   * directly. It is remembered as "stopped" (`pendingCloses`) and the arriving
   * stream is released by `start()` instead of being registered.
   * @returns whether a live registration or an in-flight open was found.
   */
  async close(sessionId: string): Promise<boolean> {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) {
      if (!this.pending.has(sessionId)) return false
      // Mark the in-flight open: start() checks this and releases the late stream.
      this.pendingCloses.add(sessionId)
      return true
    }
    entry.stopping = true
    entry.controller.abort()
    this.entries.delete(sessionId)
    if (entry.iterator !== null) {
      const returned = (entry.iterator as { return?: (value?: unknown) => Promise<unknown> }).return
      if (typeof returned === 'function') {
        const outcome = await settleWithin(Promise.resolve().then(() => returned.call(entry.iterator, undefined)), this.cleanupTimeoutMs)
        if (outcome === 'timeout') {
          this.stats.cleanupsTimedOut += 1
          this.log(`[ohdsh-api-facade] follow ${sessionId} iterator cleanup timed out`)
        }
      }
    }
    this.stats.closed += 1
    if (entry.pump !== null) await settleWithin(entry.pump, this.cleanupTimeoutMs)
    return true
  }

  /** Cancel every stream and refuse later registration (plugin unload). */
  async dispose(): Promise<void> {
    this.disposed = true
    const sessions = [...this.entries.keys()]
    await Promise.all(sessions.map(async (sessionId) => { await this.close(sessionId) }))
    this.entries.clear()
  }

  known(): string[] {
    return [...this.entries.keys()]
  }

  /** Sessions whose stream open is still in flight. */
  pendingOpens(): string[] {
    return [...this.pending]
  }
}

/**
 * 宿主级 `session/control` 流桥（0.1.2-rc.1 源码实证，session-controller
 * control.ts）：live projections **不在** follow 流里（其联合只有 snapshot |
 * SessionEventEntry），而在 host-wide control 流——首帧 baseline
 * （全部会话的 {asOfSeq, values}）+ `{type:'projection', sessionId, key,
 * value, seq}` 增量（sessionProjections.onChanged 驱动）。翻译成老 mux 的
 * 逐 key session/projection 帧广播。
 *
 * queue/jobs 帧不翻译：老契约里 manager 的 mux 分发显式忽略它们，无消费者。
 * 流终止（宿主失败）3 秒后重开，mirror manager mux 的重连语义。
 * dispose 取消正在阻塞的 next 并禁止重连；每次连接代数隔离，旧代不能清理新代。
 */
export class ControlBridge {
  private disposed = false
  private running = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private controller: AbortController | null = null
  private generation = 0
  private loopDone: Promise<void> = Promise.resolve()
  /** Diagnostic counters for lifecycle assertions. */
  readonly stats = { opens: 0, closes: 0, timedOut: 0, aborted: 0 }

  constructor(
    private readonly streamer: SessionStreamer,
    private readonly broadcast: (json: string) => void,
    private readonly log: (line: string) => void,
    private readonly retryMs = 3_000,
    private readonly cleanupTimeoutMs: number = STREAM_CLEANUP_TIMEOUT_MS,
  ) {}

  /** 开流并泵帧；幂等，dispose 后不再重连。 */
  start(): void {
    if (this.disposed) return
    this.disposed = false
    this.loopDone = this.loop(++this.generation)
  }

  private async loop(generation: number): Promise<void> {
    if (this.running || this.disposed) return
    this.running = true
    const controller = new AbortController()
    this.controller = controller
    let iterator: AsyncIterator<unknown> | null = null
    try {
      this.stats.opens += 1
      const stream = await this.streamer.stream({ namespace: 'session', method: 'control', args: {}, signal: controller.signal })
      if (this.disposed || generation !== this.generation) {
        iterator = stream[Symbol.asyncIterator]()
        await this.release(iterator, 'control')
        return
      }
      iterator = stream[Symbol.asyncIterator]()
      for await (const frame of { [Symbol.asyncIterator]: () => iterator as AsyncIterator<unknown> }) {
        if (this.disposed || generation !== this.generation) break
        const f = frame as {
          type?: unknown
          value?: unknown
          sessionId?: unknown
          key?: unknown
          val?: unknown
          changes?: unknown
          seq?: unknown
          [k: string]: unknown
        }
        if (f.type === 'baseline') {
          // value.projections: Record<sessionId, { asOfSeq, values }> —— 每会话
          // 每个 key 一帧（与 follow 快照投影同形）。
          const projections = (f.value as { projections?: Record<string, unknown> } | null | undefined)?.projections ?? {}
          for (const [sessionId, block] of Object.entries(projections)) {
            for (const json of buildProjectionFrames(sessionId, block)) this.broadcast(json)
          }
          continue
        }
        if (f.type === 'projection' && typeof f.sessionId === 'string') {
          const seq = typeof f.seq === 'number' ? f.seq : 0
          // 0.2.2 起 session/control 的 projection 增量改为批量：一条帧带
          // `changes: [{ key, val }]`（SessionProjectionUpdate，一次提交可能
          // 同时改多个投影键）。0.1.x/0.2.0 是逐 key 的 `{ key, value }`。
          // 两代都译成老逐 key 的 session/projection 帧，manager 零改动。
          if (Array.isArray(f.changes)) {
            for (const change of f.changes as Array<{ key?: unknown; val?: unknown } | null | undefined>) {
              if (change !== null && typeof change === 'object' && typeof change.key === 'string') {
                this.broadcast(buildProjectionFrame(f.sessionId, change.key, change.val, seq))
              }
            }
          } else if (typeof f.key === 'string') {
            this.broadcast(buildProjectionFrame(f.sessionId, f.key, f.value, seq))
          }
        }
      }
    } catch (error) {
      if (!this.disposed && !controller.signal.aborted) {
        this.log(`[ohdsh-api-facade] control stream ended: ${String((error as Error)?.message ?? error)}`)
      }
    } finally {
      if (iterator !== null) await this.release(iterator, 'control')
      if (this.controller === controller) this.controller = null
      this.running = false
      this.stats.closes += 1
    }
    if (!this.disposed && generation === this.generation) {
      this.timer = setTimeout(() => { this.timer = null; this.loopDone = this.loop(++this.generation) }, this.retryMs)
    }
  }

  /** Bounded iterator cleanup shared by the normal and the late-stream paths. */
  private async release(iterator: AsyncIterator<unknown>, label: string): Promise<void> {
    const returned = (iterator as { return?: (value?: unknown) => Promise<unknown> }).return
    if (typeof returned !== 'function') return
    const outcome = await settleWithin(Promise.resolve().then(() => returned.call(iterator, undefined)), this.cleanupTimeoutMs)
    if (outcome === 'timeout') {
      this.stats.timedOut += 1
      this.log(`[ohdsh-api-facade] ${label} iterator cleanup timed out`)
    }
  }

  /** Cancel the in-flight stream and the retry timer; further starts are refused. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.generation += 1
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
    if (this.controller !== null) {
      this.stats.aborted += 1
      this.controller.abort()
    }
    // Wait for the pump to finish its own finally block (iterator release
    // included), so a caller can assert that nothing is still running.
    await settleWithin(this.loopDone, this.cleanupTimeoutMs)
    this.running = false
  }

  /** Whether a control stream is currently open (diagnostics / tests). */
  isRunning(): boolean {
    return this.running
  }
}
