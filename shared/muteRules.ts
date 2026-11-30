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
  /** null/undefined: applies to all feeds */
  feed_id: number | null | undefined
}

export interface CompiledMuteRule {
  id?: number
  /** Normalised pattern */
  pattern: string
  wholeWord: boolean
  feedId: number | null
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
  }
}

export function compileMuteRules(rules: MuteRule[]): CompiledMuteRule[] {
  return rules.map(compileMuteRule).filter(r => r.pattern.length > 0)
}

/** Key used to detect duplicate rules (normalised pattern, whole_word, feed). */
export function muteRuleKey(rule: MuteRule): string {
  return JSON.stringify([normalizeText(rule.pattern), !!rule.whole_word, rule.feed_id ?? null])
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

/** Return the first compiled rule that matches the title for the given feed, or undefined. */
export function findMatchingRule(
  title: string,
  feedId: number,
  rules: CompiledMuteRule[],
  normalizedTitle: string = normalizeText(title),
): CompiledMuteRule | undefined {
  for (const r of rules) {
    if (r.feedId !== null && r.feedId !== feedId) continue
    if (matchesNormalized(normalizedTitle, r.pattern, r.wholeWord)) return r
  }
  return undefined
}

export function titleMatchesRule(title: string, feedId: number, rule: MuteRule): boolean {
  return findMatchingRule(title, feedId, [compileMuteRule(rule)]) !== undefined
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
