import {
  getEnabledFeeds,
  countStaleArticlesByFeed,
  getArticlesNeedingRefresh,
  getExistingArticleUrls,
  getFeedById,
  getRetryArticles,
  getRetryStats,
  insertArticle,
  markArticleRefreshAttempted,
  normalizeUrl,
  updateArticleContent,
  updateFeedError,
  updateFeedRateLimit,
  updateFeedCacheHeaders,
  updateFeedSchedule,
  type Feed,
  type Article,
} from './db.js'

import { Semaphore, KeyedSemaphore, hostOf, isAnchorUrl, CONCURRENCY, RETRY_MAX_ATTEMPTS, RETRY_BATCH_LIMIT, errorMessage } from './fetcher/util.js'
import { hostBackoff } from './fetcher/hostBackoff.js'
import { HttpStatusError } from './fetcher/http.js'
import { detectAndStoreSimilarArticles } from './similarity.js'
import { type FetchProgressEvent, emitProgress, markFeedDone } from './fetcher/progress.js'
import { fetchFullText, isBotBlockPage, convertHtmlToMarkdown, markdownToExcerpt, MIN_EXTRACTED_LENGTH } from './fetcher/content.js'
import { type FetchRssResult, type RssItem, fetchAndParseRss, RateLimitError } from './fetcher/rss.js'
import { computeInterval, computeEmpiricalInterval, sqliteFuture, DEFAULT_INTERVAL } from './fetcher/schedule.js'
import { detectLanguage } from './fetcher/ai.js'
import { autoSummarizeIfNeeded } from './fetcher/label-summarize.js'
import { logger } from './logger.js'

const log = logger.child('fetcher')

/** Max concurrent article fetches per host (politeness), within the global CONCURRENCY. */
const PER_HOST_CONCURRENCY = 2
const hostLimiter = new KeyedSemaphore(PER_HOST_CONCURRENCY)

/** Retry candidates fetched per run before paused hosts are filtered out (batch size stays RETRY_BATCH_LIMIT). */
const RETRY_CANDIDATE_POOL = Math.max(RETRY_BATCH_LIMIT * 20, 100)

/** Bounds fire-and-forget auto-summarization so a big batch can't flood the AI provider. */
const summarizeSemaphore = new Semaphore(2)
function scheduleAutoSummarize(articleId: number, fullText: string | null, isExcerptOnly: boolean): void {
  void summarizeSemaphore.run(() => autoSummarizeIfNeeded(articleId, fullText, isExcerptOnly))
}

/**
 * Run `fn` under the per-host limit first, then the global semaphore, so a slow
 * host's waiting tasks never occupy global slots.
 */
function runPolite<T>(semaphore: Semaphore, url: string, fn: () => Promise<T>): Promise<T> {
  return hostLimiter.run(hostOf(url), () => semaphore.run(fn))
}

// --- Re-exports (preserve existing import sites) ---
export { normalizeDate } from './fetcher/util.js'
export { type FetchProgressEvent, fetchProgress, getFeedState } from './fetcher/progress.js'
export { discoverRssUrl } from './fetcher/rss.js'
export { detectLanguage, summarizeArticle, streamSummarizeArticle, translateArticle, streamTranslateArticle } from './fetcher/ai.js'
export type { AiTextResult, AiBillingMode } from './fetcher/ai.js'

/**
 * Replace garbage-extracted articles with the RSS excerpt when one is now
 * available. Some sites (thin SPAs like essay.ink) return so little body
 * HTML that Readability falls back to the OG title alone, leaving stored
 * `full_text` as just a handful of characters. The new-article path
 * already handles this via the `listingExcerpt` fallback in
 * `fetchArticleContent`, but articles saved before that fallback existed,
 * or saved when the RSS excerpt was temporarily missing, stay broken
 * indefinitely because the retry queue only picks up rows with
 * `last_error` set.
 *
 * Piggyback on every regular RSS fetch: for items still in the current
 * feed whose stored body is shorter than `MIN_EXTRACTED_LENGTH`, swap in
 * the markdown-converted RSS excerpt when it's larger than what's stored.
 */
