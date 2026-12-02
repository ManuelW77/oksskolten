import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MuteRuleDialog } from './mute-rule-dialog'

const mockApiPost = vi.fn()
const mockApiDelete = vi.fn()
const mockGlobalMutate = vi.fn()
const mockToastSuccess = vi.fn()
const mockToastError = vi.fn()
const mockRemove = vi.fn()

vi.mock('../../lib/fetcher', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api-base')>('../../lib/api-base')
  return {
    fetcher: vi.fn(),
    ApiError: actual.ApiError,
    apiPost: (...a: unknown[]) => mockApiPost(...a),
    apiDelete: (...a: unknown[]) => mockApiDelete(...a),
  }
})
vi.mock('swr', () => ({
  default: () => ({ data: { clip_feed_id: 99 } }),
  useSWRConfig: () => ({ mutate: mockGlobalMutate, cache: new Map() }),
}))
vi.mock('sonner', () => ({ toast: { success: (...a: unknown[]) => mockToastSuccess(...a), error: (...a: unknown[]) => mockToastError(...a) } }))
vi.mock('../../lib/articleLists', () => ({
  removeCachedArticles: (...a: unknown[]) => mockRemove(...a),
  dispatchListsStale: vi.fn(),
}))

const article = { id: 1, title: 'KI-Modell schlägt Kino: neue KI', feed_id: 3, feed_name: 'Tech Feed' }
const user = userEvent.setup({ pointerEventsCheck: 0 })

beforeEach(() => {
  vi.clearAllMocks()
  mockApiPost.mockImplementation(async (url: string) => {
    if (url === '/api/mute-rules/preview') return { count: 2, unread_count: 1, samples: ['KI-Modell A', 'KI B'] }
    return { id: 7, pattern: 'KI-Modell', whole_word: 1, feed_id: null, category_id: null, label_id: null, created_at: '', muted_count: 0 }
  })
  mockApiDelete.mockResolvedValue(undefined)
})

function renderDialog(onOpenChange = vi.fn()) {
  render(<MuteRuleDialog open onOpenChange={onOpenChange} article={article} />)
  return onOpenChange
}

describe('MuteRuleDialog', () => {
  it('shows deduplicated title words as chips', () => {
    renderDialog()
    const chips = screen.getByTestId('mute-chips').querySelectorAll('button')
    expect([...chips].map(c => c.textContent)).toEqual(['KI-Modell', 'schlägt', 'Kino', 'neue', 'KI'])
  })

  it('builds a phrase from adjacent chips and restarts on a non-adjacent one', async () => {
    renderDialog()
    const input = screen.getByLabelText('Words to hide') as HTMLInputElement
    await user.click(screen.getByRole('button', { name: 'KI-Modell' }))
    await user.click(screen.getByRole('button', { name: 'schlägt' }))
    expect(input.value).toBe('KI-Modell schlägt')
    await user.click(screen.getByRole('button', { name: 'neue' }))
    expect(input.value).toBe('neue')
    await user.click(screen.getByRole('button', { name: 'neue' }))
    expect(input.value).toBe('')
  })

  it('shows a debounced preview with sample titles', async () => {
    renderDialog()
    await user.type(screen.getByLabelText('Words to hide'), 'KI')
    await waitFor(() => expect(screen.getByText('2 articles, 1 unread')).toBeTruthy())
    expect(screen.getByText('KI-Modell A')).toBeTruthy()
    expect(mockApiPost).toHaveBeenCalledWith('/api/mute-rules/preview', { pattern: 'KI', whole_word: true, feed_id: null, category_id: null, label_id: null })
  })

  it('warns when many articles are affected', async () => {
    mockApiPost.mockResolvedValueOnce({ count: 120, unread_count: 5, samples: [] })
    renderDialog()
    await user.type(screen.getByLabelText('Words to hide'), 'KI')
    await waitFor(() => expect(screen.getByText(/hides a lot of articles/)).toBeTruthy())
  })

  it('does not allow saving patterns with fewer than 2 letters or digits', async () => {
    renderDialog()
    await user.type(screen.getByLabelText('Words to hide'), 'K')
    expect((screen.getByRole('button', { name: 'Hide' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Needs at least 2 letters or digits')).toBeTruthy()
  })

  it('saves, drops articles from cached lists and offers undo', async () => {
    const onOpenChange = renderDialog()
    await user.click(screen.getByRole('button', { name: 'KI-Modell' }))
    await user.click(screen.getByRole('button', { name: 'Hide' }))
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled())

    expect(mockApiPost).toHaveBeenCalledWith('/api/mute-rules', { pattern: 'KI-Modell', whole_word: true, feed_id: null, category_id: null, label_id: null })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    // The predicate hides matching, non-exempt articles only
    const match = mockRemove.mock.calls[0][2] as (a: Record<string, unknown>) => boolean
    expect(match({ title: 'Neues KI-Modell', feed_id: 1 })).toBe(true)
    expect(match({ title: 'Neues KI-Modell', feed_id: 1, bookmarked_at: 'x' })).toBe(false)
    expect(match({ title: 'Neues KI-Modell', feed_id: 99 })).toBe(false)
    expect(match({ title: 'Kino', feed_id: 1 })).toBe(false)

    const opts = mockToastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    opts.action.onClick()
    await waitFor(() => expect(mockApiDelete).toHaveBeenCalledWith('/api/mute-rules/7'))
  })

  it('reports duplicates', async () => {
    const { ApiError } = await import('../../lib/api-base')
    mockApiPost.mockImplementation(async (url: string) => {
      if (url === '/api/mute-rules/preview') return { count: 0, unread_count: 0, samples: [] }
      throw new ApiError('Conflict', 409, {})
    })
    renderDialog()
    await user.type(screen.getByLabelText('Words to hide'), 'KI')
    await user.click(screen.getByRole('button', { name: 'Hide' }))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('This rule already exists'))
  })
})
