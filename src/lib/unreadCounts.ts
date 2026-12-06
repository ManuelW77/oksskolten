import type { ScopedMutator } from 'swr'
import type { FeedWithCounts, LabelWithCount } from '../../shared/types'

/**
 * Live unread counters in the sidebar.
 *
 * Marking an article as read decrements the cached counts immediately
 * (optimistic). Once every pending mark has been acknowledged (or failed), the
 * count endpoints are revalidated so the server value wins. Revalidating while
 * marks are still pending would make the number jump back up for a moment,
 * hence the pending set.
 */

/** Articles whose read state was already applied to the counts (once per article). */
const counted = new Set<number>()
/** Articles marked read locally whose server write has not settled yet. */
const pending = new Set<number>()

const MAX_COUNTED = 5000

interface FeedsCache { feeds: FeedWithCounts[] }
interface LabelsCache { labels: LabelWithCount[] }

/**
 * Optimistically decrement the unread counters for an article that was just
 * read. Returns false when the article was already counted. `labelId` is the
 * label whose unread count should drop too (label views with unread counting).
 */
export function applyOptimisticRead(
  mutate: ScopedMutator,
  article: { id: number; feed_id: number },
  labelId?: number | null,
): boolean {
  if (counted.has(article.id)) return false
  if (counted.size >= MAX_COUNTED) counted.clear()
  counted.add(article.id)
  pending.add(article.id)

  void mutate(
    '/api/feeds',
    (curr: FeedsCache | undefined) => curr && {
      ...curr,
      feeds: curr.feeds.map(f => (f.id === article.feed_id ? { ...f, unread_count: Math.max(0, f.unread_count - 1) } : f)),
    },
    { revalidate: false },
  )
  if (labelId) {
    void mutate(
      '/api/labels?unread=1',
      (curr: LabelsCache | undefined) => curr && {
        ...curr,
        labels: curr.labels.map(l => (l.id === labelId ? { ...l, article_count: Math.max(0, l.article_count - 1) } : l)),
      },
      { revalidate: false },
    )
  }
  return true
}

/** Exact count keys; deliberately not a prefix match so article pages are untouched. */
export function revalidateCounts(mutate: ScopedMutator): void {
  void mutate('/api/feeds')
  void mutate('/api/labels')
  void mutate('/api/labels?unread=1')
}

/**
 * Called after the server write for `ids` finished (successfully or not).
 * Revalidates the counts once nothing is pending anymore.
 */
export function settleReads(mutate: ScopedMutator, ids: number[]): void {
  for (const id of ids) pending.delete(id)
  if (pending.size === 0) revalidateCounts(mutate)
}

/** Unread total shown on the Inbox (disabled feeds and the clip feed don't count). */
export function inboxUnreadTotal(feeds: Pick<FeedWithCounts, 'disabled' | 'type' | 'unread_count'>[]): number {
  return feeds.reduce((sum, f) => sum + (f.disabled || f.type === 'clip' ? 0 : f.unread_count), 0)
}

/** Test helper. */
export function resetUnreadCountState(): void {
  counted.clear()
  pending.clear()
}
