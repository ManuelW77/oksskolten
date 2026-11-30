import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock fetcher module for flushOfflineQueue
vi.mock('./fetcher', () => ({
  authHeaders: vi.fn(() => ({ Authorization: 'Bearer test' })),
}))

// --- Minimal typed IndexedDB mock ---

interface MockRecord { id: number; [k: string]: unknown }

interface MockIDBRequest<T = unknown> {
  result: T
  onsuccess: (() => void) | null
  onerror: (() => void) | null
}

interface MockIDBTransaction {
  objectStore: (name: string) => MockObjectStore
  oncomplete: (() => void) | null
  onerror: (() => void) | null
}

interface MockObjectStore {
  add: (item: Record<string, unknown>) => { onsuccess: null; onerror: null }
  getAll: () => MockIDBRequest<MockRecord[]>
  clear: () => { onsuccess: null; onerror: null }
  delete: (id: number) => { onsuccess: null; onerror: null }
}

interface MockIDBOpenRequest extends MockIDBRequest<MockIDBDatabase> {
  onupgradeneeded: (() => void) | null
}

interface MockIDBDatabase {
  objectStoreNames: { contains: (name: string) => boolean }
  createObjectStore: (name: string, opts: IDBObjectStoreParameters) => MockObjectStore
  transaction: (storeName: string, mode: string) => MockIDBTransaction
  close: ReturnType<typeof vi.fn>
}

function createMockIndexedDB() {
  let stores: Record<string, MockRecord[]> = {}
  let autoInc: Record<string, number> = {}

  function makeStore(name: string) {
    if (!stores[name]) {
      stores[name] = []
      autoInc[name] = 1
    }
  }

  function createObjectStore(storeName: string): MockObjectStore {
    return {
      add(item: Record<string, unknown>) {
        makeStore(storeName)
        const record = { ...item, id: autoInc[storeName]++ } as MockRecord
        stores[storeName].push(record)
        return { onsuccess: null, onerror: null }
      },
      getAll() {
        makeStore(storeName)
        const req: MockIDBRequest<MockRecord[]> = { result: [...stores[storeName]], onsuccess: null, onerror: null }
        queueMicrotask(() => req.onsuccess?.())
        return req
      },
      clear() {
        stores[storeName] = []
        return { onsuccess: null, onerror: null }
      },
      delete(id: number) {
        makeStore(storeName)
        stores[storeName] = stores[storeName].filter(r => r.id !== id)
        return { onsuccess: null, onerror: null }
      },
    }
  }

  function makeTx(_storeName: string, _mode: string): MockIDBTransaction {
    const tx: MockIDBTransaction = {
      objectStore: (name: string) => createObjectStore(name),
      oncomplete: null,
      onerror: null,
    }
    queueMicrotask(() => tx.oncomplete?.())
    return tx
  }

  const mockDB: MockIDBDatabase = {
    objectStoreNames: {
      contains: (name: string) => !!stores[name],
    },
    createObjectStore: (name: string, _opts: IDBObjectStoreParameters) => {
      makeStore(name)
      return createObjectStore(name)
    },
    transaction: (storeName: string, mode: string) => makeTx(storeName, mode),
    close: vi.fn(),
  }

  const open = vi.fn((_name: string, _version?: number) => {
    const req: MockIDBOpenRequest = { result: mockDB, onsuccess: null, onerror: null, onupgradeneeded: null }
    queueMicrotask(() => {
      req.onupgradeneeded?.()
      req.onsuccess?.()
    })
    return req
  })

  return {
    open,
    deleteDatabase: vi.fn((_name: string) => {
      stores = {}
      autoInc = {}
      const req: MockIDBRequest<undefined> = { result: undefined, onsuccess: null, onerror: null }
      queueMicrotask(() => req.onsuccess?.())
      return req
    }),
    get _stores() { return stores },
    _mockDB: mockDB,
  }
}

let mockIDB: ReturnType<typeof createMockIndexedDB>

