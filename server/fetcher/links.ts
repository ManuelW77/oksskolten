// Link discovery for multi-page articles and AMP/print alternates.
//
// Runs on the main thread over the RAW html (before stripHeavyTags drops
// <nav>/<footer>, where pagers usually live). It is a bounded regex scan, not
// a DOM parse: a handful of <a>/<link> tags are inspected and capped.

export interface LinkHints {
  /** `<link rel=next>` and `<a rel=next>` targets (absolute, http/https only) */
  relNext: string[]
  amphtml: string | null
  /** `<link rel=alternate media=print>` or a linked same-path `?print=1` anchor */
  print: string | null
  /** Same-host anchors (absolute, fragment stripped), capped */
  anchors: string[]
}

const MAX_ANCHORS = 400
const MAX_REL_NEXT = 10
// Bounded attribute run: stays linear on hostile markup (many unclosed tags)
const TAG_RE = /<(a|link)\b([^<>]{0,2000})>/gi
const ATTR_RE = /([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  ATTR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ATTR_RE.exec(raw))) {
    const name = m[1].toLowerCase()
    if (!(name in out)) out[name] = m[2] ?? m[3] ?? m[4] ?? ''
  }
  return out
}

function resolveHttp(href: string | undefined, base: string): URL | null {
  if (!href) return null
  const cleaned = href.replace(/&amp;/gi, '&').trim()
  if (!cleaned || cleaned.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(cleaned)) return null
  try {
    const u = new URL(cleaned, base)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

const PRINT_PARAM_RE = /^(1|true|yes)$/i

export function extractLinkHints(html: string, baseUrl: string): LinkHints {
  const hints: LinkHints = { relNext: [], amphtml: null, print: null, anchors: [] }
  let base: URL
  try {
    base = new URL(baseUrl)
  } catch {
    return hints
  }
  let printAnchor: string | null = null
  const seenAnchors = new Set<string>()
  TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TAG_RE.exec(html))) {
    const tag = m[1].toLowerCase()
    const attrs = parseAttrs(m[2])
    const u = resolveHttp(attrs.href, baseUrl)
    if (!u) continue
    const rels = (attrs.rel ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    if (tag === 'link') {
      if (rels.includes('next') && hints.relNext.length < MAX_REL_NEXT) hints.relNext.push(u.href)
      else if (rels.includes('amphtml') && !hints.amphtml) hints.amphtml = u.href
      else if (rels.includes('alternate') && /\bprint\b/i.test(attrs.media ?? '') && !hints.print) hints.print = u.href
      continue
    }
    // <a>
    if (rels.includes('next') && hints.relNext.length < MAX_REL_NEXT) hints.relNext.push(u.href)
    if (u.hostname.toLowerCase() !== base.hostname.toLowerCase()) continue
    u.hash = ''
    if (!printAnchor && u.pathname === base.pathname
      && [...u.searchParams].some(([k, v]) => k.toLowerCase() === 'print' && PRINT_PARAM_RE.test(v))) {
      printAnchor = u.href
    }
    if (hints.anchors.length < MAX_ANCHORS && !seenAnchors.has(u.href)) {
      seenAnchors.add(u.href)
      hints.anchors.push(u.href)
    }
  }
  if (!hints.print && printAnchor) hints.print = printAnchor
  return hints
}

// --- Next-page detection -----------------------------------------------

const PAGE_QUERY_KEYS = new Set(['page', 'seite', 'pg', 'paged'])
/** Numeric path markers above this are ids or years, not page numbers. */
const MAX_PATH_PAGE = 50

interface PageKey {
  /** Full origin (scheme, host, port) */
  host: string
  /** Path with the page marker removed, no trailing slash, lower-cased */
  base: string
  query: string
  page: number
  /** Marker was a bare numeric segment (`/slug/2` or `-2.html`): too ambiguous to chain from */
  numeric: boolean
}

/** Split a URL into (article identity, page number). Unmarked URLs are page 1. */
export function pageKey(url: string): PageKey | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  let path = u.pathname.replace(/\/+$/, '')
  let page = 1
  let numeric = false
  const rest: [string, string][] = []
  let queryPage: number | null = null
  for (const [k, v] of u.searchParams) {
    if (PAGE_QUERY_KEYS.has(k.toLowerCase()) && /^\d{1,3}$/.test(v)) queryPage = Number(v)
    else rest.push([k, v])
  }
  if (queryPage !== null) {
    page = queryPage
  } else {
    // Explicit word markers: /seite-2, /seite/2, /page/2, /page-2
    let m = path.match(/^(.*?)\/(?:seite|page)[-/](\d{1,3})$/i)
    if (m) {
      path = m[1]
      page = Number(m[2])
    } else if ((m = path.match(/^(.*?)[-_](?:seite|page)[-_]?(\d{1,3})(\.html?)?$/i))) {
      path = m[1] + (m[3] ?? '')
      page = Number(m[2])
    } else if ((m = path.match(/^(.*[^/])[-_](\d{1,2})(\.html?)$/i)) && Number(m[2]) >= 2 && Number(m[2]) <= MAX_PATH_PAGE) {
      // article-2.html
      path = m[1] + m[3]
      page = Number(m[2])
      numeric = true
    } else if ((m = path.match(/^(.*\/[^/]*[a-z][^/]*)\/(\d{1,2})$/i)) && Number(m[2]) >= 2 && Number(m[2]) <= MAX_PATH_PAGE) {
      // /some-slug/2 (the parent must look like a slug, so /2024/05 archives don't match)
      path = m[1]
      page = Number(m[2])
      numeric = true
    }
  }
  rest.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return {
    host: u.origin,
    base: path.toLowerCase(),
    query: new URLSearchParams(rest).toString(),
    page,
    numeric,
  }
}

