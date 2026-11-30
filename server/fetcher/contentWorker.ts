import { JSDOM, VirtualConsole } from 'jsdom'
import { Readability } from '@mozilla/readability'
import TurndownService from 'turndown'
import pino from 'pino'
import { preClean, postClean } from '../lib/cleaner/index.js'
import { hasConsentBanner } from '../lib/cleaner/consent-banner.js'
import { findBestContentBlock } from '../lib/cleaner/content-scorer.js'
import type { CleanerConfig } from '../lib/cleaner/selectors.js'
import { markdownToExcerpt } from './markdown-utils.js'

const isDev = process.env.NODE_ENV === 'development'
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  ...(isDev
    ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } } }
    : {}),
}).child({ worker: 'contentWorker' })

function createVirtualConsole(articleUrl: string): VirtualConsole {
  const vc = new VirtualConsole()
  vc.on('error', (msg: string) => {
    logger.debug({ articleUrl }, msg)
  })
  return vc
}

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
turndown.keep(['table', 'thead', 'tbody', 'tr', 'th', 'td'])

// Handle bare <pre> elements (without <code> child) as fenced code blocks.
// Many blogs (e.g. Hatena Blog) use <pre class="code lang-sh"> with syntax
// highlighting <span> elements but no wrapping <code> tag.
turndown.addRule('barePreBlock', {
  filter(node) {
    return (
      node.nodeName === 'PRE' &&
      !node.querySelector('code')
    )
  },
  replacement(_content, node) {
    const el = node as HTMLElement
    const lang = el.getAttribute('data-lang') || ''
    const text = el.textContent || ''
    return `\n\n\`\`\`${lang}\n${text.replace(/\n+$/, '')}\n\`\`\`\n\n`
  },
})

export interface ParseHtmlInput {
  html: string
  articleUrl: string
  cleanerConfig?: CleanerConfig
}

export interface ParseHtmlResult {
  fullText: string
  ogImage: string | null
  excerpt: string | null
  title: string | null
  /** The body came from JSON-LD articleBody, i.e. it already is the whole article (no further pages) */
  fromJsonLd?: boolean
  /** The page carried a known consent-banner container (removed by preClean before extraction) */
  hadConsentBanner?: boolean
}

const ARTICLE_TYPE_RE = /^(NewsArticle|Article|BlogPosting|ReportageNewsArticle|AnalysisNewsArticle|OpinionNewsArticle|ReviewNewsArticle|TechArticle)$/i

/** Resolve `raw` against `base`; null when it is not a valid URL. */
function absoluteUrl(raw: string | null | undefined, base: string): string | null {
  if (!raw || !raw.trim()) return null
  try {
    return new URL(raw.trim(), base).toString()
  } catch {
    return null
  }
}

/**
 * Parse a srcset value into candidates. Tolerates commas inside URLs: a
 * candidate URL is a run of non-whitespace characters, and only a comma that
 * follows whitespace (or ends the URL) separates candidates.
 */
export function parseSrcset(srcset: string): { url: string; weight: number }[] {
  const out: { url: string; weight: number }[] = []
  let i = 0
  const n = srcset.length
  while (i < n) {
    while (i < n && /[\s,]/.test(srcset[i])) i++
    if (i >= n) break
    let start = i
    while (i < n && !/\s/.test(srcset[i])) i++
    let url = srcset.slice(start, i)
    let descriptor = ''
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '')
    } else {
      start = i
      while (i < n && srcset[i] !== ',') i++
      descriptor = srcset.slice(start, i)
    }
    if (!url) continue
    const m = descriptor.match(/(\d+(?:\.\d+)?)\s*(w|x)/i)
    // Density descriptors are scaled so 1x (the default) never beats a real width
    const weight = m ? (m[2].toLowerCase() === 'w' ? Number(m[1]) : Number(m[1]) * 1000) : 1000
    out.push({ url, weight })
  }
  return out
}

/** URL of the largest (w/x) candidate of a srcset, or null. */
export function largestSrcsetUrl(srcset: string | null | undefined): string | null {
  if (!srcset) return null
  let best: { url: string; weight: number } | null = null
  for (const c of parseSrcset(srcset)) {
    if (!best || c.weight > best.weight) best = c
  }
  return best?.url ?? null
}

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, d) => { const c = Number(d); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : '' })
    .replace(/&amp;/gi, '&')
}

