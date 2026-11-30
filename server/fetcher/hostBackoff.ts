import { logger } from '../logger.js'

const log = logger.child('host-backoff')

export interface HostBackoffOptions {
  /** Consecutive blocked results before a host is paused */
  threshold?: number
  baseMs?: number
  maxMs?: number
  /** Upper bound for a Retry-After header */
  maxRetryAfterMs?: number
  /** Max tracked hosts (oldest evicted) */
  maxHosts?: number
  now?: () => number
}

interface HostState {
  consecutive: number
  /** 0 = not paused */
  pausedUntil: number
  /** Number of pauses opened since the last success (drives doubling) */
  level: number
  /** A half-open probe request is in flight */
  probing: boolean
}

export type BackoffGate = 'go' | 'probe' | 'paused'

/**
 * In-memory per-host circuit breaker for article fetches. After `threshold`
 * consecutive blocked results the host is paused (15 min, doubling up to 6 h,
 * Retry-After honoured up to 24 h). When the pause ends exactly one probe
 * request is let through (half-open): success closes the circuit, a blocked
 * result re-opens it with the next doubling.
 */
export class HostBackoff {
  private hosts = new Map<string, HostState>()
  private readonly threshold: number
  private readonly baseMs: number
  private readonly maxMs: number
  private readonly maxRetryAfterMs: number
  private readonly maxHosts: number
  private now: () => number

  constructor(opts: HostBackoffOptions = {}) {
    this.threshold = opts.threshold ?? 3
    this.baseMs = opts.baseMs ?? 15 * 60_000
    this.maxMs = opts.maxMs ?? 6 * 3_600_000
    this.maxRetryAfterMs = opts.maxRetryAfterMs ?? 24 * 3_600_000
    this.maxHosts = opts.maxHosts ?? 500
    this.now = opts.now ?? Date.now
  }

  /** Swap the clock (tests). */
  setClock(now: () => number): void {
    this.now = now
  }

  reset(): void {
    this.hosts.clear()
  }

  /** Number of tracked hosts (for tests). */
  get size(): number {
    return this.hosts.size
  }

  /** Non-mutating: is the host currently not fetchable (paused, or its probe is in flight)? */
  isPaused(host: string): boolean {
    const s = this.hosts.get(host)
    if (!s || !s.pausedUntil) return false
    return this.now() < s.pausedUntil || s.probing
  }

  /**
   * Gate for a real fetch. 'probe' claims the single half-open slot: the caller
   * must follow up with recordSuccess / recordBlocked / recordNeutral.
   */
  check(host: string): BackoffGate {
    const s = this.hosts.get(host)
    if (!s || !s.pausedUntil) return 'go'
    if (this.now() < s.pausedUntil || s.probing) return 'paused'
    s.probing = true
    log.info({ host }, 'host backoff: pause elapsed, sending probe request')
    return 'probe'
  }

  recordSuccess(host: string): void {
    const s = this.hosts.get(host)
    if (!s) return
    if (s.pausedUntil) log.info({ host }, 'host backoff: closed after successful fetch')
    this.hosts.delete(host)
  }

  /** Inconclusive outcome (network error, 404, 500): neither counts nor resets, but frees the probe slot. */
  recordNeutral(host: string): void {
    const s = this.hosts.get(host)
    if (s) s.probing = false
  }

  /** A blocked result (403/429/503 after browser, bot-block page, consent wall). */
  recordBlocked(host: string, retryAfterMs?: number): void {
    let s = this.hosts.get(host)
    if (!s) {
      s = { consecutive: 0, pausedUntil: 0, level: 0, probing: false }
      this.hosts.set(host, s)
      this.evict()
    }
    // Late results of requests that were already in flight when the pause opened
    // (or manual fetches during it) must not escalate it further.
    if (s.pausedUntil > this.now() && !s.probing) return
    const wasProbe = s.probing
    s.probing = false
    s.consecutive++
    if (!wasProbe && s.consecutive < this.threshold) return
    // Open (or re-open after a failed probe) with doubling
    const computed = Math.min(this.baseMs * 2 ** s.level, this.maxMs)
    const ra = retryAfterMs && retryAfterMs > 0 ? Math.min(retryAfterMs, this.maxRetryAfterMs) : 0
    const duration = Math.max(computed, ra)
    s.level++
    s.pausedUntil = this.now() + duration
    log.warn({ host, consecutive: s.consecutive, pauseMinutes: Math.round(duration / 60_000), retryAfter: ra > 0 }, 'host backoff: opened')
  }

  private evict(): void {
    while (this.hosts.size > this.maxHosts) {
      // Prefer dropping hosts that are not paused; Map iterates in insertion order
      let victim: string | undefined
      for (const [k, v] of this.hosts) {
        if (!v.pausedUntil) { victim = k; break }
      }
      victim ??= this.hosts.keys().next().value
      if (victim === undefined) return
      this.hosts.delete(victim)
    }
  }
}

export const hostBackoff = new HostBackoff()

/** Parse a Retry-After header (seconds or HTTP date) into ms, or undefined. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined
  const v = value.trim()
  if (/^\d+$/.test(v)) return Number(v) * 1000
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : Math.max(0, t - now)
}
