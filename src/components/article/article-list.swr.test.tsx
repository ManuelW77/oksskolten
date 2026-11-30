import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route, Outlet, useNavigate } from 'react-router-dom'
import { SWRConfig } from 'swr'
import { LocaleContext } from '../../lib/i18n'
import { KeyboardNavigationProvider } from '../../contexts/keyboard-navigation-context'
import { resetUnreadCountState } from '../../lib/unreadCounts'
import type { ArticleListItem } from '../../../shared/types'

// Uses the REAL SWR (no swr mocks) to cover list switching races end to end.

// --- controllable network ---

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void }
function defer<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
const requests = new Map<string, Deferred<unknown>>()
function request(url: string) {
  if (!requests.has(url)) requests.set(url, defer())
  return requests.get(url)!
}

vi.mock('../../lib/fetcher', () => ({
  fetcher: vi.fn((url: string) => request(url).promise),
  apiPatch: vi.fn(() => Promise.resolve()),
}))

const seenDeferred: Deferred<void>[] = []
vi.mock('../../lib/markSeenWithQueue', () => ({
  markSeenOnServer: vi.fn(() => {
    const d = defer<void>()
    seenDeferred.push(d)
    return d.promise
  }),
}))

vi.mock('../../lib/readTracker', () => ({ trackRead: vi.fn(), isReadInSession: vi.fn(() => false) }))
vi.mock('../../hooks/use-is-touch-device', () => ({ useIsTouchDevice: vi.fn(() => false) }))
vi.mock('../../hooks/use-clip-feed-id', () => ({ useClipFeedId: vi.fn(() => null) }))
vi.mock('../layout/pull-to-refresh', () => ({ PullToRefresh: () => null }))
vi.mock('../feed/feed-metrics-bar', () => ({ FeedMetricsBar: () => null }))
vi.mock('../feed/feed-error-banner', () => ({ FeedErrorBanner: () => null }))
vi.mock('../ui/mascot', () => ({ Mascot: () => null }))
vi.mock('./article-overlay', () => ({ ArticleOverlay: () => null }))
vi.mock('./swipeable-article-card', () => ({ SwipeableArticleCard: () => null }))
vi.mock('./article-card', () => ({
  ArticleCard: ({ article }: { article: ArticleListItem }) => <div>{article.title}</div>,
}))
vi.mock('../../contexts/fetch-progress-context', () => ({
  useFetchProgressContext: () => ({
    progress: new Map(),
    startFeedFetch: vi.fn(() => Promise.resolve({ totalNew: 0 })),
    subscribeFeedFetch: vi.fn(),
  }),
}))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

import { ArticleList } from './article-list'
import { fetcher } from '../../lib/fetcher'

const ioInstances: Array<{ callback: (e: unknown[]) => void; options: { rootMargin?: string } }> = []
class MockIO {
  callback: (e: unknown[]) => void
  options: { rootMargin?: string }
  constructor(cb: (e: unknown[]) => void, options: { rootMargin?: string } = {}) {
    this.callback = cb
    this.options = options
    ioInstances.push(this)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function article(id: number, title: string): ArticleListItem {
  return {
    id, feed_id: 1, feed_name: 'F', title, url: `https://example.com/${id}`, published_at: '2026-01-01T00:00:00Z',
    lang: 'en', summary: null, excerpt: null, og_image: null, seen_at: null, read_at: null, bookmarked_at: null, liked_at: null,
  }
}
const page = (...a: ArticleListItem[]) => ({ articles: a, total: a.length, has_more: false })

const settings = {
  dateMode: 'relative', autoMarkRead: 'on', showUnreadIndicator: 'on', indicatorStyle: 'dot', showThumbnails: 'on',
  showFeedActivity: 'off', layout: 'list', articleOpenMode: 'page', keyboardNavigation: 'off', keybindings: {},
  labelUnreadOnly: 'off', categoryUnreadOnly: 'off', mascot: 'off',
}

let go: (to: string) => void = () => {}
function Probe() {
  const navigate = useNavigate()
  go = (to: string) => { void navigate(to) }
  return null
}
function Layout() {
  return (
    <KeyboardNavigationProvider>
      <Outlet context={{ settings, sidebarOpen: false, setSidebarOpen: vi.fn() }} />
    </KeyboardNavigationProvider>
  )
}

function renderApp(dedupingInterval = 0) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval, revalidateIfStale: false, revalidateOnFocus: false, revalidateOnReconnect: false }}>
      <MemoryRouter initialEntries={['/feeds/1']}>
        <LocaleContext.Provider value={{ locale: 'en', setLocale: vi.fn() }}>
          <Probe />
          <Routes>
            <Route element={<Layout />}>
              <Route path="feeds/:feedId" element={<ArticleList />} />
            </Route>
          </Routes>
        </LocaleContext.Provider>
      </MemoryRouter>
    </SWRConfig>,
  )
}

