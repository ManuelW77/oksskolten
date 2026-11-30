import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Piscina as PiscinaPool } from 'piscina'
import { JSDOM } from 'jsdom'
import { fetchHtml, DEFAULT_TIMEOUT } from './http.js'
import { fetchViaFlareSolverr } from './flaresolverr.js'
import { isConsentRedirect, isConsentWall } from './consent.js'
import { extractLinkHints, findNextPageUrl, pickAlternates, type LinkHints } from './links.js'
import { errorMessage, isAnchorUrl } from './util.js'
import { logger } from '../logger.js'
import type { CleanerConfig } from '../lib/cleaner/selectors.js'
import type { ParseHtmlInput, ParseHtmlResult } from './contentWorker.js'

const log = logger.child('content')

// Worker pool for CPU-intensive DOM parsing (jsdom + Readability + Turndown).
// Runs on separate threads so the main event loop stays responsive for API requests.
//
// Resolve the worker file by checking the filesystem rather than branching on
// NODE_ENV. The compiled .js exists only in production builds (dist-server/),
// while the .ts source is what's on disk under tsx dev. tsx's loader hooks
// don't intercept the Worker entry-point URL — it must point at a file that
// actually exists.
//
// JSDOM allocates 3-4 instances per parse, so each worker needs heap headroom
// for heavy pages (Reuters, Medium-class sites with large inline scripts).
// Use Worker resourceLimits.maxOldGenerationSizeMb instead of putting
// --max-old-space-size in execArgv: Node validates worker execArgv and rejects
// V8 memory flags.
const jsWorkerUrl = new URL('./contentWorker.js', import.meta.url)
const tsWorkerUrl = new URL('./contentWorker.ts', import.meta.url)
const workerUrl = fs.existsSync(fileURLToPath(jsWorkerUrl)) ? jsWorkerUrl : tsWorkerUrl

/**
 * Factory for the Piscina worker pool. Exported so integration tests can
 * spawn an isolated pool without colliding with the production-side
 * singleton in `getPool()`. Production code must always go through
 * `getPool()`, not call this directly, to avoid duplicate pools.
 */
export function createWorkerPool(): PiscinaPool {
  return new PiscinaPool({
    filename: workerUrl.href,
    execArgv: process.execArgv,
    resourceLimits: {
      maxOldGenerationSizeMb: 512,
    },
    maxThreads: Number(process.env.PARSE_MAX_THREADS) || 2,
    // Keep at least one warm worker. minThreads: 0 forced a cold spawn for the
    // first task in every sparse batch; the spawn-plus-parse latency could
    // approach the per-task timeout under load.
    minThreads: 1,
    idleTimeout: 30_000,
  })
}

let _pool: PiscinaPool | null = null

function getPool(): PiscinaPool {
  if (!_pool) _pool = createWorkerPool()
  return _pool
}

/** Per-task timeout for worker pool. */
const WORKER_TIMEOUT_MS = 45_000

/**
 * Run a worker task with a cancellable timeout. Unlike AbortSignal.timeout(),
 * the underlying timer is cleared once the task settles, so the abort listener
 * never fires after the promise resolves. Without this, Piscina's internal
 * abort cleanup occasionally produced unhandled-rejection noise long after
 * the batch had completed.
 */
async function runWithTimeout(input: ParseHtmlInput, timeoutMs: number): Promise<ParseHtmlResult> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(new Error('Worker timeout')), timeoutMs)
  try {
    return await getPool().run(input, { signal: controller.signal })
  } finally {
    clearTimeout(timeoutId)
  }
}

/**
 * Minimum character count for extracted article text to be considered valid.
 * Shared between fetchFullText (FlareSolverr retry) and fetchArticleContent (RSS fallback).
 */
export const MIN_EXTRACTED_LENGTH = 200

/**
 * Whether `fullText` is substantial enough to be treated as real article
 * content rather than a short RSS-excerpt fallback. Summarizing text below
 * this threshold gives the AI too little to work with — it tends to
 * fabricate plausible-sounding details to fill out the expected format
 * rather than reporting that it doesn't know.
 *
 * `isExcerptOnly` (the article's `full_text_is_excerpt` column) always wins
 * over the length check: an RSS teaser can coincidentally be long enough to
 * pass MIN_EXTRACTED_LENGTH while still not being the actual article body.
 */