/**
 * Normalise a JSON-LD articleBody to plain text with paragraphs separated by
 * blank lines. Some sites embed HTML there; markup is reduced to text only
 * (no HTML is passed through). Single-newline-only text is split per line.
 */
function normalizeArticleBody(body: string): string {
  let text = body
  if (/<\/?[a-z][^>]*>/i.test(text)) {
    text = text
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|blockquote)>/gi, '\n\n')
      .replace(/<[^>]*>/g, '')
    text = decodeBasicEntities(text)
  }
  text = text.replace(/\r\n?/g, '\n').trim()
  if (!/\n[ \t]*\n/.test(text)) text = text.replace(/\n+/g, '\n\n')
  return text.replace(/\n[ \t]*\n(?:[ \t]*\n)*/g, '\n\n')
}

/** Flatten a parsed JSON-LD value (arrays, @graph) into candidate objects. */
function collectJsonLdNodes(value: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 3) return
  if (Array.isArray(value)) {
    for (const v of value) collectJsonLdNodes(v, out, depth + 1)
    return
  }
  const obj = value as Record<string, unknown>
  out.push(obj)
  if (obj['@graph']) collectJsonLdNodes(obj['@graph'], out, depth + 1)
}

/**
 * Extract `articleBody` from JSON-LD structured data.
 * News sites often embed their full article text here for SEO, even when the
 * visible page is gated behind a paywall or bot challenge overlay.
 * Uses the pre-mutation metaDoc (scripts are removed during preClean).
 * Requires the JSON-LD <script> to survive stripHeavyTags on the main thread.
 */
export function extractJsonLdArticleBody(doc: Document): string | null {
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]')
  for (const script of scripts) {
    try {
      const nodes: Record<string, unknown>[] = []
      collectJsonLdNodes(JSON.parse(script.textContent || ''), nodes)
      for (const obj of nodes) {
        const type = obj['@type']
        const types: unknown[] = Array.isArray(type) ? type : [type]
        const isArticle = types.some(t => typeof t === 'string' && ARTICLE_TYPE_RE.test(t))
        if (isArticle && typeof obj.articleBody === 'string') {
          const body = normalizeArticleBody(obj.articleBody)
          if (body.length > 300) return body
        }
      }
    } catch {
      // Invalid JSON — skip
    }
  }
  return null
}

