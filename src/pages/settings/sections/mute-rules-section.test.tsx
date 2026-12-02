import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MuteRulesSection } from './mute-rules-section'

const mockApiPost = vi.fn()
const mockApiPatch = vi.fn()
const mockApiDelete = vi.fn()
const mockGlobalMutate = vi.fn()

vi.mock('../../../lib/fetcher', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/api-base')>('../../../lib/api-base')
  return {
    fetcher: vi.fn(),
    ApiError: actual.ApiError,
    apiPost: (...a: unknown[]) => mockApiPost(...a),
    apiPatch: (...a: unknown[]) => mockApiPatch(...a),
    apiDelete: (...a: unknown[]) => mockApiDelete(...a),
  }
})
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

let swrData: Record<string, unknown> = {}
vi.mock('swr', () => ({
  default: (key: string | null) => ({ data: key ? swrData[key] : undefined }),
  useSWRConfig: () => ({ mutate: mockGlobalMutate }),
}))

const user = userEvent.setup({ pointerEventsCheck: 0 })

beforeEach(() => {
  vi.clearAllMocks()
  mockApiPost.mockResolvedValue({})
  mockApiPatch.mockResolvedValue({})
  mockApiDelete.mockResolvedValue(undefined)
  swrData = {
    '/api/mute-rules': { rules: [
      { id: 1, pattern: 'Fußball', whole_word: 1, feed_id: null, category_id: null, label_id: null, created_at: '', muted_count: 4 },
      { id: 2, pattern: 'KI', whole_word: 0, feed_id: 5, category_id: null, label_id: null, created_at: '', muted_count: 0 },
    ] },
    '/api/feeds': { feeds: [{ id: 5, name: 'Tech', type: 'rss' }, { id: 6, name: 'Clips', type: 'clip' }] },
  }
})

describe('MuteRulesSection', () => {
  it('lists rules with scope, mode and count', () => {
    render(<MuteRulesSection />)
    expect(screen.getByText('Fußball')).toBeTruthy()
    expect(screen.getByText('4 hidden')).toBeTruthy()
    expect(screen.getByText(/Tech/)).toBeTruthy()
    expect(screen.getByText(/anywhere in word/)).toBeTruthy()
  })

  it('shows the empty state', () => {
    swrData['/api/mute-rules'] = { rules: [] }
    render(<MuteRulesSection />)
    expect(screen.getByText('No muted words yet')).toBeTruthy()
  })

  it('adds a rule', async () => {
    render(<MuteRulesSection />)
    await user.click(screen.getByText('Add muted word'))
    const save = screen.getByRole('button', { name: 'Hide' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    await user.type(screen.getByLabelText('Words to hide'), 'Wahl')
    await user.click(save)
    await waitFor(() => expect(mockApiPost).toHaveBeenCalledWith('/api/mute-rules', { pattern: 'Wahl', whole_word: true, feed_id: null, category_id: null, label_id: null }))
    expect(mockGlobalMutate).toHaveBeenCalledWith('/api/mute-rules')
  })

  it('edits a rule', async () => {
    render(<MuteRulesSection />)
    await user.click(screen.getAllByLabelText('Edit')[0])
    const input = screen.getByLabelText('Words to hide')
    await user.clear(input)
    await user.type(input, 'Tennis')
    await user.click(screen.getByRole('button', { name: 'Hide' }))
    await waitFor(() => expect(mockApiPatch).toHaveBeenCalledWith('/api/mute-rules/1', { pattern: 'Tennis', whole_word: true, feed_id: null, category_id: null, label_id: null }))
  })

  it('deletes a rule after confirmation', async () => {
    render(<MuteRulesSection />)
    await user.click(screen.getAllByLabelText('Delete')[0])
    expect(screen.getByText(/Remove the muted word "Fußball"/)).toBeTruthy()
    await user.click(screen.getAllByRole('button', { name: 'Delete' }).pop()!)
    await waitFor(() => expect(mockApiDelete).toHaveBeenCalledWith('/api/mute-rules/1'))
  })
})
