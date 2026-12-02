import { describe, it, expect, beforeEach } from 'vitest'
import { setupTestDb } from '../__tests__/helpers/testDb.js'
import {
  createFeed, ensureClipFeed, insertArticle, getArticles, getArticleById, getArticleByUrl,
  getExistingArticleUrls, getRetryArticles, getArticlesNeedingRefresh, purgeExpiredArticles,
  markArticleBookmarked, markArticleLiked, createMuteRule, updateMuteRule, deleteMuteRule,
  listMuteRulesWithCounts, previewMuteRule, getFeeds, getDb, createLabel, getLabels,
  DuplicateMuteRuleError, InvalidMuteRuleScopeError, createCategory, updateFeed, deleteCategory,
  getArticlesByLabel, getMuteContext,
} from '../db.js'

beforeEach(() => setupTestDb())

let n = 0
function feed(name = 'Feed') {
  return createFeed({ name, url: `https://example.com/${name}/${n++}` }).id
}
function art(feedId: number, title: string, extra: Partial<Parameters<typeof insertArticle>[0]> = {}) {
  return insertArticle({ feed_id: feedId, title, url: `https://example.com/a/${n++}`, published_at: '2025-01-01T00:00:00Z', full_text: 'body', ...extra })
}
const mutedAt = (id: number) => (getDb().prepare('SELECT muted_at FROM articles WHERE id = ?').get(id) as { muted_at: string | null }).muted_at
const listIds = () => getArticles({ limit: 100, offset: 0 }).articles.map(a => a.id)

describe('migration and view', () => {
  it('creates the table, column and views', () => {
    const names = (getDb().prepare("SELECT name FROM sqlite_master WHERE name IN ('mute_rules','active_articles','unpurged_articles')").all() as { name: string }[]).map(r => r.name)
    expect(names.sort()).toEqual(['active_articles', 'mute_rules', 'unpurged_articles'])
    const cols = (getDb().prepare('PRAGMA table_info(articles)').all() as { name: string }[]).map(c => c.name)
    expect(cols).toContain('muted_at')
  })

  it('active_articles hides muted rows, unpurged_articles does not', () => {
    const f = feed()
    const a = art(f, 'hello')
    getDb().prepare("UPDATE articles SET muted_at = datetime('now') WHERE id = ?").run(a)
    expect((getDb().prepare('SELECT COUNT(*) c FROM active_articles').get() as { c: number }).c).toBe(0)
    expect((getDb().prepare('SELECT COUNT(*) c FROM unpurged_articles').get() as { c: number }).c).toBe(1)
  })

  it('keeps the partial indexes usable for list queries', () => {
    const plan = (getDb().prepare(`EXPLAIN QUERY PLAN SELECT a.id FROM active_articles a WHERE a.feed_id = 1 ORDER BY a.published_at DESC LIMIT 5`).all() as { detail: string }[]).map(r => r.detail).join('|')
    expect(plan).toContain('idx_articles_active_feed_published')
  })
})

describe('insert', () => {
  it('mutes matching new articles and hides them from lists, counts and feeds', () => {
    const f = feed()
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    const bad = art(f, 'Fußball-WM: Die Spiele')
    const good = art(f, 'Politik heute')
    expect(mutedAt(bad)).not.toBeNull()
    expect(mutedAt(good)).toBeNull()
    expect(listIds()).toEqual([good])
    expect(getFeeds()[0].unread_count).toBe(1)
  })

  it('does not mute in the clip feed', () => {
    const clip = ensureClipFeed()
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    const id = art(clip.id, 'Fußball')
    expect(mutedAt(id)).toBeNull()
  })

  it('applies feed scoped rules only to that feed', () => {
    const a = feed('a'); const b = feed('b')
    createMuteRule({ pattern: 'Sport', whole_word: true, feed_id: a })
    expect(mutedAt(art(a, 'Sport heute'))).not.toBeNull()
    expect(mutedAt(art(b, 'Sport heute'))).toBeNull()
  })

  it('gives muted articles no label membership', () => {
    const f = feed()
    createLabel({ name: 'L', auto_summarize: false, exclusive: false, rules: [{ match_text: 'Fußball', match_field: 'title', rule_type: 'or' }] })
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    const id = art(f, 'Fußball live')
    expect((getDb().prepare('SELECT COUNT(*) c FROM article_labels WHERE article_id = ?').get(id) as { c: number }).c).toBe(0)
    deleteMuteRule(1)
    expect(getLabels()[0].article_count).toBe(1)
  })
})

