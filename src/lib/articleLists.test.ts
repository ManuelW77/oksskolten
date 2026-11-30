import { describe, it, expect, vi } from 'vitest'
import { patchCachedArticles, removeCachedArticles, clearListCache, listPagePrefix } from './articleLists'
import type { ArticleListItem } from '../../shared/types'

const art = (id: number, seen_at: string | null = null) => ({ id, seen_at } as ArticleListItem)

function fakeCache(entries: Record<string, unknown>) {
  const map = new Map<string, { data: unknown }>(Object.entries(entries).map(([k, v]) => [k, { data: v }]))
  return map as unknown as Parameters<typeof clearListCache>[0] & Map<string, { data: unknown }>
}

describe('patchCachedArticles', () => {
  it('patches aggregate and page entries of lists that hold the article, nothing else', () => {
    const cache = fakeCache({
      '$inf$/api/articles?feed_id=1&limit=20&offset=0': [{ articles: [art(1), art(2)] }],
      '/api/articles?feed_id=1&limit=20&offset=0': { articles: [art(1), art(2)] },
      '/api/labels/3/articles?limit=20&offset=0': { articles: [art(2)] },
      '/api/articles/by-url?url=x': { articles: [art(1)] },
      '/api/feeds': { feeds: [] },
    })
    const mutate = vi.fn()
    patchCachedArticles(cache, mutate as never, a => a.id === 1, a => ({ ...a, seen_at: 'now' }))

    const keys = mutate.mock.calls.map(c => c[0])
    expect(keys).toEqual(['$inf$/api/articles?feed_id=1&limit=20&offset=0', '/api/articles?feed_id=1&limit=20&offset=0'])
    expect(mutate.mock.calls[0][1]).toEqual([{ articles: [{ id: 1, seen_at: 'now' }, art(2)] }])
    expect(mutate.mock.calls[0][2]).toEqual({ revalidate: false })
  })

  it('never mutates a list without cached data', () => {
    const cache = new Map([['$inf$/api/articles?limit=20&offset=0', { data: undefined }]]) as never
    const mutate = vi.fn()
    patchCachedArticles(cache, mutate as never, () => true, a => a)
    expect(mutate).not.toHaveBeenCalled()
  })
})

describe('removeCachedArticles', () => {
  it('removes matching articles from aggregate and page entries and keeps paging fields', () => {
    const page = { articles: [art(1), art(2)], has_more: true, next_cursor: 'c1', total: 9 }
    const cache = fakeCache({
      '$inf$/api/articles?limit=20&offset=0': [page],
      '/api/articles?limit=20&offset=0': page,
      '/api/articles?limit=20&cursor=c0': { articles: [art(3)], has_more: false },
    })
    const mutate = vi.fn()
    removeCachedArticles(cache, mutate as never, a => a.id === 2)
    expect(mutate.mock.calls.map(c => c[0])).toEqual(['$inf$/api/articles?limit=20&offset=0', '/api/articles?limit=20&offset=0'])
    expect(mutate.mock.calls[0][1]).toEqual([{ articles: [art(1)], has_more: true, next_cursor: 'c1', total: 9 }])
    expect(mutate.mock.calls[1][1]).toEqual({ articles: [art(1)], has_more: true, next_cursor: 'c1', total: 9 })
    expect(mutate.mock.calls[0][2]).toEqual({ revalidate: false })
  })

  it('leaves lists without matches or without data alone', () => {
    const cache = fakeCache({ '/api/articles?limit=20&offset=0': { articles: [art(1)] } })
    const mutate = vi.fn()
    removeCachedArticles(cache, mutate as never, a => a.id === 99)
    expect(mutate).not.toHaveBeenCalled()
  })
})

describe('clearListCache', () => {
  it('drops only the pages of the given list', () => {
    const cache = fakeCache({
      '/api/articles?unread=1&limit=20&offset=0': {},
      '/api/articles?unread=1&limit=20&cursor=abc': {},
      '/api/articles?bookmarked=1&limit=20&offset=0': {},
      '$inf$/api/articles?unread=1&limit=20&offset=0': [],
    })
    clearListCache(cache, '/api/articles?unread=1&limit=20&offset=0', false)
    expect([...cache.keys()]).toEqual(['/api/articles?bookmarked=1&limit=20&offset=0', '$inf$/api/articles?unread=1&limit=20&offset=0'])
    clearListCache(cache, '/api/articles?unread=1&limit=20&offset=0', true)
    expect([...cache.keys()]).toEqual(['/api/articles?bookmarked=1&limit=20&offset=0'])
  })

  it('derives the page prefix before offset=0', () => {
    expect(listPagePrefix('/api/articles?a=1&limit=20&offset=0')).toBe('/api/articles?a=1&limit=20&')
  })
})
