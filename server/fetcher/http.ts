import { safeFetch } from './ssrf.js'
import { fetchViaFlareSolverr } from './flaresolverr.js'
import { parseRetryAfter } from './hostBackoff.js'

export const USER_AGENT = 'Mozilla/5.0 (compatible; RSSReader/1.0)'
export const DEFAULT_TIMEOUT = 15_000
export const DISCOVERY_TIMEOUT = 10_000
export const PROBE_TIMEOUT = 5_000

export const MAX_HTML_BYTES = 10 * 1024 * 1024

const ARTICLE_HEADERS = {
  'User-Agent': USER_AGENT,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'de,en;q=0.8,*;q=0.5',
}

export interface FetchHtmlResult {
  html: string
  contentType: string
  usedFlareSolverr: boolean
  /** URL after redirects (the requested URL when unknown) */
  finalUrl: string
}

/** Non-2xx response that was not resolved by the browser fallback. */
export class HttpStatusError extends Error {
  constructor(public status: number, public retryAfterMs?: number) {
    super(`HTTP ${status}`)
    this.name = 'HttpStatusError'
  }
}

/**
 * Extract charset from a Content-Type header.
 * e.g. "text/html; charset=Shift_JIS" → "shift_jis"
 */
function charsetFromContentType(ct: string): string | null {
  const m = ct.match(/charset\s*=\s*"?([^"\s;]+)/i)
  return m ? m[1].toLowerCase() : null
}

/**
 * Detect encoding declaration from the beginning of a byte sequence.
 * HTML: <meta charset="..."> / <meta http-equiv="Content-Type" content="...; charset=...">
 * XML:  <?xml version="1.0" encoding="..."?>
 * Only scans ASCII-compatible portions to avoid being affected by BOM or binary headers.
 */
function charsetFromBytes(buf: Uint8Array): string | null {
  // Read the first 2048 bytes as ASCII — charset declarations are always ASCII-range
  const head = String.fromCharCode(...buf.slice(0, 2048))
  // XML: <?xml version="1.0" encoding="Shift_JIS"?>
  const mx = head.match(/<\?xml\s[^?]*encoding\s*=\s*["']([^"']+)/i)
  if (mx) return mx[1].toLowerCase()
  // HTML: <meta charset="Shift_JIS">
  const m1 = head.match(/<meta\s[^>]*charset\s*=\s*"?([^"\s;>]+)/i)
  if (m1) return m1[1].toLowerCase()
  // HTML: <meta http-equiv="Content-Type" content="text/html; charset=EUC-JP">
  // Also handles reversed attribute order: <meta content="...; charset=EUC-JP" http-equiv="Content-Type">
  const m2 = head.match(/<meta\s[^>]*http-equiv\s*=\s*"?Content-Type"?[^>]*content\s*=\s*"[^"]*charset=([^"\s;]+)/i)
  if (m2) return m2[1].toLowerCase()
  const m3 = head.match(/<meta\s[^>]*content\s*=\s*"[^"]*charset=([^"\s;]+)"[^>]*http-equiv\s*=\s*"?Content-Type"?/i)
  if (m3) return m3[1].toLowerCase()
  return null
}

/**
 * Decode response body with auto-detected encoding.
 * Priority: Content-Type charset → HTML meta charset → UTF-8 fallback
 *
 * The response body must not have been consumed yet (no prior .text() or .arrayBuffer() call).
 */
export async function decodeResponse(res: Response): Promise<string> {
  const ct = res.headers.get('content-type') || ''
  const headerCharset = charsetFromContentType(ct)

  // Content-Type explicitly specifies UTF-8 — use res.text() for fast path
  if (headerCharset && /^utf-?8$/i.test(headerCharset)) {
    return res.text()
  }

  // charset unknown or non-UTF-8 → read as binary and detect
  const buf = new Uint8Array(await res.arrayBuffer())
  const charset = headerCharset || charsetFromBytes(buf) || 'utf-8'

  try {
    return new TextDecoder(charset, { fatal: false }).decode(buf)
  } catch {
    // Fall back to UTF-8 for unknown charset labels
    return new TextDecoder('utf-8', { fatal: false }).decode(buf)
  }
}

/** Throw for obviously non-HTML payloads (pdf, images, media, binary downloads). */
function assertHtmlLike(contentType: string): void {
  const ct = contentType.split(';')[0].trim().toLowerCase()
  if (/^(image|audio|video|font)\//.test(ct) || ct === 'application/pdf' || ct === 'application/octet-stream' || ct === 'application/zip') {
    throw new Error(`Unsupported content type: ${ct}`)
  }
}

/**
 * Decode the response, enforcing MAX_HTML_BYTES while streaming (a missing or
 * lying Content-Length must not let a huge body into memory).
 */
async function decodeLimited(res: Response): Promise<string> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_HTML_BYTES) {
    throw new Error(`Response too large: ${declared} bytes`)
  }
  const reader = res.body?.getReader?.()
  if (!reader) return decodeResponse(res)
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_HTML_BYTES) {
      await reader.cancel().catch(() => {})
      throw new Error(`Response too large: exceeds ${MAX_HTML_BYTES} bytes`)
    }
    chunks.push(value)
  }
  const buf = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { buf.set(c, off); off += c.byteLength }
  return decodeResponse(new Response(buf, { headers: res.headers }))
}

