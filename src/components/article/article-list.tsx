import { useState, useRef, useEffect, useCallback, useImperativeHandle, forwardRef, useMemo } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import useSWR from 'swr'
import useSWRInfinite from 'swr/infinite'
import { useSWRConfig } from 'swr'
import { fetcher } from '../../lib/fetcher'
import { markSeenOnServer } from '../../lib/markSeenWithQueue'
import { applyOptimisticRead, settleReads } from '../../lib/unreadCounts'
import { clearListCache, patchCachedArticles, LISTS_STALE_EVENT } from '../../lib/articleLists'
import { useI18n } from '../../lib/i18n'
import { trackRead } from '../../lib/readTracker'
import { useIsTouchDevice } from '../../hooks/use-is-touch-device'
import { useClipFeedId } from '../../hooks/use-clip-feed-id'
import { useAppLayout } from '../../app'
import { ArticleCard, type ArticleDisplayConfig } from './article-card'
import { FeedMetricsBar } from '../feed/feed-metrics-bar'
import { SwipeableArticleCard } from './swipeable-article-card'
import { articleUrlToPath } from '../../lib/url'
import { ArticleOverlay } from './article-overlay'
import { PullToRefresh } from '../layout/pull-to-refresh'
import { useFetchProgressContext } from '../../contexts/fetch-progress-context'
import { toast } from 'sonner'
import { Mascot } from '../ui/mascot'
import { FeedErrorBanner } from '../feed/feed-error-banner'
import { Skeleton } from '../ui/skeleton'
import { useKeyboardNavigationContext } from '../../contexts/keyboard-navigation-context'
import { useKeyboardNavigation } from '../../hooks/use-keyboard-navigation'
import { getSavedScrollPosition } from '../../hooks/use-scroll-restoration'
import { apiPatch } from '../../lib/fetcher'
import type { ArticleListItem, FeedWithCounts } from '../../../shared/types'
import type { LayoutName } from '../../data/layouts'

interface ArticlesResponse {
  articles: ArticleListItem[]
  total: number
  has_more: boolean
  next_cursor?: string
  total_without_floor?: number
  total_all?: number
}

const PAGE_SIZE = 20

/** How often (ms) to flush the batch of read article IDs to the server */
const BATCH_FLUSH_INTERVAL = 500

/** A finished feed fetch refreshes the list only while the user is this close to the top (px). */
const STALE_REFRESH_MAX_SCROLL = 100

/** Bottom rootMargin of the read observer: everything below the header line intersects. */
const EXPAND_BELOW_PX = 100000

export interface ArticleListHandle {
  revalidate: () => void
}