function refreshStaleArticles(feedId: number, rssItems: RssItem[]): void {
  const refreshCandidates = getArticlesNeedingRefresh(feedId, MIN_EXTRACTED_LENGTH)
  if (refreshCandidates.length === 0) return
  // Match RSS items against candidate articles using the same URL
  // normalization the rest of the DB layer uses. Without this, a RSS item
  // with a raw Unicode path won't line up with a stored article whose URL
  // is percent-encoded (or vice versa) and the article would incorrectly
  // be treated as rolled off the feed.
  const itemsByUrl = new Map(rssItems.map(i => [normalizeUrl(i.url), i]))
  const now = new Date().toISOString()
  for (const candidate of refreshCandidates) {
    const rssItem = itemsByUrl.get(normalizeUrl(candidate.url))
    const currentLen = (candidate.full_text ?? '').replace(/\s+/g, ' ').trim().length
    const md = rssItem?.excerpt ? convertHtmlToMarkdown(rssItem.excerpt) : ''
    const mdLen = md.replace(/\s+/g, ' ').trim().length

    if (md && mdLen > currentLen) {
      updateArticleContent(candidate.id, {
        full_text: md,
        full_text_is_excerpt: 1,
        excerpt: markdownToExcerpt(md),
        // The old full_text was garbage, so any derived summary or
        // translation produced from it is also garbage. Clear them so
        // the UI / chat tools regenerate on next access.
        summary: null,
        full_text_translated: null,
        translated_lang: null,
        last_refresh_attempt_at: now,
      })
      log.info({ url: candidate.url, prevLen: currentLen, newLen: mdLen }, 'refreshed stale article with RSS excerpt')
    } else {
      // Couldn't improve this one (no RSS excerpt, or excerpt no longer in
      // the current feed). Record the attempt so the backoff window kicks
      // in and we don't keep bypassing the RSS HTTP cache for this feed
      // indefinitely. Use the lightweight helper so we don't trigger a
      // Meilisearch resync for a no-op update.
      markArticleRefreshAttempted(candidate.id, now)
    }
  }
}

// --- Article content fetching (shared by feed pipeline & clip) ---

export interface FetchedContent {
  fullText: string | null
  /** True when fullText came from the RSS excerpt fallback rather than genuine page extraction */
  isExcerptFallback: boolean
  ogImage: string | null
  excerpt: string | null
  lang: string | null
  lastError: string | null
  /** Title extracted by fetchFullText (from OGP etc.) */
  title: string | null
  /** The host is paused by the circuit breaker: nothing was fetched */
  deferredByBackoff?: boolean
}

/** Statuses that count towards the per-host circuit breaker (after the browser fallback also failed). */
const BLOCKING_STATUSES = new Set([403, 429, 503])

