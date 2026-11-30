import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('./fetcher', () => ({
  apiPost: vi.fn(),
}))

vi.mock('./offlineQueue', async () => {
  const actual = await vi.importActual<typeof import('./offlineQueue')>('./offlineQueue')
  return { ...actual, queueSeenIds: vi.fn() }
})

import { markSeenOnServer } from './markSeenWithQueue'
import { apiPost } from './fetcher'
import { queueSeenIds } from './offlineQueue'
import { ApiError } from './api-base'

const range = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i)
const sentIds = () => vi.mocked(apiPost).mock.calls.map(c => (c[1] as { ids: number[] }).ids)

describe('markSeenOnServer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('calls apiPost with article ids', async () => {
    vi.mocked(apiPost).mockResolvedValue(undefined)
    await markSeenOnServer([1, 2, 3])
    expect(apiPost).toHaveBeenCalledWith('/api/articles/batch-seen', { ids: [1, 2, 3] })
    expect(queueSeenIds).not.toHaveBeenCalled()
  })

  it('queues ids to offline queue on a network error', async () => {
    vi.mocked(apiPost).mockRejectedValue(new TypeError('network error'))
    await markSeenOnServer([4, 5])
    expect(queueSeenIds).toHaveBeenCalledWith([4, 5])
  })

  it('chunks more than 100 ids into requests of at most 100', async () => {
    vi.mocked(apiPost).mockResolvedValue(undefined)
    await markSeenOnServer(range(250))
    expect(sentIds().map(c => c.length)).toEqual([100, 100, 50])
    expect(queueSeenIds).not.toHaveBeenCalled()
  })

  it('queues only the unsent rest after a transient failure', async () => {
    vi.mocked(apiPost)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ApiError('down', 503, {}))
    await markSeenOnServer(range(250))
    expect(apiPost).toHaveBeenCalledTimes(2)
    expect(queueSeenIds).toHaveBeenCalledWith(range(150, 101))
  })

  it.each([401, 429, 500, 502])('queues on status %i', async status => {
    vi.mocked(apiPost).mockRejectedValue(new ApiError('x', status, {}))
    await markSeenOnServer([1])
    expect(queueSeenIds).toHaveBeenCalledWith([1])
  })

  it.each([400, 404, 413, 422])('does not queue on permanent status %i and still sends later chunks', async status => {
    vi.mocked(apiPost)
      .mockRejectedValueOnce(new ApiError('bad', status, {}))
      .mockResolvedValueOnce(undefined)
    await markSeenOnServer(range(150))
    expect(apiPost).toHaveBeenCalledTimes(2)
    expect(queueSeenIds).not.toHaveBeenCalled()
  })
})
