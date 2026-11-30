import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setupTestDb } from './__tests__/helpers/testDb.js'
import { createFeed, insertArticle, getArticleByUrl, getDb } from './db.js'

const mockFlare = vi.fn()
vi.mock('./fetcher/flaresolverr.js', () => ({
  fetchViaFlareSolverr: (...args: unknown[]) => mockFlare(...args),
}))

const mockFetch = vi.fn()

import { fetchArticleContent, fetchAllFeeds } from './fetcher.js'
import { hostBackoff } from './fetcher/hostBackoff.js'

const GOOD = `<!DOCTYPE html><html><head><title>Good</title></head><body><article><h1>Good</h1>${
  Array(10).fill('<p>This is a paragraph of article content that is long enough for Readability to consider it meaningful text. It contains multiple sentences.</p>').join('')
}</article></body></html>`
const BOT = '<html><body><article><p>Checking your browser before accessing the site. Just a moment.</p></article></body></html>'

function res(body: string, status = 200, headers: Record<string, string> = { 'content-type': 'text/html' }): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(new TextEncoder().encode(body).buffer),
  } as Response
}

const pause = (host: string) => { for (let i = 0; i < 3; i++) hostBackoff.recordBlocked(host) }
const calledFor = (host: string) => mockFetch.mock.calls.some(c => String(c[0]).includes(host))

let clock = 0

beforeEach(() => {
  setupTestDb()
  hostBackoff.reset()
  clock = 1_000_000
  hostBackoff.setClock(() => clock)
  mockFetch.mockReset()
  mockFlare.mockReset().mockResolvedValue(null)
  vi.stubGlobal('fetch', mockFetch)
})