export async function fetchArticleContent(
  url: string,
  options?: {
    requiresJsChallenge?: boolean
    /** CSS Bridge listing-page excerpt, used as fullText fallback */
    listingExcerpt?: string
    /** Existing article data for retry (skips fetch if full_text present and not excerpt-only) */
    existingArticle?: { full_text: string | null; full_text_is_excerpt?: number; og_image: string | null; lang: string | null }
    /**
     * Honour the per-host backoff (background feed/retry fetches). Omitted for
     * user-initiated fetches (clip, manual refetch), which always go through.
     */
    respectHostBackoff?: boolean
    /** Called right before the first network request (not when the fetch is skipped or deferred) */
    onFetchStart?: () => void
  },
): Promise<FetchedContent> {
  let fullText: string | null = null
  let isExcerptFallback = false
  let ogImage: string | null = null
  let excerpt: string | null = null
  let lang: string | null = null
  let lastError: string | null = null
  let title: string | null = null
  let consentWall = false
  let deferredByBackoff = false

  const existing = options?.existingArticle
  // An excerpt-fallback article never got genuine page extraction, so a retry
  // must attempt a real fetch again rather than short-circuiting on the stored text.
  const existingExcerpt = existing?.full_text_is_excerpt ? existing.full_text : null

  // Step 1: Fetch full text (skip if retry article already has real content)
  // For anchor-link articles (URL has # fragment), the page is shared across
  // multiple items, so page fetch would return irrelevant content. Use RSS
  // inline content (content:encoded) directly if available.
  const isAnchorLink = isAnchorUrl(url)

  if (existing?.full_text && !existingExcerpt) {
    fullText = existing.full_text
    ogImage = existing.og_image
  } else if (isAnchorLink && options?.listingExcerpt) {
    fullText = convertHtmlToMarkdown(options.listingExcerpt)
    excerpt = markdownToExcerpt(fullText)
  } else {
    const host = hostOf(url)
    const gate = options?.respectHostBackoff ? hostBackoff.check(host) : 'go'
    if (gate === 'paused') {
      // Circuit breaker open: no HTTP or browser call. New articles still get the
      // excerpt fallback below (or 'host backoff'), so they appear at once.
      deferredByBackoff = true
      lastError = 'host backoff'
    } else {
      let outcomeRecorded = false
      try {
        options?.onFetchStart?.()
        const result = await fetchFullText(url, { requiresJsChallenge: options?.requiresJsChallenge })
        fullText = result.fullText
        ogImage = result.ogImage
        excerpt = result.excerpt
        title = result.title
        consentWall = result.wall === 'consent'
        // Blocked outcomes (bot-block page, consent wall) count; anything else that answered is a success
        outcomeRecorded = true
        if (result.wall) hostBackoff.recordBlocked(host)
        else hostBackoff.recordSuccess(host)
      } catch (err) {
        lastError = `fetchFullText: ${errorMessage(err)}`
        if (err instanceof HttpStatusError && BLOCKING_STATUSES.has(err.status)) {
          outcomeRecorded = true
          hostBackoff.recordBlocked(host, err.retryAfterMs)
        }
      } finally {
        // Network errors, 404/500 etc. are neutral but must free a half-open probe slot
        if (!outcomeRecorded) hostBackoff.recordNeutral(host)
      }
    }
  }

  // Fallback: use RSS inline content (new articles) or the previously-stored
  // excerpt-fallback text (retry of an excerpt-only article) when page fetch
  // failed, returned a bot-block page, or extracted text is too short (e.g.
  // SPA sites where content is in display:none for SEO). This is the last
  // resort after fetchFullText and its internal FlareSolverr retry (which
  // also uses MIN_EXTRACTED_LENGTH) have both failed to produce enough content.
  if (options?.listingExcerpt || existingExcerpt) {
    const extractedLen = fullText?.replace(/\s+/g, ' ').trim().length ?? 0
    const shouldFallback = !fullText || consentWall || isBotBlockPage(fullText) || extractedLen < MIN_EXTRACTED_LENGTH
    if (shouldFallback) {
      const fallbackText = options?.listingExcerpt ? convertHtmlToMarkdown(options.listingExcerpt) : existingExcerpt!
      const fallbackLen = fallbackText.replace(/\s+/g, ' ').trim().length
      // Only use the fallback if it's more substantial than what we extracted
      if (fallbackLen > extractedLen) {
        log.info({ url, extractedLen, fallbackLen }, 'using RSS/stored excerpt as fallback')
        fullText = fallbackText
        isExcerptFallback = true
        excerpt = markdownToExcerpt(fallbackText)
        ogImage = ogImage ?? existing?.og_image ?? null
        lastError = null
      }
    }
  }

  // A bot-block page or consent wall that survived (no excerpt fallback) is not
  // an article: drop it and flag an error so the retry queue picks it up again.
  if (fullText && !isExcerptFallback && !lastError && (consentWall || isBotBlockPage(fullText))) {
    fullText = null
    excerpt = null
    lastError = consentWall ? 'consent wall' : 'bot block page'
  }

  // Step 2: Detect language (local, no API call)
  if (fullText && !(existing?.lang)) {
    lang = detectLanguage(fullText)
  } else if (existing) {
    lang = existing.lang
  }

  return { fullText, isExcerptFallback, ogImage, excerpt, lang, lastError, title, ...(deferredByBackoff ? { deferredByBackoff } : {}) }
}

// --- Article processing ---

interface NewArticle {
  kind: 'new'
  feed_id: number
  title: string
  url: string
  published_at: string | null
  requires_js_challenge?: boolean
  /** Excerpt from listing page (CSS Bridge content_selector), used as fullText fallback */
  excerpt?: string
}

interface RetryArticle {
  kind: 'retry'
  article: Article
}

type ArticleTask = NewArticle | RetryArticle

const taskUrl = (task: ArticleTask): string => (task.kind === 'new' ? task.url : task.article.url)

/**
 * 'retry': a retry article still needs another attempt (error, or still excerpt-only).
 * 'deferred': the host is paused by the circuit breaker and a retry row was left untouched
 * (no retry_count / last_retry_at change). 'done': nothing more to do.
 */
