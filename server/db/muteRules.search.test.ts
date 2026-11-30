import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setupTestDb } from '../__tests__/helpers/testDb.js'

const { del, add, single } = vi.hoisted(() => ({ del: vi.fn(), add: vi.fn(), single: vi.fn() }))

vi.mock('../search/sync.js', () => ({
  deleteArticlesFromSearch: del,
  syncArticlesByFeedToSearch: add,
  syncArticleToSearch: single,
  deleteArticleFromSearch: vi.fn(),
  syncArticleScoreToSearch: vi.fn(),
  syncArticleFiltersToSearch: vi.fn(),
  isSearchReady: () => true,
  ensureSearchIndex: vi.fn(),
  rebuildSearchIndex: vi.fn(),
  syncAllScoredArticlesToSearch: vi.fn(),
}))

import { createFeed, insertArticle, createMuteRule, deleteMuteRule, getDb } from '../db.js'
import { detectAndStoreSimilarArticles } from '../similarity.js'

beforeEach(() => {
  setupTestDb()
  vi.clearAllMocks()
})

describe('mute rules and the search index', () => {
  it('removes muted documents and re-adds unmuted ones', () => {
    const feed = createFeed({ name: 'F', url: 'https://example.com/f' }).id
    const a = insertArticle({ feed_id: feed, title: 'Fußball live', url: 'https://example.com/1', published_at: null, full_text: 'body' })
    insertArticle({ feed_id: feed, title: 'Politik', url: 'https://example.com/2', published_at: null })
    single.mockClear()

    const rule = createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    expect(del).toHaveBeenCalledWith([a])

    deleteMuteRule(rule.id)
    const docs = add.mock.calls[0][0] as { id: number; full_text: string; is_unread: boolean }[]
    expect(docs.map(d => d.id)).toEqual([a])
    expect(docs[0]).toMatchObject({ full_text: 'body', is_unread: true })
  })

  it('does not index muted articles on insert', () => {
    const feed = createFeed({ name: 'F', url: 'https://example.com/f' }).id
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    single.mockClear()
    insertArticle({ feed_id: feed, title: 'Fußball live', url: 'https://example.com/1', published_at: null })
    expect(single).not.toHaveBeenCalled()
    insertArticle({ feed_id: feed, title: 'Wetter', url: 'https://example.com/2', published_at: null })
    expect(single).toHaveBeenCalledTimes(1)
  })

  it('skips similarity detection for muted articles', async () => {
    const feed = createFeed({ name: 'F', url: 'https://example.com/f' }).id
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    const id = insertArticle({ feed_id: feed, title: 'Fußball live', url: 'https://example.com/1', published_at: null })
    expect(getDb().prepare('SELECT muted_at FROM articles WHERE id = ?').get(id)).toBeTruthy()
    // Would throw on the unmocked Meilisearch client if it got past the guard
    await expect(detectAndStoreSimilarArticles(id, 'Fußball live', feed, null)).resolves.toBeUndefined()
  })
})
