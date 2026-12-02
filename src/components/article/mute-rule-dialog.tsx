import { useEffect, useMemo, useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '../ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { useI18n } from '../../lib/i18n'
import { fetcher, apiPost, apiDelete, ApiError } from '../../lib/fetcher'
import { removeCachedArticles, dispatchListsStale, isLabelListUrl } from '../../lib/articleLists'
import { revalidateCounts } from '../../lib/unreadCounts'
import { useClipFeedId } from '../../hooks/use-clip-feed-id'
import { compileMuteRule, countSignificantChars, findLabelMuteRule, isMuteExempt, titleMatchesRule, titleWords } from '../../../shared/muteRules'
import type { MuteContext, MuteRulePreview, MuteRuleWithCount } from '../../../shared/types'

/** Above this many affected articles the dialog shows a warning. */
const MANY_ARTICLES = 50
const PREVIEW_DEBOUNCE_MS = 300

interface MuteRuleDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  article: { id: number; title: string; feed_id: number; feed_name: string }
}

/**
 * The phrase as it literally appears in the title, including punctuation
 * between the words ("Trump: Neue"), because rules match literally.
 */
function phraseFromTitle(title: string, words: string[]): string {
  const start = title.indexOf(words[0])
  let end = start
  for (const word of words) {
    const at = title.indexOf(word, end)
    if (at === -1) return words.join(' ')
    end = at + word.length
  }
  return title.slice(start, end)
}

function labelTitleMatches(title: string, labelId: number, rule: MuteRuleWithCount): boolean {
  return findLabelMuteRule(title, labelId, [compileMuteRule(rule)]) !== undefined
}