type ProcessOutcome = 'done' | 'retry' | 'deferred'

async function processArticle(task: ArticleTask): Promise<ProcessOutcome> {
  const articleUrl = taskUrl(task)

  const requiresJsChallenge = task.kind === 'new'
    ? task.requires_js_challenge
    : !!getFeedById(task.article.feed_id)?.requires_js_challenge

  const content = await fetchArticleContent(articleUrl, {
    requiresJsChallenge,
    listingExcerpt: task.kind === 'new' ? task.excerpt : undefined,
    existingArticle: task.kind === 'retry' ? task.article : undefined,
    respectHostBackoff: true,
    // Only a retry that really hits the network counts as an attempt
    onFetchStart: task.kind === 'retry'
      ? () => updateArticleContent(task.article.id, { last_retry_at: new Date().toISOString() })
      : undefined,
  })

  // Paused host: a retry row stays exactly as it is (it keeps its text and retry budget)
  if (task.kind === 'retry' && content.deferredByBackoff) return 'deferred'

  const effectiveLang = content.lang || (task.kind === 'retry' ? task.article.lang : null)

  // Persist
  if (task.kind === 'new') {
    try {
      const articleId = insertArticle({
        feed_id: task.feed_id,
        title: task.title,
        url: task.url,
        published_at: task.published_at,
        lang: effectiveLang,
        full_text: content.fullText,
        full_text_is_excerpt: content.isExcerptFallback ? 1 : 0,
        full_text_translated: null,
        summary: null,
        excerpt: content.excerpt,
        og_image: content.ogImage,
        last_error: content.lastError,
      })
      // Fire-and-forget: detect similar articles asynchronously
      void detectAndStoreSimilarArticles(articleId, task.title, task.feed_id, task.published_at)
      // Fire-and-forget: auto-summarize if article matches a label with auto_summarize=1
      scheduleAutoSummarize(articleId, content.fullText, content.isExcerptFallback)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('UNIQUE constraint failed')) {
        log.warn(`insertArticle failed for ${task.url}: ${msg}`)
      }
    }
  } else {
    // A failed retry must not wipe what is already stored (undefined = unchanged).
    const genuine = !!content.fullText && !content.isExcerptFallback && !content.lastError
    const wasExcerptOnly = !!task.article.full_text_is_excerpt
    updateArticleContent(task.article.id, {
      lang: effectiveLang,
      full_text: content.fullText ?? undefined,
      full_text_is_excerpt: content.fullText ? (content.isExcerptFallback ? 1 : 0) : undefined,
      excerpt: content.excerpt ?? undefined,
      og_image: content.ogImage ?? undefined,
      last_error: content.lastError,
      // Derived data was built from the old excerpt-only text: regenerate on next access
      ...(genuine && wasExcerptOnly ? { summary: null, full_text_translated: null, translated_lang: null } : {}),
    })
    if (genuine) scheduleAutoSummarize(task.article.id, content.fullText, false)
  }
  return content.lastError || content.isExcerptFallback ? 'retry' : 'done'
}

// --- Single feed fetch ---

