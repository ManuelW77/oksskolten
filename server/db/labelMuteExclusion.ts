import { getDb } from './connection.js'
import { compileMuteRules, findLabelMuteRule, isMuteExempt, normalizeText, type CompiledMuteRule } from '../../shared/muteRules.js'
import type { MuteRule } from '../../shared/muteRules.js'

/** Compiled label-scoped mute rules, optionally restricted to some labels. */
export function loadLabelMuteRules(labelIds?: number[]): CompiledMuteRule[] {
  const rows = getDb().prepare('SELECT * FROM mute_rules WHERE label_id IS NOT NULL').all() as MuteRule[]
  const rules = compileMuteRules(rows)
  return labelIds ? rules.filter(r => r.labelId !== null && labelIds.includes(r.labelId)) : rules
}

/**
 * Remove memberships that label-scoped mute rules forbid. Called after the
 * article_labels rows of the given labels (or of one article) were written.
 * Exempt articles (bookmarked, liked, clip feed) are never excluded.
 * Articles stay visible everywhere else; only the label membership is dropped.
 */
export function applyLabelMuteExclusions(scope: { labelIds?: number[]; articleId?: number }): number {
  const rules = loadLabelMuteRules(scope.labelIds)
  if (rules.length === 0) return 0
  const db = getDb()
  const labelIds = [...new Set(rules.map(r => r.labelId as number))]
  const ph = labelIds.map(() => '?').join(',')
  const rows = db.prepare(`
    SELECT al.article_id, al.label_id, a.title, a.bookmarked_at, a.liked_at, (f.type = 'clip') AS is_clip
    FROM article_labels al
    JOIN articles a ON a.id = al.article_id
    JOIN feeds f ON f.id = a.feed_id
    WHERE al.label_id IN (${ph})${scope.articleId !== undefined ? ' AND al.article_id = ?' : ''}
  `).all(...labelIds, ...(scope.articleId !== undefined ? [scope.articleId] : [])) as {
    article_id: number; label_id: number; title: string
    bookmarked_at: string | null; liked_at: string | null; is_clip: number
  }[]

  const del = db.prepare('DELETE FROM article_labels WHERE article_id = ? AND label_id = ?')
  let removed = 0
  db.transaction(() => {
    for (const r of rows) {
      if (isMuteExempt(r, !!r.is_clip)) continue
      if (!findLabelMuteRule(r.title, r.label_id, rules, normalizeText(r.title))) continue
      del.run(r.article_id, r.label_id)
      removed++
    }
  })()
  return removed
}
