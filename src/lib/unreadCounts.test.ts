import { describe, it, expect, vi, beforeEach } from 'vitest'
import { applyOptimisticRead, settleReads, resetUnreadCountState } from './unreadCounts'

beforeEach(() => resetUnreadCountState())

function run(key: string, mutate: ReturnType<typeof vi.fn>, current: unknown) {
  const call = mutate.mock.calls.find(c => c[0] === key)!
  return (call[1] as (c: unknown) => unknown)(current)
}

describe('applyOptimisticRead', () => {
  it('decrements the feed count once per article and never below zero', () => {
    const mutate = vi.fn()
    expect(applyOptimisticRead(mutate as never, { id: 1, feed_id: 7 })).toBe(true)
    expect(applyOptimisticRead(mutate as never, { id: 1, feed_id: 7 })).toBe(false)
    expect(mutate.mock.calls.filter(c => c[0] === '/api/feeds')).toHaveLength(1)
    expect(run('/api/feeds', mutate, { feeds: [{ id: 7, unread_count: 3 }] })).toEqual({ feeds: [{ id: 7, unread_count: 2 }] })
    expect(run('/api/feeds', mutate, { feeds: [{ id: 7, unread_count: 0 }] })).toEqual({ feeds: [{ id: 7, unread_count: 0 }] })
  })

  it('decrements the current label in the unread labels cache only when a label is given', () => {
    const mutate = vi.fn()
    applyOptimisticRead(mutate as never, { id: 1, feed_id: 7 })
    expect(mutate.mock.calls.some(c => c[0] === '/api/labels?unread=1')).toBe(false)
    applyOptimisticRead(mutate as never, { id: 2, feed_id: 7 }, 4)
    expect(run('/api/labels?unread=1', mutate, { labels: [{ id: 4, article_count: 2 }, { id: 5, article_count: 2 }] }))
      .toEqual({ labels: [{ id: 4, article_count: 1 }, { id: 5, article_count: 2 }] })
  })
})

describe('settleReads', () => {
  it('revalidates the exact count keys only once nothing is pending', () => {
    const mutate = vi.fn()
    applyOptimisticRead(mutate as never, { id: 1, feed_id: 7 })
    applyOptimisticRead(mutate as never, { id: 2, feed_id: 7 })
    mutate.mockClear()

    settleReads(mutate as never, [1])
    expect(mutate).not.toHaveBeenCalled() // article 2 still pending: would make the number jump back

    settleReads(mutate as never, [2])
    expect(mutate.mock.calls.map(c => c[0])).toEqual(['/api/feeds', '/api/labels', '/api/labels?unread=1'])
  })
})