/**
 * Fetch HTML from an external URL with safeFetch (SSRF-protected) + FlareSolverr fallback.
 * For internal URLs (e.g. RSS Bridge), use plain fetch() directly instead.
 */
export async function fetchHtml(url: string, opts?: {
  timeout?: number
  useFlareSolverr?: boolean
  /** Never fall back to the browser (alternates, extra pages) */
  noBrowser?: boolean
}): Promise<FetchHtmlResult> {
  const timeout = opts?.timeout ?? DEFAULT_TIMEOUT

  // Go straight to FlareSolverr if requested
  if (opts?.useFlareSolverr) {
    const flare = await fetchViaFlareSolverr(url)
    if (!flare) throw new Error('FlareSolverr failed')
    return { html: flare.body, contentType: flare.contentType, usedFlareSolverr: true, finalUrl: flare.url || url }
  }

  let res: Response
  try {
    res = await safeFetch(url, {
      headers: ARTICLE_HEADERS,
      signal: AbortSignal.timeout(timeout),
    })
  } catch {
    // Network-level failure (ECONNRESET, DNS, timeout, etc.) — try FlareSolverr
    if (opts?.noBrowser) throw new Error('Fetch failed')
    const flare = await fetchViaFlareSolverr(url)
    if (!flare) throw new Error('Fetch failed and FlareSolverr unavailable')
    return { html: flare.body, contentType: flare.contentType, usedFlareSolverr: true, finalUrl: flare.url || url }
  }

  if (!res.ok) {
    // Only invoke the browser for responses that look like bot challenges:
    // 403/503 always, other non-2xx only with an explicit challenge marker.
    // 404/500/etc. won't be resolved by a browser session — avoid the Chromium overhead.
    const h = res.headers
    const hasChallengeHeader =
      h?.get('cf-mitigated')?.toLowerCase() === 'challenge' || !!h?.has('x-datadome') || !!h?.has('x-dd-b')
    const isChallenge = res.status === 403 || res.status === 503 || hasChallengeHeader
    const retryAfterMs = parseRetryAfter(h?.get('retry-after'))
    if (!isChallenge || opts?.noBrowser) throw new HttpStatusError(res.status, retryAfterMs)
    const flare = await fetchViaFlareSolverr(url)
    if (!flare) throw new HttpStatusError(res.status, retryAfterMs)
    return { html: flare.body, contentType: flare.contentType, usedFlareSolverr: true, finalUrl: flare.url || url }
  }

  const contentType = res.headers.get('content-type') || ''
  assertHtmlLike(contentType)
  return {
    html: await decodeLimited(res),
    contentType,
    usedFlareSolverr: false,
    finalUrl: res.url || url,
  }
}
