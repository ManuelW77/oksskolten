import { getDb } from './connection.js'
import { updateArticleLabels, rebuildMembershipsForLabels, buildRulesWhere } from './labels.js'
import { deleteArticlesFromSearch, syncArticlesByFeedToSearch } from '../search/sync.js'
import type { LabelRule } from '../../shared/types.js'
import type { MeiliArticleDoc } from '../search/client.js'
import {
  compileMuteRules,
  countScopes,
  findLabelMuteRule,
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
  category_id: number | null
  label_id: number | null
  created_at: string
}

export interface MuteRuleWithCount extends MuteRuleRow {
  /**
   * feed/category/all scope: currently muted articles that this rule matches.
   * label scope: articles kept out of the label by this rule.
   */
  muted_count: number
}

export interface MuteRuleInput {
  pattern: string
  whole_word: boolean
  feed_id?: number | null
  category_id?: number | null
  label_id?: number | null
}

export class InvalidMuteRuleScopeError extends Error {
  constructor() {
    super('At most one of feed_id, category_id and label_id may be set')
    this.name = 'InvalidMuteRuleScopeError'
  }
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

/** Label ids whose membership depends on this rule. */
function labelsOf(...rules: Array<Pick<MuteRuleRow, 'label_id'> | undefined>): number[] {
  return [...new Set(rules.map(r => r?.label_id).filter((v): v is number => v != null))]
}

export function createMuteRule(data: MuteRuleInput): MuteRuleRow {
  const candidate = { ...data, feed_id: data.feed_id ?? null, category_id: data.category_id ?? null, label_id: data.label_id ?? null }
  if (countScopes(candidate) > 1) throw new InvalidMuteRuleScopeError()
  assertNotDuplicate(candidate)
  const info = getDb().prepare(
    'INSERT INTO mute_rules (pattern, whole_word, feed_id, category_id, label_id) VALUES (?, ?, ?, ?, ?)',
  ).run(candidate.pattern, candidate.whole_word ? 1 : 0, candidate.feed_id, candidate.category_id, candidate.label_id)
  const rule = getMuteRule(Number(info.lastInsertRowid))!
  reevaluateMutes()
  rebuildMembershipsForLabels(labelsOf(rule))
  return rule
}

export function updateMuteRule(
  id: number,
  data: Partial<MuteRuleInput>,
): MuteRuleRow | undefined {
  const existing = getMuteRule(id)
  if (!existing) return undefined
  // Passing any scope field replaces the whole scope (unspecified scope fields become null)
  const scopeGiven = data.feed_id !== undefined || data.category_id !== undefined || data.label_id !== undefined
  const next = {
    pattern: data.pattern ?? existing.pattern,
    whole_word: data.whole_word ?? !!existing.whole_word,
    feed_id: scopeGiven ? data.feed_id ?? null : existing.feed_id,
    category_id: scopeGiven ? data.category_id ?? null : existing.category_id,
    label_id: scopeGiven ? data.label_id ?? null : existing.label_id,
  }
  if (countScopes(next) > 1) throw new InvalidMuteRuleScopeError()
  assertNotDuplicate(next, id)
  getDb().prepare('UPDATE mute_rules SET pattern = ?, whole_word = ?, feed_id = ?, category_id = ?, label_id = ? WHERE id = ?')
    .run(next.pattern, next.whole_word ? 1 : 0, next.feed_id, next.category_id, next.label_id, id)
  reevaluateMutes()
  const updated = getMuteRule(id)
  rebuildMembershipsForLabels(labelsOf(existing, updated))
  return updated
}

export function deleteMuteRule(id: number): boolean {
  const existing = getMuteRule(id)
  const res = getDb().prepare('DELETE FROM mute_rules WHERE id = ?').run(id)
  if (res.changes === 0) return false
  reevaluateMutes()
  rebuildMembershipsForLabels(labelsOf(existing))
  return true
}

// --- Evaluation ---

export function loadCompiledMuteRules(): CompiledMuteRule[] {
  return compileMuteRules(listMuteRules())
}

/** Should a freshly inserted article be muted? (clip feed articles never are) */
export function shouldMuteNewArticle(feedId: number, title: string): boolean {
  const rules = loadCompiledMuteRules()
  if (rules.length === 0) return false
  const feed = getDb().prepare('SELECT type, category_id FROM feeds WHERE id = ?').get(feedId) as
    { type: string; category_id: number | null } | undefined
  if (feed?.type === 'clip') return false
  return findMatchingRule(title, { feedId, categoryId: feed?.category_id ?? null }, rules) !== undefined
}

/** True when at least one label-scoped rule exists. */
export function hasLabelMuteRules(): boolean {
  return !!getDb().prepare('SELECT 1 FROM mute_rules WHERE label_id IS NOT NULL LIMIT 1').get()
}

/** True when at least one category-scoped rule exists. */
export function hasCategoryMuteRules(): boolean {
  return !!getDb().prepare('SELECT 1 FROM mute_rules WHERE category_id IS NOT NULL LIMIT 1').get()
}

/** True when the article is currently muted (and not purged). */
export function isArticleMuted(articleId: number): boolean {
  return !!getDb().prepare('SELECT 1 FROM articles WHERE id = ? AND muted_at IS NOT NULL').get(articleId)
}

interface EvalRow {
  id: number
  title: string
  feed_id: number
  category_id: number | null
  muted_at: string | null
  bookmarked_at: string | null
  liked_at: string | null
  is_clip: number
}

/** Read only what evaluation needs (never full_text) for all non-purged articles. */
function loadEvalRows(): EvalRow[] {
  return getDb().prepare(`
    SELECT a.id, a.title, a.feed_id, a.category_id, a.muted_at, a.bookmarked_at, a.liked_at,
           (f.type = 'clip') AS is_clip
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE a.purged_at IS NULL
  `).all() as EvalRow[]
}

function shouldBeMuted(row: EvalRow, rules: CompiledMuteRule[]): boolean {
  if (rules.length === 0) return false
  if (isMuteExempt(row, !!row.is_clip)) return false
  return findMatchingRule(row.title, { feedId: row.feed_id, categoryId: row.category_id }, rules) !== undefined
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
  if (res.changes === 0) {
    // Exempt articles are also never kept out of a label by a label-scoped rule
    if (hasLabelMuteRules()) updateArticleLabels(articleId)
    return
  }
  updateArticleLabels(articleId)
  syncMuteChangesToSearch([], [articleId])
}

// --- Counts and preview ---

interface CountRow {
  id: number
  title: string
  feed_id: number
  category_id: number | null
  bookmarked_at: string | null
  liked_at: string | null
  is_clip: number
}

/** Label rules (title/full_text matchers) of one label as a SQL WHERE on alias `a`. */
function labelRulesClause(labelId: number): { clause: string; args: string[] } {
  const rules = getDb().prepare('SELECT * FROM label_rules WHERE label_id = ? ORDER BY id ASC').all(labelId) as LabelRule[]
  return buildRulesWhere(rules, 'a')
}

/**
 * muted_count per rule. Feed/category/all: currently muted (non-purged)
 * articles the rule matches. Label: articles that match the label's own rules
 * but are kept out by this rule (exempt articles are never excluded).
 */
export function listMuteRulesWithCounts(): MuteRuleWithCount[] {
  const rules = listMuteRules()
  if (rules.length === 0) return []
  const db = getDb()
  const counts = rules.map(() => 0)
  const compiled = rules.map(r => compileMuteRules([r])[0])

  const muted = db.prepare(
    'SELECT title, feed_id, category_id FROM articles WHERE muted_at IS NOT NULL AND purged_at IS NULL',
  ).all() as { title: string; feed_id: number; category_id: number | null }[]
  for (const m of muted) {
    const nt = normalizeText(m.title)
    compiled.forEach((c, i) => {
      if (c && c.labelId === null && findMatchingRule(m.title, { feedId: m.feed_id, categoryId: m.category_id }, [c], nt)) counts[i]++
    })
  }

  rules.forEach((r, i) => {
    const c = compiled[i]
    if (r.label_id === null || !c) return
    const { clause, args } = labelRulesClause(r.label_id)
    const rows = db.prepare(`
      SELECT a.title, a.bookmarked_at, a.liked_at, (f.type = 'clip') AS is_clip
      FROM active_articles a JOIN feeds f ON f.id = a.feed_id
      WHERE (${clause})
    `).all(...args) as CountRow[]
    for (const row of rows) {
      if (isMuteExempt(row, !!row.is_clip)) continue
      if (findLabelMuteRule(row.title, r.label_id, [c])) counts[i]++
    }
  })
  return rules.map((r, i) => ({ ...r, muted_count: counts[i] }))
}

/**
 * What a rule would newly hide (feed/category/all) or remove from its label
 * (label scope): visible, non-exempt articles that match. Nothing is saved.
 */
export function previewMuteRule(rule: MuteRuleInput): {
  count: number
  unread_count: number
  samples: string[]
} {
  const compiled = compileMuteRules([{
    pattern: rule.pattern, whole_word: rule.whole_word,
    feed_id: rule.feed_id ?? null, category_id: rule.category_id ?? null, label_id: rule.label_id ?? null,
  }])
  if (compiled.length === 0) return { count: 0, unread_count: 0, samples: [] }

  let where = ''
  let join = ''
  const args: number[] = []
  if (rule.label_id != null) {
    join = 'JOIN article_labels al ON al.article_id = a.id'
    where = 'WHERE al.label_id = ?'
    args.push(rule.label_id)
  } else if (rule.feed_id != null) {
    where = 'WHERE a.feed_id = ?'
    args.push(rule.feed_id)
  } else if (rule.category_id != null) {
    where = 'WHERE a.category_id = ?'
    args.push(rule.category_id)
  }
  const rows = getDb().prepare(`
    SELECT a.title, a.feed_id, a.category_id, a.seen_at, a.bookmarked_at, a.liked_at, (f.type = 'clip') AS is_clip
    FROM active_articles a JOIN feeds f ON f.id = a.feed_id
    ${join}
    ${where}
    ORDER BY a.published_at DESC
  `).all(...args) as {
    title: string; feed_id: number; category_id: number | null; seen_at: string | null
    bookmarked_at: string | null; liked_at: string | null; is_clip: number
  }[]
  let count = 0
  let unread = 0
  const samples: string[] = []
  for (const r of rows) {
    if (isMuteExempt(r, !!r.is_clip)) continue
    const hit = rule.label_id != null
      ? findLabelMuteRule(r.title, rule.label_id, compiled)
      : findMatchingRule(r.title, { feedId: r.feed_id, categoryId: r.category_id }, compiled)
    if (!hit) continue
    count++
    if (!r.seen_at) unread++
    if (samples.length < 5) samples.push(r.title)
  }
  return { count, unread_count: unread, samples }
}

/** Articles of a feed/category move: re-check category-scoped rules. Cheap no-op without such rules. */
export function reevaluateMutesIfCategoryRules(): void {
  if (hasCategoryMuteRules()) reevaluateMutes()
}

/**
 * Scope choices for the mute dialog of one article: the category of its feed
 * (with all feed ids of that category, for client-side list updates) and the
 * labels the article currently belongs to.
 */
export function getMuteContext(articleId: number): {
  category: { id: number; name: string; feed_ids: number[] } | null
  labels: { id: number; name: string }[]
} | undefined {
  const db = getDb()
  const art = db.prepare('SELECT feed_id FROM articles WHERE id = ?').get(articleId) as { feed_id: number } | undefined
  if (!art) return undefined
  const cat = db.prepare(`
    SELECT c.id, c.name FROM feeds f JOIN categories c ON c.id = f.category_id WHERE f.id = ?
  `).get(art.feed_id) as { id: number; name: string } | undefined
  const feedIds = cat
    ? (db.prepare('SELECT id FROM feeds WHERE category_id = ?').all(cat.id) as { id: number }[]).map(r => r.id)
    : []
  const labels = db.prepare(`
    SELECT l.id, l.name FROM article_labels al JOIN labels l ON l.id = al.label_id
    WHERE al.article_id = ? ORDER BY l.sort_order ASC, l.name COLLATE NOCASE ASC
  `).all(articleId) as { id: number; name: string }[]
  return {
    category: cat ? { id: cat.id, name: cat.name, feed_ids: feedIds } : null,
    labels: labels.map(l => ({ id: l.id, name: l.name })),
  }
}
