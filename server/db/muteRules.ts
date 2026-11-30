import { getDb } from './connection.js'
import { updateArticleLabels } from './labels.js'
import { deleteArticlesFromSearch, syncArticlesByFeedToSearch } from '../search/sync.js'
import type { MeiliArticleDoc } from '../search/client.js'
import {
  compileMuteRules,
  findMatchingRule,
  isMuteExempt,
  muteRuleKey,
  normalizeText,
  type CompiledMuteRule,
  type MuteRule,
} from '../../shared/muteRules.js'

export interface MuteRuleRow {
  id: number
  pattern: string
  whole_word: number
  feed_id: number | null
  created_at: string
}

export interface MuteRuleWithCount extends MuteRuleRow {
  /** Currently muted articles that this rule matches */
  muted_count: number
}

export class DuplicateMuteRuleError extends Error {
  constructor() {
    super('A mute rule with the same pattern, scope and word mode already exists')
    this.name = 'DuplicateMuteRuleError'
  }
}

const BATCH = 500
const MEILI_DOC_BATCH = 200

// --- CRUD ---

export function listMuteRules(): MuteRuleRow[] {
  return getDb().prepare('SELECT * FROM mute_rules ORDER BY id ASC').all() as MuteRuleRow[]
}

export function getMuteRule(id: number): MuteRuleRow | undefined {
  return getDb().prepare('SELECT * FROM mute_rules WHERE id = ?').get(id) as MuteRuleRow | undefined
}

function assertNotDuplicate(candidate: MuteRule, ignoreId?: number): void {
  const key = muteRuleKey(candidate)
  for (const r of listMuteRules()) {
    if (r.id !== ignoreId && muteRuleKey(r) === key) throw new DuplicateMuteRuleError()
  }
}

export function createMuteRule(data: { pattern: string; whole_word: boolean; feed_id: number | null }): MuteRuleRow {
  assertNotDuplicate({ pattern: data.pattern, whole_word: data.whole_word, feed_id: data.feed_id })
  const info = getDb().prepare(
    'INSERT INTO mute_rules (pattern, whole_word, feed_id) VALUES (?, ?, ?)',
  ).run(data.pattern, data.whole_word ? 1 : 0, data.feed_id)
  const rule = getMuteRule(Number(info.lastInsertRowid))!
  reevaluateMutes()
  return rule
}

export function updateMuteRule(
  id: number,
  data: { pattern?: string; whole_word?: boolean; feed_id?: number | null },
): MuteRuleRow | undefined {
  const existing = getMuteRule(id)
  if (!existing) return undefined
  const next = {
    pattern: data.pattern ?? existing.pattern,
    whole_word: data.whole_word ?? !!existing.whole_word,
    feed_id: data.feed_id !== undefined ? data.feed_id : existing.feed_id,
  }
  assertNotDuplicate(next, id)
  getDb().prepare('UPDATE mute_rules SET pattern = ?, whole_word = ?, feed_id = ? WHERE id = ?')
    .run(next.pattern, next.whole_word ? 1 : 0, next.feed_id, id)
  reevaluateMutes()
  return getMuteRule(id)
}

export function deleteMuteRule(id: number): boolean {
  const res = getDb().prepare('DELETE FROM mute_rules WHERE id = ?').run(id)
  if (res.changes === 0) return false
  reevaluateMutes()
  return true
}

// --- Evaluation ---

export function loadCompiledMuteRules(): CompiledMuteRule[] {
  return compileMuteRules(listMuteRules())
}

function isClipFeedId(feedId: number): boolean {
  const row = getDb().prepare('SELECT type FROM feeds WHERE id = ?').get(feedId) as { type: string } | undefined
  return row?.type === 'clip'
}

/** Should a freshly inserted article be muted? (clip feed articles never are) */
export function shouldMuteNewArticle(feedId: number, title: string): boolean {
  const rules = loadCompiledMuteRules()
  if (rules.length === 0) return false
  if (isClipFeedId(feedId)) return false
  return findMatchingRule(title, feedId, rules) !== undefined
}

/** True when the article is currently muted (and not purged). */
export function isArticleMuted(articleId: number): boolean {
  return !!getDb().prepare('SELECT 1 FROM articles WHERE id = ? AND muted_at IS NOT NULL').get(articleId)
}

interface EvalRow {
  id: number
  title: string
  feed_id: number
  muted_at: string | null
  bookmarked_at: string | null
  liked_at: string | null
  is_clip: number
}

/** Read only what evaluation needs (never full_text) for all non-purged articles. */
function loadEvalRows(): EvalRow[] {
  return getDb().prepare(`
    SELECT a.id, a.title, a.feed_id, a.muted_at, a.bookmarked_at, a.liked_at,
           (f.type = 'clip') AS is_clip
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE a.purged_at IS NULL
  `).all() as EvalRow[]
}

