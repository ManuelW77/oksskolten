/**
 * Mute-rule matching, shared by the server (authoritative) and the frontend
 * (preview highlighting and dropping muted articles from cached lists).
 *
 * Matching is done in JS rather than SQL LIKE so that Unicode (umlauts etc.)
 * is handled correctly. Patterns are matched literally, never as regex.
 */

export interface MuteRule {
  id?: number
  pattern: string
  /** 1/true: only match at word boundaries; 0/false: plain substring */
  whole_word: number | boolean
  /**
   * Scope: at most one of feed_id / category_id / label_id is set.
   * None set: applies to all feeds.
   * feed/category scope hides the article everywhere (muted_at).
   * label scope only keeps the article out of that one label.
   */
  feed_id: number | null | undefined
  category_id?: number | null
  label_id?: number | null
}

/** What a rule is matched against besides the title. */
export interface MuteTarget {
  feedId: number
  categoryId: number | null
}

export interface CompiledMuteRule {
  id?: number
  /** Normalised pattern */
  pattern: string
  wholeWord: boolean
  feedId: number | null
  categoryId: number | null
  labelId: number | null
}

/** NFC + lower-case + collapsed whitespace. Locale is fixed so results do not depend on the host. */
export function normalizeText(text: string): string {
  return text.normalize('NFC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim()
}

const WORD_CHAR = /^[\p{L}\p{N}]$/u

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && ch !== '' && WORD_CHAR.test(ch)
}

function lastCodePoint(s: string): string | undefined {
  if (s.length === 0) return undefined
  const cps = Array.from(s.slice(-2))
  return cps[cps.length - 1]
}

function firstCodePoint(s: string): string | undefined {
  return s.length === 0 ? undefined : Array.from(s.slice(0, 2))[0]
}

/** Number of letters/digits in a pattern (rules need a minimum so that "a" or "-" cannot be saved). */
export function countSignificantChars(pattern: string): number {
  let n = 0
  for (const ch of pattern) if (WORD_CHAR.test(ch)) n++
  return n
}

export function compileMuteRule(rule: MuteRule): CompiledMuteRule {
  return {
    id: rule.id,
    pattern: normalizeText(rule.pattern),
    wholeWord: !!rule.whole_word,
    feedId: rule.feed_id ?? null,
    categoryId: rule.category_id ?? null,
    labelId: rule.label_id ?? null,
  }
}

export function compileMuteRules(rules: MuteRule[]): CompiledMuteRule[] {
  return rules.map(compileMuteRule).filter(r => r.pattern.length > 0)
}

/** Number of scope fields (feed/category/label) that are set on a rule; valid rules have at most one. */
export function countScopes(rule: { feed_id?: number | null; category_id?: number | null; label_id?: number | null }): number {
  return [rule.feed_id, rule.category_id, rule.label_id].filter(v => v != null).length
}

/** Key used to detect duplicate rules (normalised pattern, whole_word, scope). */
export function muteRuleKey(rule: MuteRule): string {
  return JSON.stringify([
    normalizeText(rule.pattern),
    !!rule.whole_word,
    rule.feed_id ?? null,
    rule.category_id ?? null,
    rule.label_id ?? null,
  ])
}

/**
 * Does an already-normalised title contain the already-normalised pattern?
 * With wholeWord, the characters around the match must not be letters/digits
 * ("KI" matches "KI-Modell" but not "Kino"). A boundary is only enforced on a
 * side where the pattern itself starts/ends with a letter or digit.
 */
export function matchesNormalized(title: string, pattern: string, wholeWord: boolean): boolean {
  if (!pattern) return false
  let from = 0
  for (;;) {
    const idx = title.indexOf(pattern, from)
    if (idx === -1) return false
    if (!wholeWord) return true
    const end = idx + pattern.length
    const startOk = !isWordChar(firstCodePoint(pattern)) || !isWordChar(lastCodePoint(title.slice(0, idx)))
    const endOk = !isWordChar(lastCodePoint(pattern)) || !isWordChar(firstCodePoint(title.slice(end)))
    if (startOk && endOk) return true
    from = idx + 1
  }
}

/**
 * Return the first compiled rule that hides the article (muted_at), or undefined.
 * Label-scoped rules never hide an article and are ignored here
 * (see findLabelMuteRule).
 */
export function findMatchingRule(
  title: string,
  target: MuteTarget,
  rules: CompiledMuteRule[],
  normalizedTitle: string = normalizeText(title),
): CompiledMuteRule | undefined {
  for (const r of rules) {
    if (r.labelId !== null) continue
    if (r.feedId !== null && r.feedId !== target.feedId) continue
    if (r.categoryId !== null && r.categoryId !== target.categoryId) continue
    if (matchesNormalized(normalizedTitle, r.pattern, r.wholeWord)) return r
  }
  return undefined
}

/** Return the first rule scoped to this label that matches the title (article stays out of the label). */
export function findLabelMuteRule(
  title: string,
  labelId: number,
  rules: CompiledMuteRule[],
  normalizedTitle: string = normalizeText(title),
): CompiledMuteRule | undefined {
  for (const r of rules) {
    if (r.labelId !== labelId) continue
    if (matchesNormalized(normalizedTitle, r.pattern, r.wholeWord)) return r
  }
  return undefined
}

/** Does the rule hide this article (label-scoped rules never do)? */
export function titleMatchesRule(title: string, target: MuteTarget, rule: MuteRule): boolean {
  return findMatchingRule(title, target, [compileMuteRule(rule)]) !== undefined
}

/** Bookmarked or liked articles and clip-feed articles are never muted. */
export function isMuteExempt(
  article: { bookmarked_at?: string | null; liked_at?: string | null },
  isClipFeed: boolean,
): boolean {
  return isClipFeed || !!article.bookmarked_at || !!article.liked_at
}

/**
 * Split a title into candidate words for the "mute this" dialog:
 * punctuation stripped from the edges, inner hyphens/apostrophes kept,
 * duplicates removed (case-insensitive), original order preserved.
 */
export function titleWords(title: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of title.split(/\s+/)) {
    const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    if (countSignificantChars(word) < 1) continue
    const key = normalizeText(word)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(word)
  }
  return out
}
