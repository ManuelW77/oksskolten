import type { Cache, ScopedMutator } from 'swr'
import type { ArticleListItem } from '../../shared/types'

/**
 * Helpers for the SWR caches behind the article lists (useSWRInfinite).
 *
 * An infinite list keeps its pages twice: one entry per page under the page's
 * URL, and one aggregate entry under `$inf$<first page URL>` holding the pages
 * array plus the loaded size. Both have to be kept consistent, otherwise SWR
 * re-fetches "changed" pages or overwrites patches with stale page entries.
 */

const INFINITE_PREFIX = '$inf$'
const LIST_URL_RE = /^\/api\/(articles|labels\/\d+\/articles)\?/

/** Fired when finished background work (e.g. a feed fetch) may have produced new articles. */
export const LISTS_STALE_EVENT = 'oksskolten:lists-stale'

export function dispatchListsStale(): void {
  window.dispatchEvent(new Event(LISTS_STALE_EVENT))
}

/** Common URL prefix of all pages of a list (everything before `offset=0`). */
export function listPagePrefix(firstKey: string): string {
  const idx = firstKey.lastIndexOf('offset=0')
  return idx >= 0 ? firstKey.slice(0, idx) : firstKey
}

/**
 * Drop the cached pages of a list so the next load starts from page 1 with
 * fresh data. With `includeAggregate` the aggregate entry (data + loaded size)
 * goes too — only safe while no hook is subscribed to that key.
 */
export function clearListCache(cache: Cache, firstKey: string, includeAggregate: boolean): void {
  const prefix = listPagePrefix(firstKey)
  for (const key of [...cache.keys()]) {
    if (typeof key === 'string' && key.startsWith(prefix)) cache.delete(key)
  }
  if (includeAggregate) cache.delete(INFINITE_PREFIX + firstKey)
}

const BUSY_RETRY_MS = 300
const BUSY_RETRY_ATTEMPTS = 20

interface PageLike { articles: ArticleListItem[] }

/**
 * Rewrite the cached pages of every article list that contains an article for
 * which `affects` is true. Lists without cached data (e.g. one currently
 * loading for the first time) are never touched: mutating such a key would
 * make SWR discard its in-flight fetch. Aggregate entries and page entries are
 * transformed with the same function so they stay consistent.
 */
function rewriteCachedLists(
  cache: Cache,
  mutate: ScopedMutator,
  affects: (a: ArticleListItem) => boolean,
  rewrite: (pages: PageLike[]) => PageLike[],
  retry: (attemptsLeft: number) => void,
  attemptsLeft: number,
  urlFilter?: (listUrl: string) => boolean,
): void {
  let busy = false
  for (const key of [...cache.keys()]) {
    if (typeof key !== 'string') continue
    const isAggregate = key.startsWith(INFINITE_PREFIX)
    const url = isAggregate ? key.slice(INFINITE_PREFIX.length) : key
    if (!LIST_URL_RE.test(url)) continue
    if (urlFilter && !urlFilter(url)) continue
    const state = cache.get(key)
    const data = state?.data as PageLike | PageLike[] | undefined
    if (!data) continue
    const pages = Array.isArray(data) ? data : [data]
    if (!pages.some(p => p?.articles?.some(affects))) continue
    // A list that is loading its next page: mutating it now would make SWR
    // discard that page. Rewrite it once the load has settled.
    if (isAggregate && state?.isValidating) {
      busy = true
      continue
    }
    const next = rewrite(pages)
    void mutate(key, Array.isArray(data) ? next : next[0], { revalidate: false })
  }
  if (busy && attemptsLeft > 0) {
    setTimeout(() => retry(attemptsLeft - 1), BUSY_RETRY_MS)
  }
}

/** Patch matching articles inside every cached article list, in place and without revalidating. */
export function patchCachedArticles(
  cache: Cache,
  mutate: ScopedMutator,
  match: (a: ArticleListItem) => boolean,
  update: (a: ArticleListItem) => ArticleListItem,
  attemptsLeft = BUSY_RETRY_ATTEMPTS,
): void {
  rewriteCachedLists(
    cache,
    mutate,
    match,
    pages => pages.map(p => ({ ...p, articles: p.articles.map(a => (match(a) ? update(a) : a)) })),
    left => patchCachedArticles(cache, mutate, match, update, left),
    attemptsLeft,
  )
}

/**
 * Drop matching articles from every cached article list, in place and without
 * revalidating (e.g. articles that a new mute rule just hid). `has_more` and
 * `next_cursor` (and the total counters, which a later revalidation fixes) are
 * left untouched so the list keeps paging from where it was and aggregate and
 * page entries stay identical in shape.
 */
export function removeCachedArticles(
  cache: Cache,
  mutate: ScopedMutator,
  match: (a: ArticleListItem) => boolean,
  attemptsLeft = BUSY_RETRY_ATTEMPTS,
  urlFilter?: (listUrl: string) => boolean,
): void {
  rewriteCachedLists(
    cache,
    mutate,
    match,
    pages => pages.map(p => ({ ...p, articles: p.articles.filter(a => !match(a)) })),
    left => removeCachedArticles(cache, mutate, match, left, urlFilter),
    attemptsLeft,
    urlFilter,
  )
}

/** Restricts a rewrite to the cached pages of one label's article list. */
export function isLabelListUrl(labelId: number): (listUrl: string) => boolean {
  const prefix = `/api/labels/${labelId}/articles?`
  return url => url.startsWith(prefix)
}