export const ArticleList = forwardRef<ArticleListHandle, object>(function ArticleList(_props, ref) {
  const location = useLocation()
  const navigate = useNavigate()
  const { feedId: feedIdParam, categoryId: categoryIdParam, labelId: labelIdParam } = useParams<{ feedId?: string; categoryId?: string; labelId?: string }>()
  const { settings } = useAppLayout()
  const clipFeedId = useClipFeedId()

  const isInbox = location.pathname === '/inbox'
  const isBookmarks = location.pathname === '/bookmarks'
  const isLikes = location.pathname === '/likes'
  const isHistory = location.pathname === '/history'
  const isClips = location.pathname === '/clips'
  const isCollectionView = isBookmarks || isLikes || isHistory || isClips

  const { data: feedsData } = useSWR<{ feeds: FeedWithCounts[] }>('/api/feeds', fetcher)
  const feedId = feedIdParam ? Number(feedIdParam) : (isClips && clipFeedId ? clipFeedId : undefined)
  const currentFeed = feedId && feedsData ? feedsData.feeds.find(f => f.id === feedId) : undefined
  const categoryId = categoryIdParam ? Number(categoryIdParam) : undefined
  const labelId = labelIdParam ? Number(labelIdParam) : undefined
  const isLabel = !!labelId
  // Identity of the currently displayed list. The component stays mounted
  // across feed/category/label switches (the route's motion.div is keyed by
  // page type, not pathname), so per-view state is keyed off this value rather
  // than relying on unmount.
  const viewKey = `${feedId ?? ''}|${categoryId ?? ''}|${labelId ?? ''}|${location.pathname}`
  // Per-view toggles are stored together with the view they were set in, so
  // they reset as part of the same render the view changes in.
  const [showReadFor, setShowReadFor] = useState<string | null>(null)
  const showReadArticles = showReadFor === viewKey
  const [noFloorFor, setNoFloorFor] = useState<string | null>(null)
  const noFloor = noFloorFor === viewKey
  const categoryUnreadOnly = !!categoryId && settings.categoryUnreadOnly === 'on'
  const unreadOnly = isInbox || (categoryUnreadOnly && !showReadArticles)
  const bookmarkedOnly = isBookmarks
  const likedOnly = isLikes
  const readOnly = isHistory
  const { autoMarkRead, dateMode, indicatorStyle, layout, articleOpenMode, keyboardNavigation, keybindings, labelUnreadOnly } = settings
  const [overlayUrl, setOverlayUrl] = useState<string | null>(null)
  const displayConfig: ArticleDisplayConfig = useMemo(() => ({
    dateMode,
    indicatorStyle,
    showUnreadIndicator: settings.showUnreadIndicator === 'on',
    showThumbnails: settings.showThumbnails === 'on',
  }), [dateMode, indicatorStyle, settings.showUnreadIndicator, settings.showThumbnails])
  const isGridLayout = layout === 'card' || layout === 'magazine'
  const { t } = useI18n()
  const { progress, startFeedFetch } = useFetchProgressContext()
  const { mutate: globalMutate, cache } = useSWRConfig()
  const getKey = (pageIndex: number, previousPageData: ArticlesResponse | null) => {
    if (previousPageData && !previousPageData.has_more) return null
    // Keyset cursor when the server provided one (stable under concurrent
    // reads/inserts); offset paging otherwise (page 1, demo mode, old servers).
    const setPaging = (params: URLSearchParams) => {
      params.set('limit', String(PAGE_SIZE))
      if (previousPageData?.next_cursor) params.set('cursor', previousPageData.next_cursor)
      else params.set('offset', String(pageIndex * PAGE_SIZE))
    }
    if (isLabel && labelId) {
      const params = new URLSearchParams()
      if (labelUnreadOnly === 'on') params.set('unread', '1')
      setPaging(params)
      return `/api/labels/${labelId}/articles?${params.toString()}`
    }
    const params = new URLSearchParams()
    if (feedId) params.set('feed_id', String(feedId))
    if (categoryId) params.set('category_id', String(categoryId))
    if (unreadOnly) params.set('unread', '1')
    if (bookmarkedOnly) params.set('bookmarked', '1')
    if (likedOnly) params.set('liked', '1')
    if (readOnly) params.set('read', '1')
    if (noFloor) params.set('no_floor', '1')
    setPaging(params)
    return `/api/articles?${params.toString()}`
  }

  // List entry: FRESH vs RESUMING.
  //
  // Resuming (back from an article, a saved scroll position, cached data) keeps
  // the cached list exactly as it was, with no refetch. Entering fresh (sidebar
  // switch, first visit) drops the cached pages of that list *before* the hook
  // reads the cache, so only new data is shown and page 1 is fetched. Doing it
  // here instead of via revalidateOnMount matters: revalidateOnMount on an
  // infinite hook refetches ALL cached pages, and SWR keeps the cached size
  // across remounts, so stale pages would be reloaded one by one.
  // The cache surgery is idempotent, so a repeated render is harmless.
  const firstKey = getKey(0, null) as string
  const entryRef = useRef<{ viewKey: string; firstKey: string } | null>(null)
  if (entryRef.current?.firstKey !== firstKey) {
    const viewChanged = entryRef.current?.viewKey !== viewKey
    const resuming = viewChanged && getSavedScrollPosition(location.pathname) > 0
    entryRef.current = { viewKey, firstKey }
    if (!resuming) clearListCache(cache, firstKey, true)
  }
  const firstKeyRef = useRef(firstKey)
  firstKeyRef.current = firstKey

  const { data, error, setSize, isLoading, isValidating, mutate } = useSWRInfinite<ArticlesResponse>(
    getKey,
    fetcher,
    {
      // Loading further pages must never touch pages that are already loaded
      // (they would shift under the user). The global SWRConfig already
      // disables revalidateIfStale/onMount/onFocus; an infinite list therefore
      // only fetches when it has no data (fresh entry above) or when asked to
      // via refreshList(). New articles appear on the next entry, pull-to-refresh
      // or reload.
      revalidateFirstPage: false,
      // Re-entering a list within the (global 5 s) deduping window must fetch
      // again instead of reusing the previous visit's finished request.
      dedupingInterval: 0,
    },
  )

  /** Reload the list from page 1 (pull-to-refresh, finished feed fetch, retry). */
  const refreshList = useCallback(async () => {
    clearListCache(cache, firstKeyRef.current, false)
    await setSize(1)
  }, [cache, setSize])

  useImperativeHandle(ref, () => ({
    revalidate: () => { void refreshList() },
  }), [refreshList])

  // A finished background fetch may have produced new articles: refresh only
  // when the user is at the top, so a scrolled list never shifts.
  useEffect(() => {
    const onStale = () => {
      if (window.scrollY <= STALE_REFRESH_MAX_SCROLL) void refreshList()
    }
    window.addEventListener(LISTS_STALE_EVENT, onStale)
    return () => window.removeEventListener(LISTS_STALE_EVENT, onStale)
  }, [refreshList])

  // Self-heal: no data, no error and nothing in flight would leave the list
  // blank forever (e.g. a fetch SWR discarded because the key was mutated
  // meanwhile). Retry once per list.
  const healedKeyRef = useRef<string | null>(null)
  // Each entry gets its own retry, including coming back to the same list
  useEffect(() => { healedKeyRef.current = null }, [firstKey])
  useEffect(() => {
    if (data === undefined && !error && !isValidating && !isLoading && healedKeyRef.current !== firstKey) {
      healedKeyRef.current = firstKey
      void mutate()
    }
  }, [data, error, isValidating, isLoading, firstKey, mutate])

  // Flatten pages and dedupe by id (belt and braces against overlapping pages).
  const articles = useMemo(() => {
    if (!data) return []
    const seen = new Set<number>()
    const out: ArticleListItem[] = []
    for (const page of data) {
      for (const a of page.articles) {
        if (seen.has(a.id)) continue
        seen.add(a.id)
        out.push(a)
      }
    }
    return out
  }, [data])
  const hasMore = data ? data[data.length - 1]?.has_more ?? false : false
  const isEmpty = data?.[0]?.articles.length === 0
  const totalAll = data?.[0]?.total_all
  const allReadEmpty = isEmpty && categoryUnreadOnly && !showReadArticles && totalAll != null && totalAll > 0
  const hiddenByFloor = data?.[0]?.total_without_floor != null
    ? data[0].total_without_floor - (data[0].total ?? 0)
    : 0

  // ---------------------------------------------------------------------------
  // Keyboard navigation
  // ---------------------------------------------------------------------------
  const { focusedItemId, setFocusedItemId, setArticleIds, setArticleUrls, setLastListUrl } = useKeyboardNavigationContext()
  const isKeyboardNavEnabled = keyboardNavigation === 'on' && !isGridLayout

  const articleIds = useMemo(() => articles.map(a => String(a.id)), [articles])
  const articleUrls = useMemo(() => {
    const map: Record<string, string> = {}
    for (const a of articles) map[String(a.id)] = a.url
    return map
  }, [articles])

  useEffect(() => {
    setArticleIds(articleIds)
    setArticleUrls(articleUrls)
  }, [articleIds, articleUrls, setArticleIds, setArticleUrls])

  useEffect(() => {
    setLastListUrl(location.pathname)
  }, [location.pathname, setLastListUrl])

  const articleMap = useMemo(() => {
    const map = new Map<string, ArticleListItem>()
    for (const a of articles) map.set(String(a.id), a)
    return map
  }, [articles])

  const isOverlayMode = articleOpenMode === 'overlay'
  // Short debounce after overlay close to prevent Escape from immediately clearing focus
  const escapeDebounceRef = useRef(false)

  useKeyboardNavigation({
    items: articleIds,
    focusedItemId,
    onFocusChange: (id) => {
      setFocusedItemId(id)
      const el = document.querySelector(`[data-article-id="${id}"]`)
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      // Overlay mode: open article immediately on j/k
      if (isOverlayMode) {
        const article = articleMap.get(id)
        if (article) setOverlayUrl(article.url)
      }
    },
    onEnter: isOverlayMode ? undefined : (id) => {
      // Page mode: Enter to navigate
      const article = articleMap.get(id)
      if (article) {
        void navigate(articleUrlToPath(article.url))
      }
    },
    onEscape: () => {
      if (escapeDebounceRef.current) return
      setFocusedItemId(null)
    },
    onBookmarkToggle: (id) => {
      const article = articleMap.get(id)
      if (!article) return
      const next = !article.bookmarked_at
      // Optimistic update on every cached list holding the article (aggregate and page entries)
      const setBookmarked = (value: string | null) => patchCachedArticles(
        cache, globalMutate, a => a.id === article.id, a => ({ ...a, bookmarked_at: value }),
      )
      setBookmarked(next ? new Date().toISOString() : null)
      // Also update the by-url cache so an open overlay (article-detail) reflects
      // the change immediately. ArticleDetail keys its SWR off the article URL,
      // which is a separate cache from the list and would otherwise stay stale.
      const byUrlKey = `/api/articles/by-url?url=${encodeURIComponent(article.url)}`
      void globalMutate(
        byUrlKey,
        (curr: { bookmarked_at: string | null } | undefined) =>
          curr ? { ...curr, bookmarked_at: next ? new Date().toISOString() : null } : curr,
        { revalidate: false },
      )
      apiPatch(`/api/articles/${article.id}/bookmark`, { bookmarked: next })
        .then(() => {
          void globalMutate((key: string) => typeof key === 'string' && key.startsWith('/api/feeds'))
        })
        .catch(() => {
          // Roll back on failure
          setBookmarked(article.bookmarked_at)
          void globalMutate(byUrlKey)
        })
    },
    onOpenExternal: (id) => {
      const article = articleMap.get(id)
      if (article?.url) window.open(article.url, '_blank')
    },
    onNearEnd: () => loadMoreRef.current(),
    enabled: isKeyboardNavEnabled,
    keyBindings: keybindings,
  })

  // ---------------------------------------------------------------------------
  // Infinite scroll
  // ---------------------------------------------------------------------------
  const sentinelRef = useRef<HTMLDivElement>(null)

  // Keep loadMore in a stable ref so the IntersectionObserver callback
  // always sees the latest values without needing to recreate the observer.
  const loadMoreRef = useRef(() => {})
  loadMoreRef.current = () => {
    if (hasMore && !isValidating) {
      void setSize(prev => prev + 1)
    }
  }

  // Stable observer — created once via ref callback when sentinel mounts.
  const sentinelObserverRef = useRef<IntersectionObserver | null>(null)
  const sentinelCallbackRef = useCallback((node: HTMLDivElement | null) => {
    // Cleanup previous
    sentinelObserverRef.current?.disconnect()
    sentinelObserverRef.current = null
    sentinelRef.current = node

    if (!node) return
    const observer = new IntersectionObserver(
      entries => { if (entries[0].isIntersecting) loadMoreRef.current() },
      { rootMargin: '200px' },
    )
    observer.observe(node)
    sentinelObserverRef.current = observer
  }, [])

  // Re-trigger loading when a fetch completes while sentinel is still visible.
  // IntersectionObserver only fires on threshold crossings, so if the sentinel
  // stays within the viewport after new articles render, no event fires and
  // pagination stalls. This effect covers that gap.
  useEffect(() => {
    if (!isValidating && hasMore && sentinelRef.current) {
      const rect = sentinelRef.current.getBoundingClientRect()
      if (rect.top < window.innerHeight + 200) {
        void setSize(prev => prev + 1)
      }
    }
  }, [isValidating, hasMore, setSize])

  // ---------------------------------------------------------------------------
  // Auto-mark-as-read on scroll
  //
  // - IntersectionObserver fires when an article overlaps the header (48px)
  // - UI updates instantly via React state (autoReadIds)
  // - API calls are batched and flushed every ~1.5 s
  // ---------------------------------------------------------------------------
  const [autoReadIds, setAutoReadIds] = useState<Set<number>>(() => new Set())
  const observerRef = useRef<IntersectionObserver | null>(null)
  // Nodes observed at/below the header line at some point in this view.
  const eligibleRef = useRef(new WeakSet<Element>())
  const batchQueue = useRef(new Set<number>())
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Keep the article lookup and the label whose unread count to adjust in refs
  // so markRead (called from observer callbacks) always sees current values.
  const articleByIdRef = useRef(new Map<number, ArticleListItem>())
  articleByIdRef.current = useMemo(() => new Map(articles.map(a => [a.id, a])), [articles])
  const countLabelIdRef = useRef<number | undefined>(undefined)
  countLabelIdRef.current = isLabel && labelUnreadOnly === 'on' ? labelId : undefined

  // The flush is not tied to the view it runs in. It runs on view change, when
  // the hook is already bound to the *new* list, so patching through the bound
  // mutate would hit the wrong key and make SWR discard that list's in-flight
  // first fetch (blank list forever). Instead the seen_at patch is applied by
  // article id to whichever cached lists hold data and contain those ids.
  const flushBatch = useCallback(() => {
    if (batchQueue.current.size === 0) return
    const ids = [...batchQueue.current]
    batchQueue.current.clear()
    const idSet = new Set(ids)
    const now = new Date().toISOString()
    markSeenOnServer(ids)
      .then(() => {
        patchCachedArticles(
          cache,
          globalMutate,
          a => idSet.has(a.id) && a.seen_at == null,
          a => ({ ...a, seen_at: now }),
        )
      })
      .catch(() => {})
      .finally(() => settleReads(globalMutate, ids))
  }, [globalMutate, cache])

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current) return
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null
      flushBatch()
    }, BATCH_FLUSH_INTERVAL)
  }, [flushBatch])

  // Mark an article as read: instant UI update + queue for server batch
  const markRead = useCallback((articleId: number) => {
    setAutoReadIds(prev => {
      if (prev.has(articleId)) return prev
      const next = new Set(prev)
      next.add(articleId)
      return next
    })
    trackRead(articleId)
    const article = articleByIdRef.current.get(articleId)
    if (article && article.seen_at == null) {
      applyOptimisticRead(globalMutate, article, countLabelIdRef.current)
    }
    batchQueue.current.add(articleId)
    scheduleFlush()
  }, [scheduleFlush, globalMutate])

  // Stable ref so the observer callback always sees the latest markRead
  const markReadRef = useRef(markRead)
  markReadRef.current = markRead

  const isAutoMarkEnabled = autoMarkRead === 'on'
  const isTouchDevice = useIsTouchDevice()
  const listRef = useRef<HTMLElement>(null)

  // Create the IntersectionObserver once when auto-mark is enabled.
  // The observer instance is kept stable — new article nodes from infinite
  // scroll are added incrementally via a separate effect, avoiding the
  // disconnect/recreate race that caused missed or phantom read events.
  useEffect(() => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!isAutoMarkEnabled) return

    // Measure actual header height in pixels — iOS Safari rejects rootMargin
    // values containing calc() or env() that getComputedStyle may return.
    const headerEl = document.querySelector('[data-header]') as HTMLElement | null
    const headerH = headerEl ? `${headerEl.offsetHeight}px` : '48px'

    // The huge positive bottom margin makes everything below the header line
    // count as intersecting, so a node becomes "eligible" as soon as it is seen
    // at/below the line and is marked only on a later transition to above it.
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const el = entry.target as HTMLElement
          // Nodes removed from the DOM report isIntersecting=false with an
          // all-zero rect, which would look like "scrolled above the header".
          if (!el.isConnected) continue
          const rect = entry.boundingClientRect
          if (rect.width === 0 && rect.height === 0) continue

          if (entry.isIntersecting) {
            eligibleRef.current.add(el)
            continue
          }
          // A node that mounted already above the line (prepended articles,
          // scroll restoration, refetched page) was never seen below it.
          if (!eligibleRef.current.has(el)) continue

          const articleId = Number(el.dataset.articleId)
          if (!articleId) continue
          if (el.dataset.articleUnread !== '1') continue

          const rootTop = entry.rootBounds?.top ?? 0
          if (rect.top < rootTop) markReadRef.current(articleId)
        }
      },
      {
        rootMargin: `-${headerH} 0px ${EXPAND_BELOW_PX}px 0px`,
        threshold: [0, 1],
      },
    )

    observerRef.current = observer

    // Observe all article nodes already in the DOM
    if (listRef.current) {
      const nodes = listRef.current.querySelectorAll<HTMLElement>('[data-article-id]')
      nodes.forEach(node => observer.observe(node))
    }

    return () => observer.disconnect()
  }, [isAutoMarkEnabled]) // eslint-disable-line react-hooks/exhaustive-deps

  // Incrementally observe new article nodes added by infinite scroll.
  // Uses a MutationObserver to detect inserted DOM nodes so the
  // IntersectionObserver instance stays stable (no disconnect/recreate).
  useEffect(() => {
    const list = listRef.current
    const io = observerRef.current
    if (!list || !io || !isAutoMarkEnabled) return

    const mo = new MutationObserver(mutations => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (!(node instanceof HTMLElement)) continue
          // The node itself might be an article wrapper
          if (node.dataset.articleId) {
            io.observe(node)
          }
          // Or it might contain article wrappers (e.g. fragment insert)
          const children = node.querySelectorAll<HTMLElement>('[data-article-id]')
          children.forEach(child => io.observe(child))
        }
      }
    })

    mo.observe(list, { childList: true, subtree: true })
    return () => mo.disconnect()
  }, [isAutoMarkEnabled])

  // Safety net for the final article(s).
  //
  // The scroll spacer below sizes the page so that at maximum scroll the last
  // article sits *exactly* on the header line. That leaves zero slack: any
  // fractional scroll offset, viewport rounding, or mismatch between the
  // measured header height and --header-height keeps the last article a hair
  // below the line, so the IntersectionObserver never sees it cross and it
  // stays unread forever. Once the list is fully loaded, reaching the bottom of
  // the page means every article has been scrolled past — mark whatever is
  // still unread as read.
  // The safety net may only fire in response to a real user scroll gesture.
  // Without that guard it also runs when the effect merely re-ran (it does so
  // after every settled fetch) or when scroll restoration teleported the window
  // to a position saved for an older version of this list — which would mark
  // every freshly arrived article as read the instant the user returns to a
  // category. wheel/touchmove/keydown are used instead of `scroll` because a
  // programmatic window.scrollTo also emits `scroll`, but never these.
  //
  // The gesture is tracked as a timestamp, not a sticky flag: a flag set once
  // early in the visit stays true forever and lets every later non-gesture
  // path through — the exact hole that mass-marked a category read when the
  // document shrank hours later and the browser clamped scrollY to the bottom.
  const lastUserScrollAtRef = useRef(0)
  const lastScrollHeightRef = useRef(0)
  useEffect(() => {
    lastUserScrollAtRef.current = 0
    lastScrollHeightRef.current = 0
  }, [viewKey])

  useEffect(() => {
    const onUserScroll = () => { lastUserScrollAtRef.current = Date.now() }
    window.addEventListener('wheel', onUserScroll, { passive: true })
    window.addEventListener('touchmove', onUserScroll, { passive: true })
    window.addEventListener('keydown', onUserScroll)
    return () => {
      window.removeEventListener('wheel', onUserScroll)
      window.removeEventListener('touchmove', onUserScroll)
      window.removeEventListener('keydown', onUserScroll)
    }
  }, [])

  useEffect(() => {
    if (!isAutoMarkEnabled || isCollectionView || hasMore || isValidating) return
    const list = listRef.current
    if (!list) return

    const BOTTOM_THRESHOLD = 4
    /** How long after a gesture a bottom position still counts as user-driven. */
    const GESTURE_WINDOW = 2000

    const checkBottom = () => {
      const docHeight = document.documentElement.scrollHeight
      const prevHeight = lastScrollHeightRef.current
      lastScrollHeightRef.current = docHeight
      // The list just changed length under the user (a page arrived, a
      // revalidation dropped read articles, the stale-read filter applied).
      // The browser clamps scrollY to the new maximum, so "at bottom" here
      // means the page moved, not the user. Re-baseline and wait for the next
      // real gesture.
      if (docHeight !== prevHeight) return
      if (Date.now() - lastUserScrollAtRef.current > GESTURE_WINDOW) return
      // Nothing to scroll past — don't mark articles the user never moved by.
      if (docHeight - window.innerHeight <= BOTTOM_THRESHOLD) return
      if (docHeight - (window.scrollY + window.innerHeight) > BOTTOM_THRESHOLD) return

      const nodes = list.querySelectorAll<HTMLElement>('[data-article-unread="1"]')
      nodes.forEach(node => {
        // Only nodes that were actually seen in this view
        if (!eligibleRef.current.has(node)) return
        const articleId = Number(node.dataset.articleId)
        if (articleId) markReadRef.current(articleId)
      })
    }

    window.addEventListener('scroll', checkBottom, { passive: true })
    window.addEventListener('resize', checkBottom)
    checkBottom()
    return () => {
      window.removeEventListener('scroll', checkBottom)
      window.removeEventListener('resize', checkBottom)
    }
  }, [isAutoMarkEnabled, isCollectionView, hasMore, isValidating])

  // Flush remaining batch on unmount or feed/category change
  useEffect(() => {
    return () => {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      flushBatch()
    }
  }, [viewKey, flushBatch])

  // Flush immediately when the tab is backgrounded or the page is being hidden/unloaded.
  // On long lists scheduleFlush keeps deferring while hasMore stays true, so otherwise the
  // queued reads would only reach the server on a clean unmount — lost on hard close/crash
  // and invisible to other devices in the meantime. visibilitychange->hidden is the reliable
  // signal (especially on mobile); pagehide is a best-effort fallback.
  useEffect(() => {
    const flushNow = () => {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      flushBatch()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushNow()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', flushNow)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', flushNow)
    }
  }, [flushBatch])

  // Reset per-view state (including inbox -> bookmarks style switches that
  // keep feed/category/label unchanged) when the view changes.
  useEffect(() => {
    setAutoReadIds(new Set())
    setFocusedItemId(null)
    eligibleRef.current = new WeakSet()
    // React may keep DOM nodes of articles present in both lists; re-observe
    // them so they get a fresh initial entry in the new view.
    const io = observerRef.current
    const list = listRef.current
    if (io && list) {
      list.querySelectorAll<HTMLElement>('[data-article-id]').forEach(node => {
        io.unobserve(node)
        io.observe(node)
      })
    }
  }, [viewKey, setFocusedItemId])

  return (
    <main ref={listRef} role={!isGridLayout ? 'listbox' : undefined}>
      {isTouchDevice && <PullToRefresh onRefresh={async () => {
        if (feedId) {
          const result = await startFeedFetch(feedId)
          const name = currentFeed?.name ?? ''
          if (result.error) toast.error(t('toast.fetchError', { name }))
          else if (result.totalNew > 0) toast.success(t('toast.fetchedArticles', { count: String(result.totalNew), name }))
          else toast(t('toast.noNewArticles', { name }))
          await refreshList()
        } else {
          await refreshList()
        }
      }} />}

      {currentFeed && currentFeed.type !== 'clip' && settings.showFeedActivity === 'on' && (
        <FeedMetricsBar feed={currentFeed} />
      )}

      {isLoading && (
        <ArticleListSkeleton layout={layout} showThumbnails={displayConfig.showThumbnails} />
      )}

      {error && (
        <div className="text-center py-12">
          <p className="text-muted mb-2">{t('articles.loadError')}</p>
          <button onClick={() => { void refreshList() }} className="text-accent text-sm">
            {t('articles.retry')}
          </button>
        </div>
      )}

      {allReadEmpty && !isLoading && (
        <div className="text-center py-12">
          <p className="text-muted mb-3">{t('articles.allRead')}</p>
          <button
            onClick={() => setShowReadFor(viewKey)}
            className="text-accent text-sm hover:underline"
          >
            {t('articles.showReadArticles')}
          </button>
        </div>
      )}

      {isEmpty && !allReadEmpty && !isLoading && currentFeed && feedId && progress.has(feedId) && (
        <FeedErrorBanner
          lastError={currentFeed.last_error ?? ''}
          feedId={currentFeed.id}
          overridePhase="processing"
        />
      )}

      {isEmpty && !allReadEmpty && !isLoading && !(feedId && progress.has(feedId)) && (
        currentFeed?.last_error ? (
          <FeedErrorBanner
            lastError={currentFeed.last_error}
            feedId={currentFeed.id}
            onMutate={async () => {
              await globalMutate((key: unknown) => typeof key === 'string' && key.startsWith('/api/feeds'))
            }}
            onFetch={currentFeed.type !== 'clip' ? async () => {
              const result = await startFeedFetch(currentFeed.id)
              const name = currentFeed.name
              if (result.error) toast.error(t('toast.fetchError', { name }))
              else if (result.totalNew > 0) { toast.success(t('toast.fetchedArticles', { count: String(result.totalNew), name })); void refreshList() }
              else toast(t('toast.noNewArticles', { name }))
            } : undefined}
          />
        ) : (
          <p className="text-muted text-center py-12">{t('articles.empty')}</p>
        )
      )}

      <div className={isGridLayout ? 'grid grid-cols-1 md:grid-cols-2 gap-4 px-4 md:px-6' : ''}>
        {articles.map((article, index) => {
          const isAutoRead = autoReadIds.has(article.id)
          const effectiveArticle = isAutoRead
            ? { ...article, seen_at: article.seen_at ?? new Date().toISOString() }
            : article
          const handleOverlayOpen = articleOpenMode === 'overlay' ? (e: React.MouseEvent<HTMLAnchorElement>) => {
            if (e.metaKey || e.ctrlKey || e.button === 1) return
            e.preventDefault()
            setOverlayUrl(article.url)
          } : undefined
          const cardProps = {
            article: effectiveArticle,
            layout,
            isFeatured: layout === 'magazine' && index === 0,
            onClick: handleOverlayOpen,
            ...displayConfig,
          }
          const isKbFocused = focusedItemId === String(article.id)
          return (
            <div
              key={article.id}
              data-article-id={article.id}
              data-article-unread={article.seen_at == null && !isAutoRead ? '1' : '0'}
              aria-selected={isKbFocused || undefined}
              className={layout === 'magazine' && index === 0 ? 'col-span-full' : ''}
              style={isKbFocused ? {
                borderLeft: '2px solid var(--color-accent)',
                backgroundColor: 'color-mix(in srgb, var(--color-accent) 10%, transparent)',
              } : undefined}
              onClick={() => {
                if (!isGridLayout) {
                  setFocusedItemId(String(article.id))
                }
              }}
            >
              {isTouchDevice ? (
                <SwipeableArticleCard {...cardProps} />
              ) : (
                <ArticleCard {...cardProps} />
              )}
            </div>
          )
        })}
      </div>

      {hasMore && (
        <div ref={sentinelCallbackRef} className="py-4">
          {isValidating && <ArticleListSkeleton layout={layout} count={2} showThumbnails={displayConfig.showThumbnails} />}
        </div>
      )}

      {!hasMore && hiddenByFloor > 0 && (
        <div className="text-center py-6">
          <button
            onClick={() => setNoFloorFor(viewKey)}
            className="text-accent text-sm hover:underline"
          >
            {t('articles.showOlder', { count: String(hiddenByFloor) })}
          </button>
        </div>
      )}

      {/* Scroll spacer: ensures the last article can scroll past the header for auto-mark-read */}
      {!hasMore && articles.length > 0 && isAutoMarkEnabled && !isCollectionView && (
        <div
          className="flex flex-col items-center justify-end select-none"
          style={{ minHeight: 'calc(100vh - var(--header-height))' }}
        >
          {settings.mascot !== 'off' && (
            <>
              <div>
                <Mascot choice={settings.mascot} />
              </div>
              <p className="text-muted/40 text-xs mt-4 pb-4">{t('articles.allCaughtUp')}</p>
            </>
          )}
        </div>
      )}

      <ArticleOverlay articleUrl={overlayUrl} onClose={() => {
        setOverlayUrl(null)
        escapeDebounceRef.current = true
        setTimeout(() => { escapeDebounceRef.current = false }, 100)
      }} />
    </main>
  )
})