describe('fetchArticleContent: host backoff', () => {
  it('records bot-block pages and consent walls as blocked and pauses the host after 3', async () => {
    mockFetch.mockResolvedValue(res(BOT))
    for (let i = 0; i < 3; i++) {
      const c = await fetchArticleContent(`https://blocked.example/a${i}`, { respectHostBackoff: true })
      expect(c.lastError).toBe('bot block page')
    }
    expect(hostBackoff.isPaused('blocked.example')).toBe(true)
  })

  it('counts a 403 that the browser could not resolve, but not 404/500/network errors', async () => {
    mockFetch.mockResolvedValue(res('nope', 403))
    for (let i = 0; i < 3; i++) await fetchArticleContent('https://h403.example/x', { respectHostBackoff: true })
    expect(hostBackoff.isPaused('h403.example')).toBe(true)

    for (const status of [404, 500]) {
      mockFetch.mockResolvedValue(res('err', status))
      for (let i = 0; i < 5; i++) await fetchArticleContent(`https://h${status}.example/x`, { respectHostBackoff: true })
      expect(hostBackoff.isPaused(`h${status}.example`)).toBe(false)
    }
    mockFetch.mockRejectedValue(new Error('ECONNRESET'))
    for (let i = 0; i < 5; i++) await fetchArticleContent('https://neterr.example/x', { respectHostBackoff: true })
    expect(hostBackoff.isPaused('neterr.example')).toBe(false)
  })

  it('honours Retry-After on 429 when the pause opens', async () => {
    mockFetch.mockResolvedValue(res('slow down', 429, { 'content-type': 'text/html', 'retry-after': String(2 * 3600) }))
    for (let i = 0; i < 3; i++) await fetchArticleContent('https://ra.example/x', { respectHostBackoff: true })
    clock += 100 * 60_000
    expect(hostBackoff.isPaused('ra.example')).toBe(true)
    clock += 21 * 60_000
    expect(hostBackoff.isPaused('ra.example')).toBe(false)
  })

  it('does no HTTP or browser call while paused and returns the RSS excerpt fallback (new article)', async () => {
    pause('paused.example')
    const c = await fetchArticleContent('https://paused.example/a', {
      respectHostBackoff: true,
      listingExcerpt: '<p>RSS teaser that is shown at once.</p>',
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockFlare).not.toHaveBeenCalled()
    expect(c.deferredByBackoff).toBe(true)
    expect(c.isExcerptFallback).toBe(true)
    expect(c.fullText).toContain('RSS teaser')
    expect(c.lastError).toBeNull()
  })

  it("sets lastError 'host backoff' when there is no excerpt", async () => {
    pause('paused.example')
    const c = await fetchArticleContent('https://paused.example/a', { respectHostBackoff: true })
    expect(c.fullText).toBeNull()
    expect(c.lastError).toBe('host backoff')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('user-initiated fetches (no respectHostBackoff) bypass the pause and a success resets it', async () => {
    pause('paused.example')
    mockFetch.mockResolvedValue(res(GOOD))
    const c = await fetchArticleContent('https://paused.example/a')
    expect(c.fullText).toContain('paragraph of article content')
    expect(hostBackoff.isPaused('paused.example')).toBe(false)
  })

  it('sends one probe after the pause: success closes, a block re-opens', async () => {
    pause('probe.example')
    clock += 16 * 60_000
    mockFetch.mockResolvedValue(res(BOT))
    const c1 = await fetchArticleContent('https://probe.example/a', { respectHostBackoff: true })
    expect(c1.lastError).toBe('bot block page')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    // re-opened immediately, and with a longer pause
    const c2 = await fetchArticleContent('https://probe.example/b', { respectHostBackoff: true })
    expect(c2.deferredByBackoff).toBe(true)
    clock += 16 * 60_000
    expect(hostBackoff.isPaused('probe.example')).toBe(true)

    clock += 20 * 60_000
    mockFetch.mockResolvedValue(res(GOOD))
    const c3 = await fetchArticleContent('https://probe.example/c', { respectHostBackoff: true })
    expect(c3.fullText).toBeTruthy()
    expect(hostBackoff.isPaused('probe.example')).toBe(false)
  })

  it('a probe that fails neutrally (404) frees the slot for the next probe', async () => {
    pause('neutral.example')
    clock += 16 * 60_000
    mockFetch.mockResolvedValue(res('gone', 404))
    await fetchArticleContent('https://neutral.example/a', { respectHostBackoff: true })
    expect(hostBackoff.check('neutral.example')).toBe('probe')
  })
})

describe('fetchAllFeeds: retries for paused hosts', () => {
  it('skips paused hosts without touching retry_count/last_retry_at and does not starve other hosts', async () => {
    pause('paused.example')
    const feed = createFeed({ name: 'F', url: 'https://f.example', rss_url: 'https://f.example/feed.xml' })
    getDb().prepare('UPDATE feeds SET disabled = 1 WHERE id = ?').run(feed.id)
    // 5 paused rows come first in retry order (more than RETRY_BATCH_LIMIT), one healthy row last
    for (let i = 0; i < 5; i++) {
      insertArticle({ feed_id: feed.id, title: `p${i}`, url: `https://paused.example/${i}`, published_at: '2024-01-01T00:00:00Z', last_error: 'bot block page' })
    }
    insertArticle({ feed_id: feed.id, title: 'ok', url: 'https://ok.example/a', published_at: '2024-01-01T00:00:00Z', last_error: 'fetch error' })
    mockFetch.mockImplementation(async (u: string | URL) => String(u).includes('ok.example') ? res(GOOD) : res('', 404))

    await fetchAllFeeds()

    expect(calledFor('paused.example')).toBe(false)
    const ok = getArticleByUrl('https://ok.example/a')!
    expect(ok.full_text).toContain('paragraph of article content')
    const rows = getDb().prepare("SELECT retry_count, last_retry_at, last_error FROM articles WHERE url LIKE 'https://paused.example/%'").all() as { retry_count: number; last_retry_at: string | null; last_error: string }[]
    expect(rows).toHaveLength(5)
    for (const r of rows) {
      expect(r.retry_count).toBe(0)
      expect(r.last_retry_at).toBeNull()
      expect(r.last_error).toBe('bot block page')
    }
  })

  it('never overwrites an excerpt-fallback row of a paused host', async () => {
    pause('paused.example')
    const feed = createFeed({ name: 'F', url: 'https://f.example', rss_url: 'https://f.example/feed.xml' })
    getDb().prepare('UPDATE feeds SET disabled = 1 WHERE id = ?').run(feed.id)
    insertArticle({ feed_id: feed.id, title: 't', url: 'https://paused.example/x', published_at: '2024-01-01T00:00:00Z', full_text: 'stored excerpt text', full_text_is_excerpt: 1 })

    await fetchAllFeeds()

    const row = getDb().prepare("SELECT full_text, full_text_is_excerpt, retry_count, last_retry_at, last_error FROM articles WHERE url = 'https://paused.example/x'").get() as Record<string, unknown>
    expect(row).toMatchObject({ full_text: 'stored excerpt text', full_text_is_excerpt: 1, retry_count: 0, last_retry_at: null, last_error: null })
    expect(calledFor('paused.example')).toBe(false)
  })

  it('a host that is paused mid-batch defers its remaining retry rows untouched', async () => {
    const feed = createFeed({ name: 'F', url: 'https://f.example', rss_url: 'https://f.example/feed.xml' })
    getDb().prepare('UPDATE feeds SET disabled = 1 WHERE id = ?').run(feed.id)
    for (let i = 0; i < 3; i++) {
      insertArticle({ feed_id: feed.id, title: `b${i}`, url: `https://mid.example/${i}`, published_at: '2024-01-01T00:00:00Z', last_error: 'x' })
    }
    // two blocked results already recorded: the next one opens the circuit
    hostBackoff.recordBlocked('mid.example')
    hostBackoff.recordBlocked('mid.example')
    mockFetch.mockResolvedValue(res(BOT))

    await fetchAllFeeds()

    expect(hostBackoff.isPaused('mid.example')).toBe(true)
    const rows = getDb().prepare("SELECT retry_count, last_retry_at FROM articles WHERE url LIKE 'https://mid.example/%'").all() as { retry_count: number; last_retry_at: string | null }[]
    const touched = rows.filter(r => r.last_retry_at !== null).length
    const deferred = rows.filter(r => r.last_retry_at === null && r.retry_count === 0).length
    expect(touched + deferred).toBe(3)
    expect(touched).toBeGreaterThanOrEqual(1)
    expect(deferred).toBeGreaterThanOrEqual(1)
  })
})
