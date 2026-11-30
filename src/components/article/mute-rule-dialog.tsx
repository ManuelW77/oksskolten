import { useEffect, useMemo, useState } from 'react'
import { useSWRConfig } from 'swr'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '../ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { useI18n } from '../../lib/i18n'
import { apiPost, apiDelete, ApiError } from '../../lib/fetcher'
import { removeCachedArticles, dispatchListsStale } from '../../lib/articleLists'
import { revalidateCounts } from '../../lib/unreadCounts'
import { useClipFeedId } from '../../hooks/use-clip-feed-id'
import { countSignificantChars, isMuteExempt, titleMatchesRule, titleWords } from '../../../shared/muteRules'
import type { MuteRulePreview, MuteRuleWithCount } from '../../../shared/types'

/** Above this many affected articles the dialog shows a warning. */
const MANY_ARTICLES = 50
const PREVIEW_DEBOUNCE_MS = 300

interface MuteRuleDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  article: { title: string; feed_id: number; feed_name: string }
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

export function MuteRuleDialog({ open, onOpenChange, article }: MuteRuleDialogProps) {
  const { t } = useI18n()
  const { mutate, cache } = useSWRConfig()
  const clipFeedId = useClipFeedId()
  const words = useMemo(() => titleWords(article.title), [article.title])

  const [text, setText] = useState('')
  /** Inclusive [start, end] range of selected chips in title order */
  const [range, setRange] = useState<[number, number] | null>(null)
  const [wholeWord, setWholeWord] = useState(true)
  const [scope, setScope] = useState<'all' | 'feed'>('all')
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
  const feedId = scope === 'feed' ? article.feed_id : null

  // Debounced live preview; stale responses are ignored
  useEffect(() => {
    if (!open || !valid) {
      setPreview(null)
      return
    }
    let cancelled = false
    setPreview(null)
    const timer = setTimeout(() => {
      apiPost('/api/mute-rules/preview', { pattern, whole_word: wholeWord, feed_id: feedId })
        .then((res) => { if (!cancelled) setPreview(res as MuteRulePreview) })
        .catch(() => { if (!cancelled) setPreview(null) })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, valid, pattern, wholeWord, feedId])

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
      const rule = await apiPost('/api/mute-rules', { pattern, whole_word: wholeWord, feed_id: feedId }) as MuteRuleWithCount
      onOpenChange(false)
      // Drop the now hidden articles from cached lists without refetching them
      removeCachedArticles(cache, mutate, a =>
        !isMuteExempt(a, a.feed_id === clipFeedId) && titleMatchesRule(a.title, a.feed_id, rule))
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
      <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-base">{t('mute.title')}</DialogTitle>
          <DialogDescription>{t('mute.pickWords')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap gap-1.5" data-testid="mute-chips">
          {words.map((w, i) => (
            <button
              key={`${w}-${i}`}
              type="button"
              aria-pressed={selected(i)}
              onClick={() => selectWord(i)}
              className={`px-2 py-1 text-sm rounded-lg border transition-colors ${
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

        <div className="flex items-center gap-2">
          <span className="text-sm text-muted shrink-0">{t('mute.scope')}</span>
          <Select value={scope} onValueChange={(v) => setScope(v as 'all' | 'feed')}>
            <SelectTrigger className="h-8 text-sm" aria-label={t('mute.scope')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('mute.scopeAll')}</SelectItem>
              <SelectItem value="feed">{t('mute.scopeFeed', { name: article.feed_name })}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="min-h-[3rem] text-sm" aria-live="polite" data-testid="mute-preview">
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

        <DialogFooter className="gap-2 sm:gap-0">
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
