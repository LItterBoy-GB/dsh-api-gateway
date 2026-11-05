/**
 * Instrumented host stream for lifecycle assertions.
 *
 * The review plan called out that the previous fixture conflated three very
 * different hangs, so this one separates them:
 *
 *   beforeFirstFrame  next() blocks forever BEFORE any frame (the old `hang:true`)
 *   afterFirstFrame   next() yields frames, then blocks forever
 *   uncooperative     next() blocks forever AND return() blocks forever, so a
 *                     caller that merely awaits return() would hang too
 *
 * Every call is recorded, and `return()` ends a blocked next() (except in the
 * uncooperative mode) so a test can prove cancellation actually unwedged it
 * rather than only bumping a counter.
 */

/**
 * @param {object} options
 * @param {unknown[]} [options.frames] frames delivered before the end
 * @param {'end'|'before-first-frame'|'after-first-frame'|'uncooperative'} [options.mode]
 * @param {number} [options.returnDelayMs] delay inside return() (uncooperative blocks forever)
 */
export const makeTrackedStream = ({ frames = [], mode = 'end', returnDelayMs = 0 } = {}) => {
  const stats = {
    iterators: 0, nexts: 0, returns: 0, throws: 0, done: 0, deliveries: 0,
    /** True once a blocked next() was released by return()/throw(). */
    releasedByCancel: false,
  }

  const stream = {
    [Symbol.asyncIterator]() {
      stats.iterators += 1
      let index = 0
      let finished = false
      /** Resolver of the currently blocked next(), if any. */
      let blocked = null
      /** Release a blocked next(); `{done:true}` unless overridden. */
      const release = (result) => {
        if (blocked === null) return
        const resolve = blocked
        blocked = null
        resolve(result)
      }

      return {
        async next() {
          stats.nexts += 1
          if (finished) return { done: true, value: undefined }
          if (mode === 'before-first-frame') {
            return new Promise((resolve) => { blocked = resolve })
          }
          if (index < frames.length) {
            const value = frames[index]
            index += 1
            stats.deliveries += 1
            return { done: false, value }
          }
          if (mode === 'after-first-frame' || mode === 'uncooperative') {
            return new Promise((resolve) => { blocked = resolve })
          }
          finished = true
          stats.done += 1
          return { done: true, value: undefined }
        },
        async return(value) {
          stats.returns += 1
          if (mode === 'uncooperative') {
            // Deliberately never resolves: a caller must bound its own cleanup.
            return new Promise(() => {})
          }
          finished = true
          if (returnDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, returnDelayMs))
          if (blocked !== null) {
            stats.releasedByCancel = true
            release({ done: true, value: undefined })
          }
          return { done: true, value }
        },
        async throw(error) {
          stats.throws += 1
          finished = true
          if (blocked !== null) {
            stats.releasedByCancel = true
            release({ done: true, value: undefined })
          }
          throw error
        },
      }
    },
  }

  return { stream, stats }
}

/**
 * A host dispatcher double that hands out the prepared streams in call order and
 * records every request, so tests can assert call shape as well as lifecycle.
 */
export const makeStreamer = (streams, { failOpenWith = null } = {}) => {
  const calls = []
  let cursor = 0
  return {
    calls,
    stats: () => streams.map((entry) => entry.stats),
    stream: async (request) => {
      calls.push(request)
      if (failOpenWith !== null) throw failOpenWith
      const entry = streams[Math.min(cursor, streams.length - 1)]
      cursor += 1
      return entry.stream
    },
  }
}

/** Resolve after `ms`, or reject when `promise` has not settled (bounded wait). */
export const settlesWithin = async (promise, ms) => {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms)
  })
  try {
    return await Promise.race([promise.then((value) => ({ timedOut: false, value })), timeout])
  } finally {
    clearTimeout(timer)
  }
}
