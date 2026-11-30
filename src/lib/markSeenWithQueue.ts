import { apiPost } from './fetcher'
import { ApiError } from './api-base'
import { queueSeenIds, SEEN_CHUNK_SIZE, isQueueableStatus } from './offlineQueue'

/**
 * Whether a failed request is worth retrying later (network error, timeout,
 * 5xx, 401, 429). Other 4xx responses are permanent: queueing them would just
 * poison the queue.
 */
export function isQueueableError(err: unknown): boolean {
  if (err instanceof ApiError) return isQueueableStatus(err.status)
  return true
}

/**
 * Mark articles as seen on the server in chunks the server accepts. A chunk that
 * fails transiently queues itself and everything not yet sent; a chunk rejected
 * permanently is dropped and the rest is still sent.
 */
export async function markSeenOnServer(ids: number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += SEEN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SEEN_CHUNK_SIZE)
    try {
      await apiPost('/api/articles/batch-seen', { ids: chunk })
    } catch (err) {
      if (isQueueableError(err)) {
        await queueSeenIds(ids.slice(i))
        return
      }
    }
  }
}