/**
 * Whether `candidate` is unambiguously page N+1 of the article at `current`:
 * same host, identical path/query except for the page marker. A rel=next that
 * points at the next ARTICLE (different slug) fails the path comparison.
 */
export function isNextPageOf(current: string, candidate: string): boolean {
  const a = pageKey(current)
  const b = pageKey(candidate)
  if (!a || !b) return false
  // /news/12 -> /news/13 is the next article, not page 13: never chain bare numeric markers
  if (a.numeric && b.numeric) return false
  return a.host === b.host && a.base === b.base && a.query === b.query && b.page === a.page + 1
}

/** First rel=next or pager link that is page N+1 of `currentUrl`, not yet seen. */
export function findNextPageUrl(currentUrl: string, hints: LinkHints, seen: Set<string>): string | null {
  for (const cand of [...hints.relNext, ...hints.anchors]) {
    if (seen.has(cand)) continue
    if (isNextPageOf(currentUrl, cand)) return cand
  }
  return null
}

// --- Alternates (AMP / print) ------------------------------------------

const TWO_PART_SLDS = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu'])

/** Naive registrable domain (last two labels, three for co.uk-style TLDs). */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().split('.')
  if (labels.length <= 2) return host.toLowerCase()
  const tld = labels[labels.length - 1]
  const sld = labels[labels.length - 2]
  const n = tld.length === 2 && TWO_PART_SLDS.has(sld) ? 3 : 2
  return labels.slice(-n).join('.')
}

/** Alternate must stay on the article's registrable domain, or be on Google's AMP cache. */
export function isAcceptableAlternateUrl(articleUrl: string, alt: string): boolean {
  try {
    const a = new URL(articleUrl)
    const b = new URL(alt)
    if (b.protocol !== 'http:' && b.protocol !== 'https:') return false
    if (b.href === a.href) return false
    const bh = b.hostname.toLowerCase()
    if (bh === 'cdn.ampproject.org' || bh.endsWith('.cdn.ampproject.org')) return true
    return registrableDomain(a.hostname) === registrableDomain(bh)
  } catch {
    return false
  }
}

/** Up to `max` acceptable alternates (AMP first, then print), skipping `tried`. */
export function pickAlternates(articleUrl: string, hints: LinkHints, tried: Set<string>, max: number): string[] {
  const out: string[] = []
  for (const cand of [hints.amphtml, hints.print]) {
    if (out.length >= max) break
    if (cand && !tried.has(cand) && isAcceptableAlternateUrl(articleUrl, cand)) out.push(cand)
  }
  return out
}