export function MuteRuleDialog({ open, onOpenChange, article }: MuteRuleDialogProps) {
  const { t } = useI18n()
  const { mutate, cache } = useSWRConfig()
  const clipFeedId = useClipFeedId()
  const words = useMemo(() => titleWords(article.title), [article.title])

  const [text, setText] = useState('')
  /** Inclusive [start, end] range of selected chips in title order */
  const [range, setRange] = useState<[number, number] | null>(null)
  const [wholeWord, setWholeWord] = useState(true)
  /** 'all' | 'feed' | 'category' | 'label:<id>' */
  const [scope, setScope] = useState('all')
  const [preview, setPreview] = useState<MuteRulePreview | null>(null)
  const [saving, setSaving] = useState(false)

  // Fresh state every time the dialog opens
  useEffect(() => {
    if (!open) return
    setText('')
    setRange(null)
    setWholeWord(true)
    setScope('all')
    setPreview(null)
  }, [open])

  const pattern = text.trim()
  const valid = pattern.length > 0 && pattern.length <= 200 && countSignificantChars(pattern) >= 2
  const { data: context } = useSWR<MuteContext>(open ? `/api/mute-rules/context?article_id=${article.id}` : null, fetcher)
  const category = context?.category ?? null
  const labels = useMemo(() => context?.labels ?? [], [context])
  const scopeBody = useMemo(() => {
    if (scope === 'feed') return { feed_id: article.feed_id, category_id: null, label_id: null }
    if (scope === 'category' && category) return { feed_id: null, category_id: category.id, label_id: null }
    if (scope.startsWith('label:')) return { feed_id: null, category_id: null, label_id: Number(scope.slice(6)) }
    return { feed_id: null, category_id: null, label_id: null }
  }, [scope, article.feed_id, category])

  // Debounced live preview; stale responses are ignored
  useEffect(() => {
    if (!open || !valid) {
      setPreview(null)
      return
    }
    let cancelled = false
    setPreview(null)
    const timer = setTimeout(() => {
      apiPost('/api/mute-rules/preview', { pattern, whole_word: wholeWord, ...scopeBody })
        .then((res) => { if (!cancelled) setPreview(res as MuteRulePreview) })
        .catch(() => { if (!cancelled) setPreview(null) })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, valid, pattern, wholeWord, scopeBody])

  const selectWord = (i: number) => {
    let next: [number, number] | null
    if (range === null) next = [i, i]
    else if (i === range[1] + 1) next = [range[0], i]
    else if (i === range[0] - 1) next = [i, range[1]]
    else if (range[0] === range[1] && range[0] === i) next = null
    else next = [i, i]
    setRange(next)
    setText(next ? phraseFromTitle(article.title, words.slice(next[0], next[1] + 1)) : '')
  }

  const handleSave = async () => {
    if (!valid || saving) return
    setSaving(true)
    try {
      const rule = await apiPost('/api/mute-rules', { pattern, whole_word: wholeWord, ...scopeBody }) as MuteRuleWithCount
      onOpenChange(false)
      // Drop the now hidden articles from cached lists without refetching them.
      // Label rules only remove articles from that label's own lists.
      const categoryFeedIds = new Set(category?.feed_ids ?? [])
      const target = (feedId: number) => ({
        feedId,
        categoryId: category && categoryFeedIds.has(feedId) ? category.id : null,
      })
      if (rule.label_id !== null && rule.label_id !== undefined) {
        const labelId = rule.label_id
        removeCachedArticles(cache, mutate, a =>
          !isMuteExempt(a, a.feed_id === clipFeedId) && labelTitleMatches(a.title, labelId, rule),
        undefined, isLabelListUrl(labelId))
      } else {
        removeCachedArticles(cache, mutate, a =>
          !isMuteExempt(a, a.feed_id === clipFeedId) && titleMatchesRule(a.title, target(a.feed_id), rule))
      }
      revalidateCounts(mutate)
      void mutate('/api/mute-rules')
      toast.success(t('mute.saved', { pattern }), {
        action: {
          label: t('mute.undo'),
          onClick: () => {
            apiDelete(`/api/mute-rules/${rule.id}`)
              .then(() => {
                revalidateCounts(mutate)
                void mutate('/api/mute-rules')
                dispatchListsStale()
              })
              .catch(() => toast.error(t('mute.saveError')))
          },
        },
      })
    } catch (err) {
      toast.error(err instanceof ApiError && err.status === 409 ? t('mute.duplicate') : t('mute.saveError'))
    } finally {
      setSaving(false)
    }
  }

  const selected = (i: number) => range !== null && i >= range[0] && i <= range[1]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg grid-cols-[minmax(0,1fr)] max-h-[90vh] overflow-y-auto overflow-x-hidden">
        <DialogHeader>
          <DialogTitle className="text-base">{t('mute.title')}</DialogTitle>
          <DialogDescription>{t('mute.pickWords')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap gap-1.5 min-w-0" data-testid="mute-chips">
          {words.map((w, i) => (
            <button
              key={`${w}-${i}`}
              type="button"
              aria-pressed={selected(i)}
              onClick={() => selectWord(i)}
              className={`px-2 py-1 text-sm rounded-lg border transition-colors max-w-full truncate ${
                selected(i) ? 'border-accent bg-accent/10 text-accent' : 'border-border text-text hover:bg-hover'
              }`}
            >
              {w}
            </button>
          ))}
        </div>

        <input
          type="text"
          aria-label={t('mute.pattern')}
          placeholder={t('mute.pattern')}
          value={text}
          maxLength={200}
          onChange={(e) => { setText(e.target.value); setRange(null) }}
          className="w-full px-2 py-1.5 text-sm rounded-lg border border-border bg-bg text-text placeholder:text-muted focus:outline-none focus:ring-1 focus:ring-accent"
        />
        {pattern.length > 0 && !valid && <p className="text-xs text-error -mt-2">{t('mute.invalid')}</p>}

        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            role="switch"
            checked={wholeWord}
            onChange={(e) => setWholeWord(e.target.checked)}
            className="rounded accent-accent"
          />
          <span className="text-sm text-text">{t('mute.wholeWords')}</span>
        </label>

        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm text-muted shrink-0">{t('mute.scope')}</span>
          <Select value={scope} onValueChange={setScope}>
            <SelectTrigger className="h-8 text-sm min-w-0 flex-1" aria-label={t('mute.scope')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('mute.scopeAll')}</SelectItem>
              <SelectItem value="feed">{t('mute.scopeFeed', { name: article.feed_name })}</SelectItem>
              {category && <SelectItem value="category">{t('mute.scopeCategory', { name: category.name })}</SelectItem>}
              {labels.map(l => (
                <SelectItem key={l.id} value={`label:${l.id}`}>{t('mute.scopeLabel', { name: l.name })}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {scope.startsWith('label:') && <p className="text-xs text-muted break-words">{t('mute.labelScopeHint')}</p>}

        <div className="min-h-[3rem] min-w-0 text-sm" aria-live="polite" data-testid="mute-preview">
          {valid && preview === null && <p className="text-muted">{t('mute.previewLoading')}</p>}
          {preview && (
            preview.count === 0
              ? <p className="text-muted">{t('mute.previewNone')}</p>
              : (
                <>
                  <p className="text-text">{t('mute.preview', { count: String(preview.count), unread: String(preview.unread_count) })}</p>
                  <ul className="mt-1 space-y-0.5 text-xs text-muted list-disc pl-4">
                    {preview.samples.map((s, i) => <li key={i} className="truncate">{s}</li>)}
                  </ul>
                  {preview.count > MANY_ARTICLES && <p className="mt-1 text-xs text-error">{t('mute.manyWarning')}</p>}
                </>
              )
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-0 min-w-0">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-3 py-1.5 text-sm rounded-lg text-muted hover:bg-hover transition-colors"
          >
            {t('confirm.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!valid || saving}
            className="px-3 py-1.5 text-sm rounded-lg bg-accent text-accent-text hover:opacity-80 disabled:opacity-40 transition-opacity"
          >
            {t('mute.save')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