function shouldBeMuted(row: EvalRow, rules: CompiledMuteRule[]): boolean {
  if (rules.length === 0) return false
  if (isMuteExempt(row, !!row.is_clip)) return false
  return findMatchingRule(row.title, row.feed_id, rules) !== undefined
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * Bring muted_at of all non-purged articles in line with the current rules.
 * The flag updates run in one transaction. Label memberships and the search
 * index are synced afterwards (muted documents are removed, unmuted re-added).
 */
export function reevaluateMutes(): { muted: number; unmuted: number } {
  const db = getDb()
  const rules = loadCompiledMuteRules()
  const toMute: number[] = []
  const toUnmute: number[] = []
  for (const row of loadEvalRows()) {
    const want = shouldBeMuted(row, rules)
    if (want && !row.muted_at) toMute.push(row.id)
    else if (!want && row.muted_at) toUnmute.push(row.id)
  }
  if (toMute.length === 0 && toUnmute.length === 0) return { muted: 0, unmuted: 0 }

  db.transaction(() => {
    for (const batch of chunks(toMute, BATCH)) {
      const ph = batch.map(() => '?').join(',')
      db.prepare(`UPDATE articles SET muted_at = datetime('now') WHERE id IN (${ph})`).run(...batch)
      db.prepare(`DELETE FROM article_labels WHERE article_id IN (${ph})`).run(...batch)
    }
    for (const batch of chunks(toUnmute, BATCH)) {
      const ph = batch.map(() => '?').join(',')
      db.prepare(`UPDATE articles SET muted_at = NULL WHERE id IN (${ph})`).run(...batch)
    }
  })()

  // Unmuted articles regain their label memberships
  for (const id of toUnmute) updateArticleLabels(id)

  syncMuteChangesToSearch(toMute, toUnmute)
  return { muted: toMute.length, unmuted: toUnmute.length }
}

function syncMuteChangesToSearch(muted: number[], unmuted: number[]): void {
  for (const batch of chunks(muted, BATCH)) deleteArticlesFromSearch(batch)
  const db = getDb()
  for (const batch of chunks(unmuted, MEILI_DOC_BATCH)) {
    const ph = batch.map(() => '?').join(',')
    const rows = db.prepare(`
      SELECT id, feed_id, category_id, title,
             COALESCE(full_text, '') AS full_text,
             COALESCE(full_text_translated, '') AS full_text_translated,
             lang,
             COALESCE(CAST(strftime('%s', published_at) AS INTEGER), 0) AS published_at,
             COALESCE(score, 0) AS score,
             (seen_at IS NULL) AS is_unread,
             (liked_at IS NOT NULL) AS is_liked,
             (bookmarked_at IS NOT NULL) AS is_bookmarked
      FROM active_articles WHERE id IN (${ph})
    `).all(...batch) as MeiliArticleDoc[]
    syncArticlesByFeedToSearch(rows.map(r => ({
      ...r,
      is_unread: Boolean(r.is_unread),
      is_liked: Boolean(r.is_liked),
      is_bookmarked: Boolean(r.is_bookmarked),
    })))
  }
}

/** Remove the muted flag from one article (used when it becomes exempt, e.g. bookmarked). */
export function unmuteArticle(articleId: number): void {
  const res = getDb().prepare('UPDATE articles SET muted_at = NULL WHERE id = ? AND muted_at IS NOT NULL').run(articleId)
  if (res.changes === 0) return
  updateArticleLabels(articleId)
  syncMuteChangesToSearch([], [articleId])
}

// --- Counts and preview ---

/** muted_count per rule: currently muted (non-purged) articles the rule matches. */
export function listMuteRulesWithCounts(): MuteRuleWithCount[] {
  const rules = listMuteRules()
  if (rules.length === 0) return []
  const muted = getDb().prepare(
    'SELECT title, feed_id FROM articles WHERE muted_at IS NOT NULL AND purged_at IS NULL',
  ).all() as { title: string; feed_id: number }[]
  const compiled = rules.map(r => compileMuteRules([r])[0])
  const counts = rules.map(() => 0)
  for (const m of muted) {
    const nt = normalizeText(m.title)
    compiled.forEach((c, i) => {
      if (c && findMatchingRule(m.title, m.feed_id, [c], nt)) counts[i]++
    })
  }
  return rules.map((r, i) => ({ ...r, muted_count: counts[i] }))
}

/** What a rule would newly hide: visible, non-exempt articles that match. Nothing is saved. */
export function previewMuteRule(rule: { pattern: string; whole_word: boolean; feed_id: number | null }): {
  count: number
  unread_count: number
  samples: string[]
} {
  const compiled = compileMuteRules([{ pattern: rule.pattern, whole_word: rule.whole_word, feed_id: rule.feed_id }])
  if (compiled.length === 0) return { count: 0, unread_count: 0, samples: [] }
  const rows = getDb().prepare(`
    SELECT a.title, a.feed_id, a.seen_at, a.bookmarked_at, a.liked_at, (f.type = 'clip') AS is_clip
    FROM active_articles a JOIN feeds f ON f.id = a.feed_id
    ${rule.feed_id != null ? 'WHERE a.feed_id = ?' : ''}
    ORDER BY a.published_at DESC
  `).all(...(rule.feed_id != null ? [rule.feed_id] : [])) as {
    title: string; feed_id: number; seen_at: string | null
    bookmarked_at: string | null; liked_at: string | null; is_clip: number
  }[]
  let count = 0
  let unread = 0
  const samples: string[] = []
  for (const r of rows) {
    if (isMuteExempt(r, !!r.is_clip)) continue
    if (!findMatchingRule(r.title, r.feed_id, compiled)) continue
    count++
    if (!r.seen_at) unread++
    if (samples.length < 5) samples.push(r.title)
  }
  return { count, unread_count: unread, samples }
}