describe('re-evaluation', () => {
  it('mutes existing articles on rule create and unmutes on delete', () => {
    const f = feed()
    const a = art(f, 'KI übernimmt'); const b = art(f, 'Kino heute')
    const rule = createMuteRule({ pattern: 'ki', whole_word: true, feed_id: null })
    expect(mutedAt(a)).not.toBeNull()
    expect(mutedAt(b)).toBeNull()
    expect(deleteMuteRule(rule.id)).toBe(true)
    expect(mutedAt(a)).toBeNull()
  })

  it('keeps articles muted that another rule still matches', () => {
    const f = feed()
    const a = art(f, 'KI und Roboter')
    const r1 = createMuteRule({ pattern: 'KI', whole_word: true, feed_id: null })
    createMuteRule({ pattern: 'Roboter', whole_word: true, feed_id: null })
    deleteMuteRule(r1.id)
    expect(mutedAt(a)).not.toBeNull()
  })

  it('re-evaluates on update', () => {
    const f = feed()
    const a = art(f, 'Alpha'); const b = art(f, 'Beta')
    const r = createMuteRule({ pattern: 'Alpha', whole_word: true, feed_id: null })
    updateMuteRule(r.id, { pattern: 'Beta' })
    expect(mutedAt(a)).toBeNull()
    expect(mutedAt(b)).not.toBeNull()
  })

  it('never mutes bookmarked, liked or clip articles', () => {
    const f = feed(); const clip = ensureClipFeed()
    const bm = art(f, 'Fußball A'); const lk = art(f, 'Fußball B'); const cl = art(clip.id, 'Fußball C'); const plain = art(f, 'Fußball D')
    markArticleBookmarked(bm, true); markArticleLiked(lk, true)
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    expect([bm, lk, cl].map(mutedAt)).toEqual([null, null, null])
    expect(mutedAt(plain)).not.toBeNull()
  })

  it('unmutes a muted article when it gets bookmarked', () => {
    const f = feed()
    const id = art(f, 'Fußball E')
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    markArticleBookmarked(id, true)
    expect(mutedAt(id)).toBeNull()
  })

  it('reports muted_count per rule and previews without saving', () => {
    const f = feed()
    art(f, 'KI hier'); art(f, 'KI dort'); art(f, 'Etwas anderes')
    const preview = previewMuteRule({ pattern: 'KI', whole_word: true, feed_id: null })
    expect(preview.count).toBe(2)
    expect(preview.unread_count).toBe(2)
    expect(preview.samples).toHaveLength(2)
    expect(listMuteRulesWithCounts()).toEqual([])
    createMuteRule({ pattern: 'KI', whole_word: true, feed_id: null })
    expect(listMuteRulesWithCounts()[0].muted_count).toBe(2)
  })

  it('rejects duplicates by normalised pattern', () => {
    createMuteRule({ pattern: 'KI', whole_word: true, feed_id: null })
    expect(() => createMuteRule({ pattern: ' ki ', whole_word: true, feed_id: null })).toThrow(DuplicateMuteRuleError)
    expect(() => createMuteRule({ pattern: 'ki', whole_word: false, feed_id: null })).not.toThrow()
  })
})

describe('audit: queries that must still see muted articles', () => {
  it('dedupe, direct link and by-id still find muted articles', () => {
    const f = feed()
    const url = 'https://example.com/muted-one'
    const id = art(f, 'Fußball', { url })
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    expect(getExistingArticleUrls([url]).has(url)).toBe(true)
    expect(getArticleById(id)?.id).toBe(id)
    expect(getArticleByUrl(url)?.id).toBe(id)
    expect(() => art(f, 'again', { url })).toThrow(/UNIQUE/)
  })

  it('retry and refresh skip muted articles', () => {
    const f = feed()
    const id = art(f, 'Fußball', { full_text: null, last_error: 'boom' })
    expect(getRetryArticles().map(a => a.id)).toContain(id)
    expect(getArticlesNeedingRefresh(f, 100).map(a => a.id)).toContain(id)
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    expect(getRetryArticles().map(a => a.id)).not.toContain(id)
    expect(getArticlesNeedingRefresh(f, 100).map(a => a.id)).not.toContain(id)
  })

  it('retention purge still purges muted articles', () => {
    const f = feed()
    const id = art(f, 'Fußball')
    createMuteRule({ pattern: 'Fußball', whole_word: true, feed_id: null })
    getDb().prepare("UPDATE articles SET fetched_at = datetime('now', '-100 days') WHERE id = ?").run(id)
    expect(purgeExpiredArticles(30, 30).purged).toBe(1)
    expect(getDb().prepare('SELECT purged_at FROM articles WHERE id = ?').get(id)).not.toEqual({ purged_at: null })
  })
})

describe('category scope', () => {
  it('mutes only articles of feeds in that category, and follows feed moves', () => {
    const cat = createCategory('Sport')
    const inCat = createFeed({ name: 'A', url: `https://example.com/c${n++}`, category_id: cat.id }).id
    const other = feed('B')
    createMuteRule({ pattern: 'Fußball', whole_word: true, category_id: cat.id })
    const a = art(inCat, 'Fußball live')
    const b = art(other, 'Fußball live')
    expect(mutedAt(a)).not.toBeNull()
    expect(mutedAt(b)).toBeNull()
    updateFeed(inCat, { category_id: null })
    expect(mutedAt(a)).toBeNull()
    updateFeed(other, { category_id: cat.id })
    expect(mutedAt(b)).not.toBeNull()
  })

  it('unhides articles when the category is deleted', () => {
    const cat = createCategory('Sport')
    const f = createFeed({ name: 'A', url: `https://example.com/c${n++}`, category_id: cat.id }).id
    createMuteRule({ pattern: 'Fußball', whole_word: true, category_id: cat.id })
    const a = art(f, 'Fußball live')
    expect(mutedAt(a)).not.toBeNull()
    deleteCategory(cat.id)
    expect(mutedAt(a)).toBeNull()
  })
})