export function hasReliableFullText(fullText: string | null | undefined, isExcerptOnly?: boolean | number): fullText is string {
  if (isExcerptOnly) return false
  return !!fullText && fullText.replace(/\s+/g, ' ').trim().length >= MIN_EXTRACTED_LENGTH
}

/**
 * Strip heavy non-content tags before passing HTML to the worker thread.
 * This runs on the main thread with simple regex (no DOM parsing), so it's fast.
 * Removes clearly non-content shells before Readability to reduce parse time.
 */
export function stripHeavyTags(html: string): string {
  // Keep JSON-LD (articleBody extraction in the worker); drop every other script
  let out = replaceElements(html, 'script', m =>
    /\btype\s{0,20}=\s{0,20}(?:["']\s{0,20})?application\/ld\+json/i.test(m.slice(0, Math.min(m.indexOf('>'), 4000))) ? m : '')
  out = replaceElements(out, 'style', () => '')
  out = replaceElements(out, 'svg', () => '')
  // Lazy-load fallback: <img placeholder><noscript><img real></noscript> -> <img real>
  out = out.replace(/<img\b[^<>]{0,4000}>\s{0,200}<noscript>\s{0,200}(<img\b[^<>]{0,4000}>)\s{0,200}<\/noscript>/gi, '$1')
  out = replaceElements(out, 'noscript', () => '')
  out = replaceElements(out, 'nav', () => '')
  out = stripHeadersOutsideArticles(out)
  out = replaceElements(out, 'footer', () => '')
  out = replaceElements(out, 'aside', () => '')
  out = replaceElements(out, 'dialog', () => '')
  // ASP.NET-style sites wrap the whole page in one <form>: unwrap when it holds real content
  out = replaceElements(out, 'form', m =>
    /<(?:p|article|main)\b/i.test(m) ? m.replace(/<\/?form\b[^<>]{0,4000}>/gi, '') : '')
  out = replaceElements(out, 'template', () => '')
  return replaceElements(out, 'canvas', () => '')
}

/**
 * Replace each `<tag ...>...</tag>` block (up to the first closing tag). Linear
 * time on hostile input, unlike a lazy regex: every search either advances or,
 * when no closing tag is left, ends the scan. Unclosed elements are kept.
 */
function replaceElements(html: string, tag: string, fn: (block: string) => string): string {
  const openRe = new RegExp(`<${tag}(?=[\\s/>])`, 'gi')
  const closeRe = new RegExp(`</${tag}\\s{0,100}>`, 'gi')
  const parts: string[] = []
  let last = 0
  let m: RegExpExecArray | null
  while ((m = openRe.exec(html))) {
    closeRe.lastIndex = openRe.lastIndex
    if (!closeRe.exec(html)) break
    parts.push(html.slice(last, m.index), fn(html.slice(m.index, closeRe.lastIndex)))
    last = closeRe.lastIndex
    openRe.lastIndex = last
  }
  parts.push(html.slice(last))
  return parts.join('')
}

/**
 * Remove <header> blocks except those inside an <article> (lead/hero image,
 * byline). Single linear pass over the article/header tags.
 */
function stripHeadersOutsideArticles(html: string): string {
  const tagRe = /<(\/?)(article|header)(?=[\s/>])/gi
  const closeRe = /<\/header\s{0,100}>/gi
  let depth = 0
  let last = 0
  let out = ''
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(html))) {
    const closing = m[1] === '/'
    if (m[2].toLowerCase() === 'article') {
      depth = closing ? Math.max(0, depth - 1) : depth + 1
    } else if (!closing && depth === 0) {
      closeRe.lastIndex = tagRe.lastIndex
      const c = closeRe.exec(html)
      // An unclosed <header> must not swallow the rest of the page
      if (!c) break
      out += html.slice(last, m.index)
      last = closeRe.lastIndex
      tagRe.lastIndex = last
    }
  }
  return out + html.slice(last)
}

function isHeading(el: Element): el is HTMLElement {
  return /^H[1-6]$/i.test(el.tagName)
}

function headingLevel(el: Element | null): number {
  if (!el) return 6
  if (isHeading(el)) return Number(el.tagName[1])
  if (el.getAttribute('role') === 'heading') {
    const ariaLevel = Number(el.getAttribute('aria-level') || '6')
    return Number.isFinite(ariaLevel) && ariaLevel > 0 ? ariaLevel : 6
  }
  return 6
}

function isBoundaryHeading(el: Element, targetLevel: number): boolean {
  return headingLevel(el) <= targetLevel
}

/**
 * For anchor-link documents like changelogs, extract only the targeted section.
 * This avoids sending the entire page history to jsdom + Readability.
 */
export function extractAnchoredContentHtml(html: string, articleUrl: string): string {
  const url = new URL(articleUrl)
  const hash = url.hash.replace(/^#/, '')
  if (!hash) return html

  const dom = new JSDOM(html, { url: articleUrl })
  const doc = dom.window.document
  const target = doc.getElementById(hash)
  if (!target) return html

  const start = isHeading(target) ? target : (target as Element).closest('h1, h2, h3, h4, h5, h6, [role="heading"]') || target
  const targetLevel = headingLevel(start)

  let endBoundary: Element | null = null
  let current: Element | null = start
  while ((current = current!.nextElementSibling)) {
    if (isBoundaryHeading(current, targetLevel)) {
      endBoundary = current
      break
    }
  }

  const range = doc.createRange()
  range.setStartBefore(start)
  if (endBoundary) range.setEndBefore(endBoundary)
  else range.setEndAfter(doc.body.lastElementChild || doc.body)

  const fragment = doc.createElement('article')
  fragment.append(range.cloneContents())
  const fragmentHtml = fragment.innerHTML.trim()
  if (!fragmentHtml) return html

  const ogTags = [
    doc.querySelector('meta[property="og:image"]')?.outerHTML,
    doc.querySelector('meta[property="og:title"]')?.outerHTML,
  ].filter(Boolean).join('\n')
  const title = doc.querySelector('title')?.textContent || ''

  return `<!DOCTYPE html>
<html>
<head>
<title>${title}</title>
${ogTags}
</head>
<body>
<article>
${fragmentHtml}
</article>
</body>
</html>`
}

export interface FetchFullTextOptions {
  cleanerConfig?: CleanerConfig
  requiresJsChallenge?: boolean
  /** Total time budget for the optional stages (alternates, browser retry, extra pages). */
  budgetMs?: number
  /** Injectable clock (tests). */
  now?: () => number
}

export interface FullTextResult extends ParseHtmlResult {
  /** Number of pages merged into fullText (1 for single-page articles) */
  pages: number
  /** The extracted content is a cookie-consent wall / bot-block page, not an article */
  wall: 'consent' | 'bot' | null
}

/**
 * Time budget for everything after the first page is parsed. The mandatory
 * first fetch+parse is at most ~125 s (15 s HTTP + 65 s browser fallback +
 * 45 s parse), so one article stays within ~150 s plus FlareSolverr queueing.
 */
export const ARTICLE_BUDGET_MS = 150_000
/** Time budget for following extra pages of a multi-page article. */
export const PAGES_BUDGET_MS = 60_000
export const MAX_ARTICLE_PAGES = 10
/** FlareSolverr aborts after 65 s: only start it when that still fits the budget. */
const BROWSER_MIN_BUDGET_MS = 70_000
const MIN_STAGE_BUDGET_MS = 8_000
const MAX_ALTERNATES = 2
const BROWSER_WAIT_SELECTOR = 'article, main, [role="main"], .post-content, .entry-content'

const normText = (t: string): string => t.replace(/\s+/g, ' ').trim()

/** One parsed fetch of one URL (page 1, browser render, alternate or extra page). */
interface Attempt {
  result: ParseHtmlResult | null
  error: unknown
  len: number
  wall: 'consent' | 'bot' | null
  adequate: boolean
  hints: LinkHints
  /** URL after redirects; base for relative links and pager detection */
  url: string
  viaBrowser: boolean
  kind: 'page' | 'alternate'
}

async function parseAttempt(
  html: string,
  finalUrl: string,
  anchorUrl: string,
  cleanerConfig: CleanerConfig | undefined,
  viaBrowser: boolean,
  kind: Attempt['kind'],
  timeoutMs: number,
): Promise<Attempt> {
  // Link discovery must see the raw html: stripHeavyTags drops <nav>/<footer> where pagers live
  const hints = extractLinkHints(html, finalUrl)
  const consentHost = isConsentRedirect(anchorUrl, finalUrl)
  const cleaned = stripHeavyTags(extractAnchoredContentHtml(html, anchorUrl))
  let result: ParseHtmlResult | null = null
  let error: unknown = null
  try {
    result = await runWithTimeout({ html: cleaned, articleUrl: finalUrl, cleanerConfig }, timeoutMs)
  } catch (err) {
    error = err
  }
  const len = result ? normText(result.fullText).length : 0
  let wall: Attempt['wall'] = null
  if (consentHost) wall = 'consent'
  else if (result) {
    // A banner that was removed and left (almost) nothing behind: the page was just the wall
    if (isConsentWall(result.fullText) || (result.hadConsentBanner && len < MIN_EXTRACTED_LENGTH)) wall = 'consent'
    else if (isBotBlockPage(result.fullText)) wall = 'bot'
  }
  const adequate = !!result && !wall && len >= MIN_EXTRACTED_LENGTH && !isGarbageExtraction(result.fullText)
  return { result, error, len, wall, adequate, hints, url: finalUrl, viaBrowser, kind }
}

/** adequate > non-wall > wall; ties broken by length. */
function rank(a: Attempt): number {
  return a.adequate ? 3 : a.wall ? 1 : 2
}
function isBetter(a: Attempt, than: Attempt): boolean {
  if (!a.result) return false
  return rank(a) !== rank(than) ? rank(a) > rank(than) : a.len > than.len
}

function paragraphs(text: string): string[] {
  return text.split(/\n{2,}/).map(p => normText(p).toLowerCase()).filter(p => p.length >= 40)
}

/** Fraction of the page's substantial paragraphs that were already collected. */
function overlapRatio(text: string, collected: Set<string>): number {
  const ps = paragraphs(text)
  if (ps.length === 0) return 0
  return ps.filter(p => collected.has(p)).length / ps.length
}

/** Text of an ATX heading line, or null. Plain string handling: no regex backtracking on long lines. */
function headingText(line: string): string | null {
  const t = line.trim()
  let level = 0
  while (level < t.length && t[level] === '#') level++
  if (level === 0 || level > 6 || t.length > 500 || !/\s/.test(t[level] ?? '')) return null
  let end = t.length
  while (end > level && t[end - 1] === '#') end--
  return normText(t.slice(level, end)).toLowerCase()
}

/** Drop a leading heading that repeats the article title. */
function stripRepeatedTitle(text: string, titles: string[]): string {
  const lines = text.split('\n')
  const i = lines.findIndex(l => l.trim() !== '')
  if (i < 0) return text
  const h = headingText(lines[i])
  if (h !== null && titles.includes(h)) lines.splice(i, 1)
  return lines.join('\n').trimStart()
}

function firstHeading(text: string): string | null {
  for (const line of text.split('\n')) {
    const h = headingText(line)
    if (h) return h
  }
  return null
}

export async function fetchFullText(articleUrl: string, options?: FetchFullTextOptions): Promise<FullTextResult> {
  const cleanerConfig = options?.cleanerConfig
  const requiresJsChallenge = options?.requiresJsChallenge ?? false
  const now = options?.now ?? Date.now
  const deadline = now() + (options?.budgetMs ?? ARTICLE_BUDGET_MS)
  const left = (): number => deadline - now()
  const parseTimeout = (): number => Math.max(3_000, Math.min(WORKER_TIMEOUT_MS, left()))
  const isAnchorLink = isAnchorUrl(articleUrl)

  // Step 1: Fetch HTML (async I/O, non-blocking — stays on main thread) and parse in the worker
  const first = await fetchHtml(articleUrl, { useFlareSolverr: requiresJsChallenge })
  const firstAttempt = await parseAttempt(first.html, first.finalUrl || articleUrl, articleUrl, cleanerConfig, first.usedFlareSolverr, 'page', WORKER_TIMEOUT_MS)
  let best = firstAttempt

  // Step 2: only when the result is inadequate (too short, garbage, bot block, consent wall)
  // try cheaper plain-HTTP alternates first, then the browser.
  const triedAlternates = new Set<string>()
  const tryAlternates = async (hints: LinkHints): Promise<void> => {
    if (isAnchorLink) return
    for (const alt of pickAlternates(articleUrl, hints, triedAlternates, MAX_ALTERNATES - triedAlternates.size)) {
      triedAlternates.add(alt)
      if (left() < MIN_STAGE_BUDGET_MS) return
      try {
        const page = await fetchHtml(alt, { timeout: Math.min(DEFAULT_TIMEOUT, left()), noBrowser: true })
        const altUrl = page.finalUrl || alt
        const att = await parseAttempt(page.html, altUrl, altUrl, cleanerConfig, false, 'alternate', parseTimeout())
        // Accept only when clearly longer and not itself a wall
        if (att.adequate && att.len > best.len * 1.5 && att.len - best.len >= 150) {
          log.info({ articleUrl, alternate: alt, prevLen: best.len, newLen: att.len }, 'using AMP/print alternate')
          best = att
          return
        }
      } catch (err) {
        log.debug({ articleUrl, alternate: alt, err: errorMessage(err) }, 'alternate fetch failed')
      }
    }
  }

  if (!best.adequate) await tryAlternates(best.hints)

  if (!best.adequate && !requiresJsChallenge && left() >= BROWSER_MIN_BUDGET_MS) {
    const flare = await fetchViaFlareSolverr(articleUrl, { waitForSelector: BROWSER_WAIT_SELECTOR })
    if (flare) {
      const att = await parseAttempt(flare.body, flare.url || articleUrl, articleUrl, cleanerConfig, true, 'page', parseTimeout())
      if (isBetter(att, best)) best = att
      // The rendered DOM may reveal an alternate the static HTML lacked
      if (!best.adequate) await tryAlternates(att.hints)
    }
  }

  if (!best.result) throw best.error ?? firstAttempt.error ?? new Error('Readability: could not extract article')
  const bestResult = best.result

  // Step 3: multi-page articles. Not for anchor-link documents, JSON-LD bodies
  // (already the whole article) or alternates (AMP is single-page).
  let fullText = bestResult.fullText
  let pages = 1
  if (best.adequate && !isAnchorLink && !bestResult.fromJsonLd && best.kind === 'page') {
    const pageDeadline = Math.min(deadline, now() + PAGES_BUDGET_MS)
    const seen = new Set<string>([articleUrl, best.url])
    const collected = new Set(paragraphs(fullText))
    const titles = [firstHeading(fullText), bestResult.title ? normText(bestResult.title).toLowerCase() : null]
      .filter((t): t is string => !!t)
    const useBrowser = best.viaBrowser || requiresJsChallenge
    const parts = [fullText]
    let cur = best.url
    let hints = best.hints
    while (pages < MAX_ARTICLE_PAGES) {
      const next = findNextPageUrl(cur, hints, seen)
      if (!next) break
      seen.add(next)
      const remaining = pageDeadline - now()
      if (remaining < MIN_STAGE_BUDGET_MS) break
      try {
        // Same SSRF-protected path as page 1; no per-host slot is taken here (the caller holds it)
        const page = await fetchHtml(next, {
          timeout: Math.min(DEFAULT_TIMEOUT, remaining),
          ...(useBrowser ? { useFlareSolverr: true } : { noBrowser: true }),
        })
        const pageUrl = page.finalUrl || next
        // Unknown pages that redirect back to an already collected page end the chain
        if (pageUrl !== next && seen.has(pageUrl)) break
        seen.add(pageUrl)
        const att = await parseAttempt(page.html, pageUrl, pageUrl, cleanerConfig, useBrowser, 'page',
          Math.max(3_000, Math.min(WORKER_TIMEOUT_MS, pageDeadline - now())))
        if (att.wall || !att.result) break
        const cont = stripRepeatedTitle(att.result.fullText, titles)
        // Empty or mostly identical to what we have (sites that serve page 1 for unknown pages)
        if (normText(cont).length < 40 || overlapRatio(cont, collected) >= 0.6) break
        parts.push(cont)
        for (const p of paragraphs(cont)) collected.add(p)
        pages++
        cur = pageUrl
        hints = att.hints
      } catch (err) {
        // A failing later page keeps what we already have
        log.debug({ articleUrl, next, err: errorMessage(err) }, 'extra page fetch failed, keeping collected pages')
        break
      }
    }
    if (pages > 1) {
      fullText = parts.join('\n\n')
      log.info({ articleUrl, pages }, 'merged multi-page article')
    }
  }

  return { ...bestResult, fullText, pages, wall: best.wall }
}

/**
 * Detect garbage extraction: text that is mostly code/scripts with little natural prose.
 * Strips markdown code fences and checks if remaining text has enough prose sentences.
 * A legitimate blog post about JS has explanatory sentences outside code blocks;
 * garbage extraction from leaked scripts has almost none.
 */
function isGarbageExtraction(text: string): boolean {
  // Bot detection / form submission pages
  if (isBotBlockPage(text)) return true

  // Strip markdown code blocks (```...```)
  const withoutCodeBlocks = text.replace(/```[\s\S]*?```/g, '')
  // Strip inline code (`...`)
  const withoutInlineCode = withoutCodeBlocks.replace(/`[^`]+`/g, '')

  const prose = withoutInlineCode.replace(/\s+/g, ' ').trim()
  if (prose.length === 0) return true

  // Count prose sentences: sequences ending with sentence-final punctuation
  // that contain at least a few word-like tokens
  const sentences = prose.match(/[^.!?。！？]+[.!?。！？]/g) || []
  const proseSentences = sentences.filter(s => {
    const words = s.trim().split(/\s+/)
    return words.length >= 3
  })

  // A real article should have at least a handful of prose sentences
  if (proseSentences.length < 3) return true

  // Check ratio: if prose (outside code fences) is tiny relative to total text, likely garbage
  if (prose.length < text.length * 0.1) return true

  return false
}

/** Phrases that only count as a bot block on short texts (they occur in legitimate articles). */
const SOFT_BLOCK_PHRASES = [
  'checking your browser',
  'enable javascript and cookies',
  'just a moment',
  'attention required',
  'access denied',
  'verify you are human',
  // DataDome interstitial
  'please enable js and disable any ad blocker',
  'unusual traffic',
  'captcha',
  'datadome',
  'zugriff verweigert',
  'zugriff auf diese seite wurde',
  'bitte bestätigen sie, dass sie ein mensch sind',
  'bitte aktivieren sie javascript',
  'wir haben ungewöhnlichen datenverkehr',
  'sind sie ein roboter',
]
/** Distinctive phrases that mark a block page regardless of length. */
const HARD_BLOCK_PHRASES = [
  'your submission has been received',
  'something went wrong while submitting',
  'please verify you are a human',
  'captcha-delivery.com',
]
const SOFT_BLOCK_MAX_LENGTH = 1500

/** Detect bot-block / form-submission pages that Readability mistakenly extracts. */
export function isBotBlockPage(text: string): boolean {
  const lower = text.toLowerCase()
  if (HARD_BLOCK_PHRASES.some(p => lower.includes(p))) return true
  if (lower.replace(/\s+/g, ' ').trim().length >= SOFT_BLOCK_MAX_LENGTH) return false
  return SOFT_BLOCK_PHRASES.some(p => lower.includes(p))
}

// Re-export markdown utilities so existing import sites don't break.
// These live in a separate file to avoid circular dependency: contentWorker.ts
// imports from here, but content.ts creates the Piscina pool that loads contentWorker.ts.
export { convertHtmlToMarkdown, markdownToExcerpt } from './markdown-utils.js'
