export const CONCURRENCY = Number(process.env.FETCH_CONCURRENCY) || 5
export const RETRY_MAX_ATTEMPTS = Number(process.env.RETRY_MAX_ATTEMPTS) || 5
export const RETRY_BATCH_LIMIT = Number(process.env.RETRY_BATCH_LIMIT) || 3

export class Semaphore {
  private queue: (() => void)[] = []
  private active = 0
  constructor(private max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      // The releasing caller hands its slot over directly (active stays
      // unchanged), so a newly arriving caller can never overtake the waiter.
      await new Promise<void>(resolve => this.queue.push(resolve))
    } else {
      this.active++
    }
    try {
      return await fn()
    } finally {
      const next = this.queue.shift()
      if (next) next()
      else this.active--
    }
  }
}

/**
 * Per-key concurrency limit (e.g. per host). Idle keys are removed so the map
 * does not grow with the number of distinct hosts.
 */
export class KeyedSemaphore {
  private sems = new Map<string, { sem: Semaphore; users: number }>()
  constructor(private maxPerKey: number) {}
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    let entry = this.sems.get(key)
    if (!entry) {
      entry = { sem: new Semaphore(this.maxPerKey), users: 0 }
      this.sems.set(key, entry)
    }
    entry.users++
    try {
      return await entry.sem.run(fn)
    } finally {
      if (--entry.users === 0) this.sems.delete(key)
    }
  }
  /** Number of keys currently tracked (for tests). */
  get size(): number {
    return this.sems.size
  }
}

/**
 * Whether the URL points at a section of a shared page (changelog#v2). Tracking
 * fragments such as spiegel.de's `#ref=rss` are not section anchors.
 */
export function isAnchorUrl(url: string): boolean {
  const i = url.indexOf('#')
  if (i === -1) return false
  return !/^(?:ref|xtor|utm_\w+|at_\w+|mtm_\w+|intcid|cid|src|source)=/i.test(url.slice(i + 1))
}

/** Hostname of a URL, or '' when it cannot be parsed. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** Extract a meaningful error message, unwinding `cause` chains (e.g. Node fetch). */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  let msg = err.message
  let cause = err.cause
  while (cause instanceof Error) {
    if (cause.message && cause.message !== msg) {
      msg += `: ${cause.message}`
    }
    cause = cause.cause
  }
  return msg
}

export function normalizeDate(pubDate: string | undefined | null): string | null {
  if (!pubDate) return null
  const d = new Date(pubDate)
  return isNaN(d.getTime()) ? null : d.toISOString()
}
