import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setupTestDb } from '../__tests__/helpers/testDb.js'
import { buildApp } from '../__tests__/helpers/buildApp.js'
import { createFeed, createCategory, insertArticle, markArticleSeen, createLabel } from '../db.js'
import type { FastifyInstance } from 'fastify'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const { mockStreamSummarize, mockStreamTranslate } = vi.hoisted(() => ({
  mockStreamSummarize: vi.fn(),
  mockStreamTranslate: vi.fn(),
}))

vi.mock('../fetcher.js', async () => {
  const { EventEmitter } = await import('events')
  return {
    fetchAllFeeds: vi.fn(),
    fetchSingleFeed: vi.fn(),
    discoverRssUrl: vi.fn().mockResolvedValue({ rssUrl: null, title: null }),
    summarizeArticle: vi.fn().mockResolvedValue({ summary: 'summary text', inputTokens: 10, outputTokens: 5, billingMode: 'standard', model: 'haiku' }),
    streamSummarizeArticle: (...args: unknown[]) => mockStreamSummarize(...args),
    translateArticle: vi.fn().mockResolvedValue({ fullTextTranslated: '翻訳テキスト', inputTokens: 10, outputTokens: 5, billingMode: 'standard', model: 'sonnet' }),
    streamTranslateArticle: (...args: unknown[]) => mockStreamTranslate(...args),
    fetchProgress: new EventEmitter(),
    getFeedState: vi.fn(),
  }
})

vi.mock('../anthropic.js', () => ({
  anthropic: { messages: { stream: vi.fn(), create: vi.fn() } },
}))

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let app: FastifyInstance
const json = { 'content-type': 'application/json' }

function seedFeed(overrides: Partial<Parameters<typeof createFeed>[0]> = {}) {
  return createFeed({ name: 'Test Feed', url: 'https://example.com', ...overrides })
}

function seedArticle(feedId: number, overrides: Partial<Parameters<typeof insertArticle>[0]> = {}) {
  return insertArticle({
    feed_id: feedId,
    title: 'Test Article',
    url: `https://example.com/article/${Math.random()}`,
    published_at: '2025-01-01T00:00:00Z',
    ...overrides,
  })
}

beforeEach(async () => {
  setupTestDb()
  app = await buildApp()
  mockStreamSummarize.mockReset()
  mockStreamTranslate.mockReset()
})

// ---------------------------------------------------------------------------
// Streaming summarize
// ---------------------------------------------------------------------------

