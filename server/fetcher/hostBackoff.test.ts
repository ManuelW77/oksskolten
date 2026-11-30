import { describe, it, expect, beforeEach } from 'vitest'
import { HostBackoff, parseRetryAfter } from './hostBackoff.js'

const MIN = 60_000

describe('HostBackoff', () => {
  let t = 0
  let b: HostBackoff
  beforeEach(() => {
    t = 1_000_000
    b = new HostBackoff({ now: () => t })
  })

  const block = (host = 'h', n = 3, ra?: number) => { for (let i = 0; i < n; i++) b.recordBlocked(host, ra) }

  it('stays open for fewer than 3 consecutive blocks and a success resets the counter', () => {
    block('h', 2)
    expect(b.check('h')).toBe('go')
    b.recordSuccess('h')
    block('h', 2)
    expect(b.check('h')).toBe('go')
  })

  it('pauses for 15 minutes after 3 consecutive blocks', () => {
    block()
    expect(b.check('h')).toBe('paused')
    expect(b.isPaused('h')).toBe(true)
    t += 14 * MIN
    expect(b.isPaused('h')).toBe(true)
    t += 2 * MIN
    expect(b.check('h')).toBe('probe')
  })

  it('lets exactly one probe through after the pause (half-open)', () => {
    block()
    t += 16 * MIN
    expect(b.check('h')).toBe('probe')
    expect(b.check('h')).toBe('paused')
    expect(b.isPaused('h')).toBe(true)
  })

  it('closes after a successful probe', () => {
    block()
    t += 16 * MIN
    b.check('h')
    b.recordSuccess('h')
    expect(b.check('h')).toBe('go')
    expect(b.isPaused('h')).toBe(false)
  })

  it('re-opens with doubled pause when the probe is blocked again, capped at 6 h', () => {
    block()
    const durations: number[] = []
    for (let i = 0; i < 7; i++) {
      t += 7 * 3_600_000
      expect(b.check('h')).toBe('probe')
      b.recordBlocked('h')
      // find the pause length by probing the clock
      const start = t
      let lo = 0
      while (b.isPaused('h') && lo < 8 * 3_600_000) { t += MIN; lo += MIN }
      durations.push(lo)
      t = start + lo
      // restore: next loop advances beyond the pause anyway
      b.recordNeutral('h')
    }
    expect(durations[0]).toBeGreaterThanOrEqual(30 * MIN - MIN)
    expect(durations[0]).toBeLessThanOrEqual(30 * MIN + MIN)
    expect(Math.max(...durations)).toBeLessThanOrEqual(6 * 3_600_000 + MIN)
    expect(durations[durations.length - 1]).toBeGreaterThanOrEqual(6 * 3_600_000 - MIN)
  })

  it('a neutral probe outcome frees the probe slot without closing the circuit', () => {
    block()
    t += 16 * MIN
    expect(b.check('h')).toBe('probe')
    b.recordNeutral('h')
    expect(b.check('h')).toBe('probe')
  })

  it('honours Retry-After (longer than the computed pause), capped at 24 h', () => {
    block('a', 3, 2 * 3_600_000)
    t += 119 * MIN
    expect(b.isPaused('a')).toBe(true)
    t += 2 * MIN
    expect(b.isPaused('a')).toBe(false)

    block('b', 3, 100 * 3_600_000)
    t += 23 * 3_600_000
    expect(b.isPaused('b')).toBe(true)
    t += 2 * 3_600_000
    expect(b.isPaused('b')).toBe(false)
  })

  it('does not escalate on late results of requests already in flight', () => {
    block('a')
    block('a', 5)
    t += 15 * 60_000 + 1
    expect(b.isPaused('a')).toBe(false)
  })

  it('tracks hosts independently', () => {
    block('a')
    expect(b.check('b')).toBe('go')
    expect(b.isPaused('b')).toBe(false)
  })

  it('bounds the map size, dropping unpaused hosts first', () => {
    const small = new HostBackoff({ now: () => t, maxHosts: 3 })
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) small.recordBlocked(`paused${i}`)
    for (let i = 0; i < 10; i++) small.recordBlocked(`single${i}`)
    expect(small.size).toBeLessThanOrEqual(3)
    expect(small.isPaused('paused0')).toBe(true)
  })
})

describe('parseRetryAfter', () => {
  it('parses seconds and HTTP dates, ignores garbage', () => {
    expect(parseRetryAfter('120')).toBe(120_000)
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:30 GMT', Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'))).toBe(30_000)
    expect(parseRetryAfter('soon')).toBeUndefined()
    expect(parseRetryAfter(null)).toBeUndefined()
  })
})