export function parseHtml(input: ParseHtmlInput): ParseHtmlResult {
  const { html, articleUrl, cleanerConfig } = input

  // Extract og:image and og:title before any DOM mutation
  const vc = createVirtualConsole(articleUrl)
  const metaDom = new JSDOM(html, { url: articleUrl, virtualConsole: vc })
  const metaDoc = metaDom.window.document
  const ogImageRaw = metaDoc
    .querySelector('meta[property="og:image"]')
    ?.getAttribute('content') || null
  const ogImage = absoluteUrl(ogImageRaw, articleUrl)
  const ogTitle = metaDoc
    .querySelector('meta[property="og:title"]')
    ?.getAttribute('content')?.trim() || null
  const htmlTitle = metaDoc.querySelector('title')?.textContent?.trim() || null

  // Try JSON-LD first — news sites embed full articleBody here even when paywalled.
  // Must run before preClean (which removes <script> tags).
  const jsonLdBody = extractJsonLdArticleBody(metaDoc)
  const hadConsentBanner = hasConsentBanner(metaDoc)
  let fromJsonLd = false

  // Phase 1: pre-clean (safe element removal before Readability)
  const domForCleaning = new JSDOM(html, { url: articleUrl, virtualConsole: vc })
  try {
    preClean(domForCleaning.window.document, cleanerConfig)
  } catch {
    // Fail-open: continue with original HTML if pre-clean fails
  }

  // Phase 2: Readability extraction (uses pre-cleaned HTML)
  const domForReadability = new JSDOM(domForCleaning.serialize(), { url: articleUrl, virtualConsole: vc })
  let article = new Readability(domForReadability.window.document).parse()

  let contentHtml = article?.content || null
  let readabilityTextLen = (article?.textContent || '').replace(/\s+/g, ' ').trim().length

  // Validate Readability result against enhanced content-block scoring.
  const bestBlock = findBestContentBlock(domForCleaning.window.document)
  if (bestBlock && bestBlock.pRatio > 0.3) {
    const bestTextLen = bestBlock.el.textContent?.replace(/\s+/g, ' ').trim().length || 0
    if (bestTextLen > readabilityTextLen * 2) {
      contentHtml = bestBlock.el.innerHTML
      readabilityTextLen = bestTextLen
    }
  }

  // If JSON-LD has substantially more text than Readability/content-scorer, use it.
  // This helps paywalled news sites where the visual HTML only shows a teaser.
  if (jsonLdBody) {
    const jsonLdLen = jsonLdBody.replace(/\s+/g, ' ').trim().length
    if (jsonLdLen > readabilityTextLen * 1.5) {
      // Convert plain text paragraphs to minimal HTML for the post-clean / Turndown pipeline.
      // jsonLdBody is plain text from an untrusted feed, so escape HTML metacharacters
      // before wrapping — otherwise stray </> would be parsed as markup downstream.
      const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      contentHtml = jsonLdBody
        .split(/\n{2,}/)
        .map(p => `<p>${escapeHtml(p.trim().replace(/\n/g, ' '))}</p>`)
        .filter(p => p.length > 7)
        .join('\n')
      fromJsonLd = true
    }
  }

  if (!contentHtml) throw new Error('Readability: could not extract article')

  // Phase 3: post-clean (selector removal + scoring + HTML normalization)
  const contentDom = new JSDOM(contentHtml, { url: articleUrl, virtualConsole: vc })
  const contentDoc = contentDom.window.document
  try {
    postClean(contentDoc, cleanerConfig)
  } catch {
    // Fail-open: continue with Readability output if post-clean fails
  }

  // Simplify <picture> elements to plain <img> before Turndown conversion.
  // Picks the largest srcset candidate; invalid URLs drop the image instead of failing the article.
  for (const pic of contentDoc.querySelectorAll('picture')) {
    const img = pic.querySelector('img')
    if (img) {
      const best = img.getAttribute('src')
        || largestSrcsetUrl(img.getAttribute('srcset'))
        || largestSrcsetUrl(pic.querySelector('source')?.getAttribute('srcset'))
      const abs = absoluteUrl(best, articleUrl)
      img.removeAttribute('srcset')
      if (abs) {
        img.setAttribute('src', abs)
        pic.replaceWith(img)
      } else {
        pic.remove()
      }
    } else {
      const abs = absoluteUrl(largestSrcsetUrl(pic.querySelector('source')?.getAttribute('srcset')), articleUrl)
      if (abs) {
        const newImg = contentDoc.createElement('img')
        newImg.setAttribute('src', abs)
        pic.replaceWith(newImg)
      } else {
        pic.remove()
      }
    }
  }

  // The content-scorer path returns un-fixed HTML: make remaining image URLs absolute.
  for (const img of contentDoc.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src') || ''
    if (/^(data:|https?:)/i.test(src)) continue
    const abs = absoluteUrl(src, articleUrl)
    if (abs) img.setAttribute('src', abs)
  }

  let fullText = turndown.turndown(contentDoc.body.innerHTML)
  fullText = fullText.replace(
    /\[\s*\n+\s*(!\[[^\]]*\]\([^)]*\))\s*\n+\s*\]\s*\(([^)]*)\)/g,
    (_m, img, url) => `[${img}](${url})`,
  )
  fullText = fullText.replace(
    /\[([^\]]*(?:\n[^\]]*)+)\]\(([^)]+)\)/g,
    (_m, text, url) => `[${text.replace(/\s*\n\s*/g, ' ').trim()}](${url})`,
  )
  const excerpt = markdownToExcerpt(fullText)

  const title = article?.title || ogTitle || htmlTitle
  return { fullText, ogImage, excerpt, title, fromJsonLd, hadConsentBanner }
}

// piscina default export: receives serializable input, returns serializable output
export default function (input: ParseHtmlInput): ParseHtmlResult {
  return parseHtml(input)
}