describe('scope validation', () => {
  it('rejects more than one scope', () => {
    const f = feed()
    const cat = createCategory('X')
    expect(() => createMuteRule({ pattern: 'abc', whole_word: true, feed_id: f, category_id: cat.id })).toThrow(InvalidMuteRuleScopeError)
    const rule = createMuteRule({ pattern: 'abc', whole_word: true, feed_id: f })
    expect(() => updateMuteRule(rule.id, { category_id: cat.id, feed_id: f })).toThrow(InvalidMuteRuleScopeError)
  })

  it('replaces the scope on update and treats scopes as distinct for duplicates', () => {
    const f = feed()
    const cat = createCategory('X')
    const r1 = createMuteRule({ pattern: 'abc', whole_word: true, feed_id: f })
    createMuteRule({ pattern: 'abc', whole_word: true, category_id: cat.id })
    const upd = updateMuteRule(r1.id, { label_id: null, feed_id: null, category_id: null })!
    expect(upd.feed_id).toBeNull()
    expect(() => updateMuteRule(upd.id, { category_id: cat.id })).toThrow(DuplicateMuteRuleError)
  })
})

describe('label scope', () => {
  const mkLabel = () => createLabel({ name: 'L', auto_summarize: false, exclusive: false, rules: [{ match_text: 'Fußball', match_field: 'title', rule_type: 'or' }] })
  const inLabel = (labelId: number, articleId: number) =>
    !!getDb().prepare('SELECT 1 FROM article_labels WHERE label_id = ? AND article_id = ?').get(labelId, articleId)

  it('keeps matching articles out of the label only, they stay visible elsewhere', () => {
    const f = feed()
    const label = mkLabel()
    const a = art(f, 'Fußball: Bundesliga')
    const b = art(f, 'Fußball: Handball Tipps')
    expect(inLabel(label.id, a)).toBe(true)
    createMuteRule({ pattern: 'Handball', whole_word: true, label_id: label.id })
    expect(inLabel(label.id, a)).toBe(true)
    expect(inLabel(label.id, b)).toBe(false)
    expect(mutedAt(b)).toBeNull()
    expect(listIds()).toContain(b)
    expect(getLabels()[0].article_count).toBe(1)
    expect(getArticlesByLabel(label.id, { limit: 10, offset: 0 }).items.map(i => i.id)).toEqual([a])
  })

  it('applies to new articles, ignores other labels, and is undone by deleting the rule', () => {
    const f = feed()
    const label = mkLabel()
    const other = createLabel({ name: 'O', auto_summarize: false, exclusive: false, rules: [{ match_text: 'Fußball', match_field: 'title', rule_type: 'or' }] })
    const rule = createMuteRule({ pattern: 'Handball', whole_word: true, label_id: label.id })
    const c = art(f, 'Fußball und Handball')
    expect(inLabel(label.id, c)).toBe(false)
    expect(inLabel(other.id, c)).toBe(true)
    deleteMuteRule(rule.id)
    expect(inLabel(label.id, c)).toBe(true)
  })

  it('does not exclude bookmarked articles', () => {
    const f = feed()
    const label = mkLabel()
    createMuteRule({ pattern: 'Handball', whole_word: true, label_id: label.id })
    const a = art(f, 'Fußball Handball')
    expect(inLabel(label.id, a)).toBe(false)
    markArticleBookmarked(a, true)
    expect(inLabel(label.id, a)).toBe(true)
  })

  it('updating the rule recomputes membership; counts and preview reflect it', () => {
    const f = feed()
    const label = mkLabel()
    const a = art(f, 'Fußball Handball')
    const b = art(f, 'Fußball Tennis')
    expect(previewMuteRule({ pattern: 'Handball', whole_word: true, label_id: label.id })).toMatchObject({ count: 1, samples: ['Fußball Handball'] })
    const rule = createMuteRule({ pattern: 'Handball', whole_word: true, label_id: label.id })
    expect(listMuteRulesWithCounts()[0].muted_count).toBe(1)
    updateMuteRule(rule.id, { pattern: 'Tennis' })
    expect(inLabel(label.id, a)).toBe(true)
    expect(inLabel(label.id, b)).toBe(false)
  })

  it('offers category and current labels as scope choices', () => {
    const cat = createCategory('Sport')
    const fid = createFeed({ name: 'A', url: `https://example.com/c${n++}`, category_id: cat.id }).id
    const label = mkLabel()
    const a = art(fid, 'Fußball')
    const ctx = getMuteContext(a)!
    expect(ctx.category).toEqual({ id: cat.id, name: 'Sport', feed_ids: [fid] })
    expect(ctx.labels).toEqual([{ id: label.id, name: 'L' }])
    expect(getMuteContext(99999)).toBeUndefined()
  })
})