describe('POST /api/articles/:id/summarize?stream=1', () => {
  it('returns SSE stream with delta and done events', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id, { full_text: 'Long article content here. '.repeat(10) })

    mockStreamSummarize.mockImplementation(async (_text: string, onDelta: (d: string) => void) => {
      onDelta('sum')
      onDelta('mary')
      return { summary: 'summary', inputTokens: 10, outputTokens: 5, billingMode: 'standard', model: 'haiku' }
    })

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/summarize?stream=1`,
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream')

    const events = res.body
      .split('\n')
      .filter((l: string) => l.startsWith('data: '))
      .map((l: string) => JSON.parse(l.slice(6)))

    const deltas = events.filter((e: any) => e.type === 'delta')
    expect(deltas).toHaveLength(2)
    expect(deltas[0].text).toBe('sum')
    expect(deltas[1].text).toBe('mary')

    const done = events.find((e: any) => e.type === 'done')
    expect(done).toBeDefined()
    expect(done.usage.input_tokens).toBe(10)
  })

  it('returns cached summary even when stream=1', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id, { full_text: 'text', summary: 'Cached' })

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/summarize?stream=1`,
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().text).toBe('Cached')
    expect(res.json().cached).toBe(true)
  })

  it('handles streaming error after headers sent', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id, { full_text: 'Long content. '.repeat(15) })

    mockStreamSummarize.mockRejectedValue(new Error('API timeout'))

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/summarize?stream=1`,
      headers: json,
      payload: {},
    })

    // The SSE stream should contain an error event
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream')

    const events = res.body
      .split('\n')
      .filter((l: string) => l.startsWith('data: '))
      .map((l: string) => JSON.parse(l.slice(6)))

    const errorEvent = events.find((e: any) => e.type === 'error')
    expect(errorEvent).toBeDefined()
    expect(errorEvent.error).toBe('SUMMARIZATION_FAILED')
  })
})

// ---------------------------------------------------------------------------
// Translate edge cases
// ---------------------------------------------------------------------------

describe('POST /api/articles/:id/translate', () => {
  it('returns cached translation', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id, { full_text: 'English text', full_text_translated: '日本語テキスト', translated_lang: 'en' })

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/translate`,
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().text).toBe('日本語テキスト')
    expect(res.json().cached).toBe(true)
  })

  it('does not return cached translation when translated_lang differs from user language', async () => {
    const feed = seedFeed()
    // translated_lang='ja' but user language defaults to 'en' → stale, should re-translate
    const artId = seedArticle(feed.id, { full_text: 'French text', lang: 'fr', full_text_translated: '古い日本語訳', translated_lang: 'ja' })

    mockStreamTranslate.mockReset()

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/translate`,
      headers: json,
      payload: {},
    })

    // Should NOT return cached — should invoke translation (non-stream returns new text)
    expect(res.statusCode).toBe(200)
    expect(res.json().cached).toBeUndefined()
  })

  it('does not return cached translation when translated_lang is null', async () => {
    const feed = seedFeed()
    // translated_lang=null (legacy data) → stale
    const artId = seedArticle(feed.id, { full_text: 'French text', lang: 'fr', full_text_translated: '古い翻訳' })

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/translate`,
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().cached).toBeUndefined()
  })

  it('returns 400 when article is already in user language', async () => {
    const feed = seedFeed()
    // Default user language is 'en', so an English article should be rejected
    const artId = seedArticle(feed.id, { full_text: 'English article', lang: 'en' })

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/translate`,
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/already in en/)
  })

  it('returns 400 when no full_text', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id, { full_text: null })

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/translate`,
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/full text/i)
  })

  it('returns 404 for non-existent article', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/articles/9999/translate',
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// Streaming translate
// ---------------------------------------------------------------------------

describe('POST /api/articles/:id/translate?stream=1', () => {
  it('returns SSE stream with deltas', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id, { full_text: 'Contenu en français', lang: 'fr' })

    mockStreamTranslate.mockImplementation(async (_text: string, onDelta: (d: string) => void) => {
      onDelta('翻訳')
      onDelta('テキスト')
      return { fullTextTranslated: '翻訳テキスト', inputTokens: 20, outputTokens: 15, billingMode: 'standard', model: 'sonnet' }
    })

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/translate?stream=1`,
      headers: json,
      payload: {},
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream')

    const events = res.body
      .split('\n')
      .filter((l: string) => l.startsWith('data: '))
      .map((l: string) => JSON.parse(l.slice(6)))

    const deltas = events.filter((e: any) => e.type === 'delta')
    expect(deltas).toHaveLength(2)

    const done = events.find((e: any) => e.type === 'done')
    expect(done).toBeDefined()
    expect(done.usage.input_tokens).toBe(20)
  })

  it('handles streaming translate error', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id, { full_text: 'Contenu', lang: 'fr' })

    mockStreamTranslate.mockRejectedValue(new Error('API error'))

    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${artId}/translate?stream=1`,
      headers: json,
      payload: {},
    })

    const events = res.body
      .split('\n')
      .filter((l: string) => l.startsWith('data: '))
      .map((l: string) => JSON.parse(l.slice(6)))

    const errorEvent = events.find((e: any) => e.type === 'error')
    expect(errorEvent).toBeDefined()
    expect(errorEvent.error).toBe('TRANSLATION_FAILED')
  })
})

// ---------------------------------------------------------------------------
// Limit/offset boundary values
// ---------------------------------------------------------------------------

