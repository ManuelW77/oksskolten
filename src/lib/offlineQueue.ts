const DB_NAME = 'reader-offline'
const STORE_NAME = 'read-queue'
const DB_VERSION = 1

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function queueSeenIds(ids: number[]): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(STORE_NAME, 'readwrite')
  const store = tx.objectStore(STORE_NAME)
  for (const articleId of ids) {
    store.add({ articleId, ts: Date.now() })
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

/** The server rejects batch-seen requests with more ids than this. */
export const SEEN_CHUNK_SIZE = 100

/** HTTP statuses worth retrying later: transient server trouble, auth, rate limit. */
export function isQueueableStatus(status: number): boolean {
  return status === 0 || status >= 500 || status === 401 || status === 429
}

let flushing = false

export async function flushOfflineQueue(): Promise<void> {
  if (flushing) return
  flushing = true
  try {
    await doFlush()
  } finally {
    flushing = false
  }
}

async function doFlush(): Promise<void> {
  const db = await openDB()

  // Read all queued items
  const items = await new Promise<Array<{ id: number; articleId: number }>>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const req = tx.objectStore(STORE_NAME).getAll()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })

  if (items.length === 0) return

  const ids = [...new Set(items.map(i => i.articleId))]
  const { authHeaders } = await import('./fetcher')

  // Send in chunks the server accepts and delete only the rows that were
  // sent, so rows queued meanwhile survive and one bad chunk cannot block the rest.
  for (let i = 0; i < ids.length; i += SEEN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SEEN_CHUNK_SIZE)
    const res = await fetch('/api/articles/batch-seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ ids: chunk }),
    })

    // Transient failure: keep this and all remaining rows for the next attempt.
    if (!res.ok && isQueueableStatus(res.status ?? 0)) throw new Error('flush failed')
    // Permanent 4xx (400/404/413/422 ...): drop the chunk rather than poison the queue.

    const chunkSet = new Set(chunk)
    const rowIds = items.filter(it => chunkSet.has(it.articleId)).map(it => it.id)
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    for (const rowId of rowIds) store.delete(rowId)
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }
}