beforeEach(async () => {
  mockIDB = createMockIndexedDB()
  vi.stubGlobal('indexedDB', mockIDB)
  vi.clearAllMocks()
  vi.resetModules()
})

async function loadModule() {
  return await import('./offlineQueue')
}

describe('offlineQueue', () => {
  describe('queueSeenIds', () => {
    it('stores article ids via IndexedDB', async () => {
      const { queueSeenIds } = await loadModule()
      await queueSeenIds([10, 20])
      // The mock store should have 2 records after onupgradeneeded creates it
      // We verify by calling flushOfflineQueue which reads them
    })
  })

  describe('flushOfflineQueue', () => {
    it('does nothing when queue is empty', async () => {
      vi.stubGlobal('fetch', vi.fn())
      const { flushOfflineQueue } = await loadModule()
      await flushOfflineQueue()
      expect(fetch).not.toHaveBeenCalled()
    })

    it('sends queued ids to server and clears queue', async () => {
      const { queueSeenIds, flushOfflineQueue } = await loadModule()
      await queueSeenIds([1, 2, 3])

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
      await flushOfflineQueue()

      expect(fetch).toHaveBeenCalledWith('/api/articles/batch-seen', expect.objectContaining({
        method: 'POST',
      }))

      const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)
      expect(body.ids).toEqual(expect.arrayContaining([1, 2, 3]))
    })

    it('deduplicates article ids', async () => {
      const { queueSeenIds, flushOfflineQueue } = await loadModule()
      await queueSeenIds([5, 5, 10])

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
      await flushOfflineQueue()

      const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)
      const ids = body.ids as number[]
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids).toHaveLength(2)
    })

    const queued = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i)

    it('sends more than 100 queued ids in chunks of at most 100', async () => {
      const { queueSeenIds, flushOfflineQueue } = await loadModule()
      await queueSeenIds(queued(250))
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }))
      await flushOfflineQueue()

      const sizes = vi.mocked(fetch).mock.calls.map(c => JSON.parse(c[1]!.body as string).ids.length)
      expect(sizes).toEqual([100, 100, 50])
      expect(mockIDB._stores['read-queue']).toHaveLength(0)
    })

    it('drops a chunk the server rejects permanently instead of poisoning the queue', async () => {
      const { queueSeenIds, flushOfflineQueue } = await loadModule()
      await queueSeenIds(queued(150))
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 400 })
        .mockResolvedValueOnce({ ok: true, status: 200 })
      vi.stubGlobal('fetch', fetchMock)
      await flushOfflineQueue()

      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(mockIDB._stores['read-queue']).toHaveLength(0)
    })

    it('keeps unsent rows after a transient failure and removes only the rows already sent', async () => {
      const { queueSeenIds, flushOfflineQueue } = await loadModule()
      await queueSeenIds(queued(150))
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200 })
        .mockResolvedValueOnce({ ok: false, status: 503 })
      vi.stubGlobal('fetch', fetchMock)
      await expect(flushOfflineQueue()).rejects.toThrow('flush failed')

      const left = (mockIDB._stores['read-queue'] as unknown as Array<{ articleId: number }>).map(r => r.articleId)
      expect(left).toEqual(queued(50, 101))
    })

    it('keeps rows added while the flush was in flight', async () => {
      const { queueSeenIds, flushOfflineQueue } = await loadModule()
      await queueSeenIds([1, 2])
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
        await queueSeenIds([99])
        return { ok: true, status: 200 }
      }))
      await flushOfflineQueue()

      const left = (mockIDB._stores['read-queue'] as unknown as Array<{ articleId: number }>).map(r => r.articleId)
      expect(left).toEqual([99])
    })

    it('throws when server returns error', async () => {
      const { queueSeenIds, flushOfflineQueue } = await loadModule()
      await queueSeenIds([1])

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
      await expect(flushOfflineQueue()).rejects.toThrow('flush failed')
    })
  })
})