export async function fetchSingleFeed(
  feed: Feed,
  onProgress?: (event: FetchProgressEvent) => void,
  opts?: { skipCache?: boolean },
): Promise<void> {
  const semaphore = new Semaphore(CONCURRENCY)

  let rssResult: FetchRssResult
  try {
    // Bypass HTTP cache if this feed still has stale garbage-extracted
    // articles. RSS XML is often unchanged for old items, so a 304 / cache
    // hit would skip the refresh path and the broken articles would never
    // get a chance to be repaired.
    const skipCache = opts?.skipCache || countStaleArticlesByFeed(feed.id, MIN_EXTRACTED_LENGTH) > 0
    rssResult = await fetchAndParseRss(feed, { ...opts, skipCache })
    updateFeedError(feed.id, null)
    updateFeedCacheHeaders(feed.id, rssResult.etag, rssResult.lastModified, rssResult.contentHash)
  } catch (err) {
    if (err instanceof RateLimitError) {
      log.warn(`Feed ${feed.name}: ${err.message}`)
      updateFeedRateLimit(feed.id, err.retryAfterSeconds)
      return
    }
    const msg = errorMessage(err)
    log.error(`Feed ${feed.name}: ${msg}`)
    updateFeedError(feed.id, msg)
    return
  }

  if (rssResult.notModified) {
    // Reschedule using stored interval (or default)
    const interval = feed.check_interval ?? DEFAULT_INTERVAL
    updateFeedSchedule(feed.id, sqliteFuture(interval), interval)
    log.info(`Feed ${feed.name}: not modified (304)`)
    return
  }

  // Compute and store adaptive interval
  {
    const empirical = computeEmpiricalInterval(rssResult.items)
    const interval = computeInterval(rssResult.httpCacheSeconds, rssResult.rssTtlSeconds, empirical)
    updateFeedSchedule(feed.id, sqliteFuture(interval), interval)
  }

  const urls = rssResult.items.map(i => i.url)
  const existing = getExistingArticleUrls(urls)
  refreshStaleArticles(feed.id, rssResult.items)

  const tasks: ArticleTask[] = rssResult.items
    .filter(item => !existing.has(item.url))
    .map(item => ({
      kind: 'new' as const,
      feed_id: feed.id,
      title: item.title,
      url: item.url,
      published_at: item.published_at,
      requires_js_challenge: !!feed.requires_js_challenge,
      excerpt: item.excerpt,
    }))

  if (tasks.length === 0) {
    log.info(`Feed ${feed.name}: no new articles`)
    return
  }

  const total = tasks.length
  let fetched = 0

  const foundEvent: FetchProgressEvent = { type: 'feed-articles-found', feed_id: feed.id, total }
  emitProgress(foundEvent)
  onProgress?.(foundEvent)

  log.info(`Feed ${feed.name}: processing ${total} articles`)
  await Promise.all(
    tasks.map(task =>
      runPolite(semaphore, taskUrl(task), async () => {
        try {
          await processArticle(task)
          if (task.kind === 'new') {
            fetched++
            const doneEvent: FetchProgressEvent = { type: 'article-done', feed_id: feed.id, fetched, total }
            emitProgress(doneEvent)
            onProgress?.(doneEvent)
          }
        } catch (err) {
          log.error('Article error:', err)
          if (task.kind === 'new') {
            fetched++
            const doneEvent: FetchProgressEvent = { type: 'article-done', feed_id: feed.id, fetched, total }
            emitProgress(doneEvent)
            onProgress?.(doneEvent)
          }
        }
      }),
    ),
  )

  const completeEvent: FetchProgressEvent = { type: 'feed-complete', feed_id: feed.id }
  markFeedDone(feed.id)
  emitProgress(completeEvent)
  onProgress?.(completeEvent)

  log.info(`Feed ${feed.name}: done`)
}

// --- Main entry point ---