function deliver(articleId: number, isIntersecting: boolean, top: number) {
  const el = document.querySelector(`[data-article-id="${articleId}"]`)!
  const io = ioInstances.filter(i => i.options.rootMargin?.includes('-')).at(-1)!
  act(() => {
    io.callback([{ target: el, isIntersecting, boundingClientRect: { top, height: 100, width: 600 }, rootBounds: { top: 48 } }])
  })
}

beforeEach(() => {
  vi.mocked(fetcher).mockClear()
  requests.clear()
  seenDeferred.length = 0
  ioInstances.length = 0
  resetUnreadCountState()
  vi.stubGlobal('IntersectionObserver', MockIO)
  request('/api/feeds').resolve({ feeds: [] })
})

describe('ArticleList with real SWR', () => {
  // Regression: the batch flush runs when the view changes and resolves after
  // the hook is bound to the NEW list. Patching through that bound mutate made
  // SWR discard the new list's in-flight first fetch, leaving it blank forever.
  it('does not discard the in-flight fetch of the new list when a late flush resolves', async () => {
    request('/api/articles?feed_id=1&limit=20&offset=0').resolve(page(article(1, 'Alpha')))
    renderApp()
    await screen.findByText('Alpha')

    // Read article 1, then switch to another list before the server answers.
    deliver(1, true, 300)
    deliver(1, false, -400)
    act(() => { go('/feeds/2') })
    await waitFor(() => expect(seenDeferred.length).toBe(1)) // flushed on view change

    // New list's request is in flight; the late flush resolves now.
    await act(async () => { seenDeferred[0].resolve() })
    await act(async () => { request('/api/articles?feed_id=2&limit=20&offset=0').resolve(page(article(2, 'Bravo'))) })

    expect(await screen.findByText('Bravo')).toBeTruthy()
  })

  it('loads further pages by cursor without refetching page 1', async () => {
    const first = '/api/articles?feed_id=1&limit=20&offset=0'
    request(first).resolve({ articles: [article(1, 'Alpha')], total: 2, has_more: true, next_cursor: 'c1' })
    renderApp()
    await screen.findByText('Alpha')

    const sentinel = ioInstances.find(i => i.options.rootMargin === '200px')!
    await act(async () => { sentinel.callback([{ isIntersecting: true }]) })
    await waitFor(() => expect(requests.has('/api/articles?feed_id=1&limit=20&cursor=c1')).toBe(true))
    await act(async () => { request('/api/articles?feed_id=1&limit=20&cursor=c1').resolve(page(article(2, 'Beta'))) })
    await screen.findByText('Beta')

    const calls = vi.mocked(fetcher).mock.calls.map(c => c[0])
    expect(calls.filter(u => u === first)).toHaveLength(1)
    expect(screen.getByText('Alpha')).toBeTruthy()
  })

  // Production deduping window (5 s): A -> B -> A, twice, with reads in A each time.
  it('shows the list on every quick return to it, even within the deduping window', async () => {
    const urlA = '/api/articles?feed_id=1&limit=20&offset=0'
    const urlB = '/api/articles?feed_id=2&limit=20&offset=0'
    request(urlA).resolve(page(article(1, 'Alpha'), article(3, 'Gamma')))
    request(urlB).resolve(page(article(2, 'Bravo')))
    renderApp(5000)
    await screen.findByText('Alpha')

    for (const id of [1, 3]) {
      deliver(id, true, 300)
      deliver(id, false, -400)
      act(() => { go('/feeds/2') })
      await act(async () => { seenDeferred.at(-1)!.resolve() })
      act(() => { go('/feeds/1') })
      await screen.findByText('Alpha')
      act(() => { go('/feeds/2') })
      act(() => { go('/feeds/1') })
      await screen.findByText('Gamma')
    }
    expect(vi.mocked(fetcher).mock.calls.filter(c => c[0] === urlA).length).toBeGreaterThan(2)
  })

  // Flushes happen every 500 ms while scrolling, i.e. also during page loads.
  it('keeps the next page when a flush resolves while it is loading', async () => {
    const second = '/api/articles?feed_id=1&limit=20&cursor=c1'
    request('/api/articles?feed_id=1&limit=20&offset=0').resolve({ articles: [article(1, 'Alpha')], total: 2, has_more: true, next_cursor: 'c1' })
    renderApp()
    await screen.findByText('Alpha')
    const sentinel = ioInstances.find(i => i.options.rootMargin === '200px')!
    await act(async () => { sentinel.callback([{ isIntersecting: true }]) })
    await waitFor(() => expect(requests.has(second)).toBe(true))

    deliver(1, true, 300)
    deliver(1, false, -400)
    await waitFor(() => expect(seenDeferred.length).toBe(1), { timeout: 2000 })
    await act(async () => { seenDeferred[0].resolve() })
    await act(async () => { request(second).resolve(page(article(2, 'Beta'))) })
    expect(await screen.findByText('Beta')).toBeTruthy()
    expect(vi.mocked(fetcher).mock.calls.filter(c => c[0] === second)).toHaveLength(1)
  })
})