function ArticleListSkeleton({ layout = 'list', count = 3, showThumbnails = true }: { layout?: LayoutName; count?: number; showThumbnails?: boolean }) {
  if (layout === 'compact') {
    return (
      <>
        {Array.from({ length: count * 2 }).map((_, i) => (
          <div key={i} className="border-b border-border py-1.5 px-4 md:px-6">
            <div className="flex items-center gap-2">
              <div className="w-2.5 shrink-0" />
              <Skeleton className="h-3.5 flex-1" />
              <Skeleton className="h-3 w-12 shrink-0" />
            </div>
          </div>
        ))}
      </>
    )
  }

  if (layout === 'card') {
    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 px-4 md:px-6">
        {Array.from({ length: count * 2 }).map((_, i) => (
          <div key={i} className="border border-border rounded-lg overflow-hidden">
            {showThumbnails && <Skeleton className="w-full aspect-video" />}
            <div className="p-3 space-y-1.5">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
              <div className="flex items-center gap-1 mt-1">
                <Skeleton className="w-3 h-3 shrink-0" />
                <Skeleton className="h-3 w-24" />
              </div>
            </div>
          </div>
        ))}
      </div>
    )
  }

  if (layout === 'magazine') {
    return (
      <>
        {/* Hero skeleton */}
        <div className="border border-border rounded-lg overflow-hidden mb-4 mx-4 md:mx-6">
          {showThumbnails && <Skeleton className="w-full aspect-video" />}
          <div className="p-4 space-y-2">
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-3.5 w-full" />
            <Skeleton className="h-3.5 w-2/3" />
            <div className="flex items-center gap-1 mt-1">
              <Skeleton className="w-3.5 h-3.5 shrink-0" />
              <Skeleton className="h-3 w-28" />
            </div>
          </div>
        </div>
        {/* Small card skeletons */}
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} className="flex gap-3 border-b border-border py-2 px-4 md:px-6">
            {showThumbnails && <Skeleton className="w-12 h-12 shrink-0" />}
            <div className="flex-1 min-w-0 space-y-1.5">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
              <div className="flex items-center gap-1 mt-0.5">
                <Skeleton className="w-3 h-3 shrink-0" />
                <Skeleton className="h-3 w-20" />
              </div>
            </div>
          </div>
        ))}
      </>
    )
  }

  // Default: list layout
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="border-b border-border py-3 px-4 md:px-6">
          <div className="flex items-center gap-2">
            <div className="w-3 shrink-0" />
            <div className="flex-1 min-w-0 space-y-1.5">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
              <div className="flex items-center gap-1 mt-0.5">
                <Skeleton className="w-3.5 h-3.5 shrink-0" />
                <Skeleton className="h-3 w-28" />
              </div>
            </div>
            {showThumbnails && <Skeleton className="w-16 h-16 shrink-0" />}
          </div>
        </div>
      ))}
    </>
  )
}