export async function fetchAllFeeds(
  onProgress?: (event: FetchProgressEvent) => void,
): Promise<void> {
  const feeds = getEnabledFeeds()
  const semaphore = new Semaphore(CONCURRENCY)

  const allTasks: ArticleTask[] = []

  // Phase A: Fetch RSS for each feed and collect new articles (per-feed limit)
  // Track new article counts per feed for progress events
  const feedNewCounts = new Map<number, number>()

  await Promise.all(
    feeds.map(feed =>
      semaphore.run(async () => {
        try {
          const skipCache = countStaleArticlesByFeed(feed.id, MIN_EXTRACTED_LENGTH) > 0
          const rssResult = await fetchAndParseRss(feed, { skipCache })
          updateFeedError(feed.id, null)
          updateFeedCacheHeaders(feed.id, rssResult.etag, rssResult.lastModified, rssResult.contentHash)

          if (rssResult.notModified) {
            const interval = feed.check_interval ?? DEFAULT_INTERVAL
            updateFeedSchedule(feed.id, sqliteFuture(interval), interval)
            log.info(`Feed ${feed.name}: not modified (304)`)
            feedNewCounts.set(feed.id, 0)
            return
          }

          // Compute and store adaptive interval
          {
            const empirical = computeEmpiricalInterval(rssResult.items)
            const interval = computeInterval(rssResult.httpCacheSeconds, rssResult.rssTtlSeconds, empirical)
            updateFeedSchedule(feed.id, sqliteFuture(interval), interval)
          }

          const urls = rssResult.items.map(i => i.url)
          const existing = getExistingArticleUrls(urls)
          refreshStaleArticles(feed.id, rssResult.items)

          const newItems: ArticleTask[] = rssResult.items
            .filter(item => !existing.has(item.url))
            .map(item => ({
              kind: 'new' as const,
              feed_id: feed.id,
              title: item.title,
              url: item.url,
              published_at: item.published_at,
              requires_js_challenge: !!feed.requires_js_challenge,
              excerpt: item.excerpt,
            }))

          allTasks.push(...newItems)
          feedNewCounts.set(feed.id, newItems.length)
        } catch (err) {
          if (err instanceof RateLimitError) {
            log.warn(`Feed ${feed.name}: ${err.message}`)
            updateFeedRateLimit(feed.id, err.retryAfterSeconds)
            return
          }
          const msg = errorMessage(err)
          log.error(`Feed ${feed.name}: ${msg}`)
          updateFeedError(feed.id, msg)
        }
      }),
    ),
  )

  // Phase B: Add retry candidates with backoff
  const retryStats = getRetryStats()
  if (retryStats.eligible > 0 || retryStats.backoff_waiting > 0 || retryStats.exceeded > 0) {
    log.info(`Retry: ${retryStats.eligible} eligible, ${retryStats.backoff_waiting} backoff-waiting, ${retryStats.exceeded} exceeded max attempts`)
  }
  // Fetch a wider candidate pool and drop rows of paused hosts, so a few blocked
  // hosts cannot occupy the small per-run batch and starve everything else.
  const retryArticles = getRetryArticles(RETRY_MAX_ATTEMPTS, RETRY_CANDIDATE_POOL)
    .filter(a => !hostBackoff.isPaused(hostOf(a.url)))
    .slice(0, RETRY_BATCH_LIMIT)
  // last_retry_at is stamped in processArticle, right before the network request
  for (const article of retryArticles) {
    allTasks.push({ kind: 'retry', article })
  }

  if (allTasks.length === 0) {
    log.info('No articles to process')
    return
  }

  const newCount = allTasks.filter(t => t.kind === 'new').length
  const retryCount = allTasks.filter(t => t.kind === 'retry').length
  log.info(
    `Processing ${allTasks.length} articles (${newCount} new, ${retryCount} retry)`,
  )

  // Emit feed-articles-found for each feed with new articles
  for (const [feedId, count] of feedNewCounts) {
    if (count > 0) {
      const event: FetchProgressEvent = { type: 'feed-articles-found', feed_id: feedId, total: count }
      emitProgress(event)
      onProgress?.(event)
    }
  }

  // Phase C: Process each article with semaphore
  // Per-feed counters for progress (only count 'new' articles)
  const feedFetchedCounts = new Map<number, number>()
  const processingSemaphore = new Semaphore(CONCURRENCY)
  await Promise.all(
    allTasks.map(task =>
      runPolite(processingSemaphore, taskUrl(task), async () => {
        let retryFailed = false
        let deferred = false
        try {
          const outcome = await processArticle(task)
          retryFailed = outcome === 'retry'
          deferred = outcome === 'deferred'
        } catch (err) {
          log.error('Article error:', err)
          retryFailed = true
          if (task.kind === 'retry') {
            const msg = err instanceof Error ? err.message : String(err)
            updateArticleContent(task.article.id, {
              last_error: msg,
            })
          }
        }
        // Single place where retry_count is incremented — covers both
        // the returned-error path and the thrown-exception path.
        if (task.kind === 'retry' && retryFailed && !deferred) {
          updateArticleContent(task.article.id, {
            retry_count: (task.article.retry_count ?? 0) + 1,
          })
        }
        if (task.kind === 'new') {
          const feedId = task.feed_id
          const prev = feedFetchedCounts.get(feedId) ?? 0
          const fetched = prev + 1
          feedFetchedCounts.set(feedId, fetched)
          const total = feedNewCounts.get(feedId) ?? 0
          const event: FetchProgressEvent = { type: 'article-done', feed_id: feedId, fetched, total }
          emitProgress(event)
          onProgress?.(event)
        }
      }),
    ),
  )

  // Emit feed-complete for each feed
  for (const [feedId, count] of feedNewCounts) {
    if (count > 0) {
      markFeedDone(feedId)
      const event: FetchProgressEvent = { type: 'feed-complete', feed_id: feedId }
      emitProgress(event)
      onProgress?.(event)
    }
  }

  log.info('Batch complete')
}