describe('GET /api/articles boundary values', () => {
  it('clamps limit to 1-100 range', async () => {
    const feed = seedFeed()
    for (let i = 0; i < 3; i++) seedArticle(feed.id)

    // limit=0 → NaN || 20 → clamped to 20 via Math.min(Math.max(NaN||20,1),100)
    const res1 = await app.inject({ method: 'GET', url: '/api/articles?limit=0' })
    expect(res1.statusCode).toBe(200)
    // 0 is falsy so Number(0)||20 = 20, returns all 3
    expect(res1.json().articles.length).toBe(3)

    // limit=999 → clamped to 100
    const res2 = await app.inject({ method: 'GET', url: '/api/articles?limit=999' })
    expect(res2.statusCode).toBe(200)

    // limit=2 → returns exactly 2
    const res3 = await app.inject({ method: 'GET', url: '/api/articles?limit=2' })
    expect(res3.json().articles.length).toBe(2)
    expect(res3.json().has_more).toBe(true)
  })

  it('clamps negative offset to 0', async () => {
    const feed = seedFeed()
    seedArticle(feed.id)

    const res = await app.inject({ method: 'GET', url: '/api/articles?offset=-10' })
    expect(res.statusCode).toBe(200)
    expect(res.json().articles).toHaveLength(1)
  })

  it('handles non-numeric limit/offset gracefully', async () => {
    const feed = seedFeed()
    seedArticle(feed.id)

    const res = await app.inject({ method: 'GET', url: '/api/articles?limit=abc&offset=xyz' })
    expect(res.statusCode).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// Category filter
// ---------------------------------------------------------------------------

describe('GET /api/articles?category_id', () => {
  it('filters articles by category', async () => {
    const cat = createCategory('Tech')
    const f1 = seedFeed({ category_id: cat.id, url: 'https://a.com' })
    const f2 = seedFeed({ url: 'https://b.com' })
    seedArticle(f1.id)
    seedArticle(f2.id)

    const res = await app.inject({
      method: 'GET',
      url: `/api/articles?category_id=${cat.id}`,
    })
    expect(res.json().articles).toHaveLength(1)
    expect(res.json().total).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Read filter
// ---------------------------------------------------------------------------

describe('GET /api/articles?read=1', () => {
  it('filters read articles', async () => {
    const feed = seedFeed()
    const artId = seedArticle(feed.id)
    seedArticle(feed.id)

    // Record a read
    await app.inject({ method: 'POST', url: `/api/articles/${artId}/read` })

    const res = await app.inject({ method: 'GET', url: '/api/articles?read=1' })
    expect(res.json().articles).toHaveLength(1)
    expect(res.json().articles[0].read_at).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// total_all: distinguish "no articles" from "all read"
// ---------------------------------------------------------------------------

describe('GET /api/articles?unread=1 — total_all field', () => {
  it('returns total_all when unread filter yields 0 results but articles exist', async () => {
    const feed = seedFeed()
    const artId1 = seedArticle(feed.id)
    const artId2 = seedArticle(feed.id)
    markArticleSeen(artId1, true)
    markArticleSeen(artId2, true)

    const res = await app.inject({ method: 'GET', url: '/api/articles?unread=1' })
    expect(res.statusCode).toBe(200)
    expect(res.json().articles).toHaveLength(0)
    expect(res.json().total).toBe(0)
    expect(res.json().total_all).toBe(2)
  })

  it('returns total_all scoped to category_id', async () => {
    const cat = createCategory('News')
    const f1 = seedFeed({ category_id: cat.id, url: 'https://a.com' })
    const f2 = seedFeed({ url: 'https://b.com' })
    const a1 = seedArticle(f1.id)
    seedArticle(f2.id) // different category — should not count
    markArticleSeen(a1, true)

    const res = await app.inject({
      method: 'GET',
      url: `/api/articles?unread=1&category_id=${cat.id}`,
    })
    expect(res.json().articles).toHaveLength(0)
    expect(res.json().total_all).toBe(1)
  })

  it('does not include total_all when there are unread articles', async () => {
    const feed = seedFeed()
    seedArticle(feed.id) // unread

    const res = await app.inject({ method: 'GET', url: '/api/articles?unread=1' })
    expect(res.json().articles).toHaveLength(1)
    expect(res.json().total_all).toBeUndefined()
  })

  it('does not include total_all when no articles at all', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/articles?unread=1' })
    expect(res.json().articles).toHaveLength(0)
    expect(res.json().total).toBe(0)
    // total_all is 0, so it should still be included (to confirm "truly empty")
    expect(res.json().total_all).toBe(0)
  })

  it('does not include total_all for non-unread queries', async () => {
    const feed = seedFeed()
    seedArticle(feed.id)

    const res = await app.inject({ method: 'GET', url: '/api/articles' })
    expect(res.json().total_all).toBeUndefined()
  })
})


// ---------------------------------------------------------------------------
// Keyset cursor pagination
// ---------------------------------------------------------------------------

type PageJson = { articles: { id: number; title: string }[]; has_more: boolean; next_cursor?: string; total: number }

async function getPage(url: string): Promise<PageJson> {
  const res = await app.inject({ method: 'GET', url })
  expect(res.statusCode).toBe(200)
  return res.json()
}

describe('GET /api/articles cursor pagination', () => {
  it('pages through all articles with ties and a null published_at boundary', async () => {
    const feed = seedFeed()
    const ids: number[] = []
    // 3 articles share a timestamp, 2 are older, 2 have no published_at
    for (let i = 0; i < 3; i++) ids.push(seedArticle(feed.id, { url: `https://e.com/t${i}`, published_at: '2025-03-01T00:00:00Z' }))
    for (let i = 0; i < 2; i++) ids.push(seedArticle(feed.id, { url: `https://e.com/o${i}`, published_at: '2025-01-01T00:00:00Z' }))
    for (let i = 0; i < 2; i++) ids.push(seedArticle(feed.id, { url: `https://e.com/n${i}`, published_at: null }))

    const seen: number[] = []
    let url = '/api/articles?limit=2&no_floor=1'
    for (let guard = 0; guard < 10; guard++) {
      const page = await getPage(url)
      seen.push(...page.articles.map(a => a.id))
      if (!page.has_more) {
        expect(page.next_cursor).toBeUndefined()
        break
      }
      expect(page.next_cursor).toBeTruthy()
      url = `/api/articles?limit=2&no_floor=1&cursor=${page.next_cursor}`
    }
    expect(seen).toHaveLength(7)
    expect(new Set(seen)).toEqual(new Set(ids))
    // ties and nulls are ordered by id DESC within their group
    expect(seen.slice(0, 3)).toEqual(ids.slice(0, 3).reverse())
    expect(seen.slice(5)).toEqual(ids.slice(5).reverse())
  })

  it('does not skip or duplicate when articles are marked read or inserted between pages', async () => {
    const feed = seedFeed()
    const ids: number[] = []
    for (let i = 0; i < 6; i++) ids.push(seedArticle(feed.id, { url: `https://e.com/a${i}`, published_at: `2025-02-0${i + 1}T00:00:00Z` }))
    // newest first: ids[5], ids[4], ...
    const first = await getPage('/api/articles?unread=1&limit=2')
    expect(first.articles.map(a => a.id)).toEqual([ids[5], ids[4]])

    // concurrent mark-read of already shown + upcoming articles, plus a brand-new newest article
    markArticleSeen(ids[5], true)
    markArticleSeen(ids[3], true)
    seedArticle(feed.id, { url: 'https://e.com/new', published_at: '2025-04-01T00:00:00Z' })

    const second = await getPage(`/api/articles?unread=1&limit=2&cursor=${first.next_cursor}`)
    expect(second.articles.map(a => a.id)).toEqual([ids[2], ids[1]])
    const third = await getPage(`/api/articles?unread=1&limit=2&cursor=${second.next_cursor}`)
    expect(third.articles.map(a => a.id)).toEqual([ids[0]])
    expect(third.has_more).toBe(false)
  })

  it('does not change total / floor counts when a cursor is given', async () => {
    const feed = seedFeed()
    for (let i = 0; i < 5; i++) seedArticle(feed.id, { url: `https://e.com/c${i}`, published_at: `2025-02-0${i + 1}T00:00:00Z` })
    const first = await getPage('/api/articles?limit=2&no_floor=1')
    const second = await getPage(`/api/articles?limit=2&no_floor=1&cursor=${first.next_cursor}`)
    expect(second.total).toBe(first.total)
  })

  it('supports read_at and liked_at orders', async () => {
    const feed = seedFeed()
    const a = seedArticle(feed.id, { url: 'https://e.com/r1' })
    const b = seedArticle(feed.id, { url: 'https://e.com/r2' })
    const c = seedArticle(feed.id, { url: 'https://e.com/r3' })
    for (const id of [a, b, c]) {
      await app.inject({ method: 'POST', url: `/api/articles/${id}/read` })
      await app.inject({ method: 'PATCH', url: `/api/articles/${id}/like`, headers: json, payload: { liked: true } })
    }
    for (const mode of ['read=1', 'liked=1']) {
      const p1 = await getPage(`/api/articles?${mode}&limit=2`)
      expect(p1.next_cursor).toBeTruthy()
      const p2 = await getPage(`/api/articles?${mode}&limit=2&cursor=${p1.next_cursor}`)
      expect(new Set([...p1.articles, ...p2.articles].map(x => x.id))).toEqual(new Set([a, b, c]))
      expect(p2.articles).toHaveLength(1)
    }
  })

  it('keeps sort=score offset-only (no next_cursor)', async () => {
    const feed = seedFeed()
    for (let i = 0; i < 3; i++) seedArticle(feed.id, { url: `https://e.com/s${i}` })
    const page = await getPage('/api/articles?sort=score&limit=2')
    expect(page.has_more).toBe(true)
    expect(page.next_cursor).toBeUndefined()
  })

  it('rejects an invalid cursor with 400', async () => {
    for (const bad of ['!!!', Buffer.from('{"v":1,"id":"x"}').toString('base64url'), Buffer.from('nope').toString('base64url')]) {
      const res = await app.inject({ method: 'GET', url: `/api/articles?cursor=${bad}` })
      expect(res.statusCode).toBe(400)
    }
  })

  it('still supports offset paging', async () => {
    const feed = seedFeed()
    for (let i = 0; i < 3; i++) seedArticle(feed.id, { url: `https://e.com/off${i}`, published_at: `2025-02-0${i + 1}T00:00:00Z` })
    const page = await getPage('/api/articles?limit=2&offset=2&no_floor=1')
    expect(page.articles).toHaveLength(1)
  })
})

describe('GET /api/labels/:id/articles cursor pagination', () => {
  it('pages with a cursor across ties and null published_at', async () => {
    const feed = seedFeed()
    const label = createLabel({ name: 'L', auto_summarize: false, exclusive: false, rules: [{ match_text: 'zzz', match_field: 'title', rule_type: 'or' }] })
    const ids = [
      seedArticle(feed.id, { title: 'zzz 1', url: 'https://e.com/l1', published_at: '2025-03-01T00:00:00Z' }),
      seedArticle(feed.id, { title: 'zzz 2', url: 'https://e.com/l2', published_at: '2025-03-01T00:00:00Z' }),
      seedArticle(feed.id, { title: 'zzz 3', url: 'https://e.com/l3', published_at: null }),
      seedArticle(feed.id, { title: 'zzz 4', url: 'https://e.com/l4', published_at: null }),
      seedArticle(feed.id, { title: 'zzz 5', url: 'https://e.com/l5', published_at: '2025-01-01T00:00:00Z' }),
    ]
    const seen: number[] = []
    let url = `/api/labels/${label.id}/articles?limit=2`
    for (let guard = 0; guard < 10; guard++) {
      const page = await getPage(url)
      seen.push(...page.articles.map(a => a.id))
      if (!page.has_more) break
      url = `/api/labels/${label.id}/articles?limit=2&cursor=${page.next_cursor}`
    }
    expect(seen).toEqual([ids[1], ids[0], ids[4], ids[3], ids[2]])

    const bad = await app.inject({ method: 'GET', url: `/api/labels/${label.id}/articles?cursor=bogus` })
    expect(bad.statusCode).toBe(400)
  })
})
