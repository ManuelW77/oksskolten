import { useState, useCallback, useMemo } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Pencil, Plus, Trash2, X, Check } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../../lib/i18n'
import { fetcher, apiPost, apiPatch, apiDelete, ApiError } from '../../../lib/fetcher'
import { revalidateCounts } from '../../../lib/unreadCounts'
import { dispatchListsStale } from '../../../lib/articleLists'
import { countSignificantChars } from '../../../../shared/muteRules'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { Category, FeedWithCounts, LabelWithCount, MuteRuleWithCount } from '../../../../shared/types'

interface RuleForm {
  pattern: string
  whole_word: boolean
  /** 'all' | 'feed:<id>' | 'category:<id>' | 'label:<id>' */
  scope: string
}

interface ScopeOptions {
  feeds: FeedWithCounts[]
  categories: Category[]
  labels: LabelWithCount[]
}

function ruleScope(rule: MuteRuleWithCount): string {
  if (rule.feed_id !== null) return `feed:${rule.feed_id}`
  if (rule.category_id !== null) return `category:${rule.category_id}`
  if (rule.label_id !== null) return `label:${rule.label_id}`
  return 'all'
}

/** Scope string to the API's mutually exclusive scope fields. */
function scopeToBody(scope: string): { feed_id: number | null; category_id: number | null; label_id: number | null } {
  const [kind, id] = scope.split(':')
  return {
    feed_id: kind === 'feed' ? Number(id) : null,
    category_id: kind === 'category' ? Number(id) : null,
    label_id: kind === 'label' ? Number(id) : null,
  }
}

const EMPTY_FORM: RuleForm = { pattern: '', whole_word: true, scope: 'all' }

function ruleToForm(rule: MuteRuleWithCount): RuleForm {
  return { pattern: rule.pattern, whole_word: rule.whole_word === 1, scope: ruleScope(rule) }
}

function isFormValid(form: RuleForm): boolean {
  const p = form.pattern.trim()
  return p.length > 0 && p.length <= 200 && countSignificantChars(p) >= 2
}

export function MuteRulesSection() {
  const { t } = useI18n()
  const { mutate: globalMutate } = useSWRConfig()
  const { data } = useSWR<{ rules: MuteRuleWithCount[] }>('/api/mute-rules', fetcher)
  const { data: feedData } = useSWR<{ feeds: FeedWithCounts[] }>('/api/feeds', fetcher)
  const { data: categoryData } = useSWR<{ categories: Category[] }>('/api/categories', fetcher)
  const { data: labelData } = useSWR<{ labels: LabelWithCount[] }>('/api/labels', fetcher)
  const rules = useMemo(() => data?.rules ?? [], [data])
  const feeds = useMemo(() => (feedData?.feeds ?? []).filter(f => f.type !== 'clip'), [feedData])
  const options = useMemo<ScopeOptions>(
    () => ({ feeds, categories: categoryData?.categories ?? [], labels: labelData?.labels ?? [] }),
    [feeds, categoryData, labelData],
  )
  const scopeText = useCallback((rule: MuteRuleWithCount) => {
    if (rule.feed_id !== null) return `${t('mute.scopeKindFeed')}: ${feeds.find(f => f.id === rule.feed_id)?.name ?? `#${rule.feed_id}`}`
    if (rule.category_id !== null) return `${t('mute.scopeKindCategory')}: ${options.categories.find(c => c.id === rule.category_id)?.name ?? `#${rule.category_id}`}`
    if (rule.label_id !== null) return `${t('mute.scopeKindLabel')}: ${options.labels.find(l => l.id === rule.label_id)?.name ?? `#${rule.label_id}`}`
    return t('mute.scopeAll')
  }, [feeds, options, t])

  const [form, setForm] = useState<RuleForm>(EMPTY_FORM)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [deleteId, setDeleteId] = useState<number | null>(null)
  const [showAdd, setShowAdd] = useState(false)

  // Rule changes hide/unhide articles: refresh counts and tell open lists
  const revalidate = useCallback(() => {
    void globalMutate('/api/mute-rules')
    revalidateCounts(globalMutate)
    dispatchListsStale()
  }, [globalMutate])

  const toBody = (f: RuleForm) => ({
    pattern: f.pattern.trim(),
    whole_word: f.whole_word,
    ...scopeToBody(f.scope),
  })

  const handleError = (err: unknown) => {
    toast.error(err instanceof ApiError && err.status === 409 ? t('mute.duplicate') : t('mute.saveError'))
  }

  const handleSaveEdit = useCallback(async () => {
    if (editingId === null || !isFormValid(form)) return
    try {
      await apiPatch(`/api/mute-rules/${editingId}`, toBody(form))
      setEditingId(null)
      setForm(EMPTY_FORM)
      revalidate()
    } catch (err) {
      handleError(err)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- handleError/toBody only depend on t
  }, [editingId, form, revalidate])

  const handleCreate = useCallback(async () => {
    if (!isFormValid(form)) return
    try {
      await apiPost('/api/mute-rules', toBody(form))
      setForm(EMPTY_FORM)
      setShowAdd(false)
      revalidate()
    } catch (err) {
      handleError(err)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- handleError/toBody only depend on t
  }, [form, revalidate])

  const handleDelete = useCallback(async () => {
    if (deleteId === null) return
    try {
      await apiDelete(`/api/mute-rules/${deleteId}`)
      setDeleteId(null)
      revalidate()
    } catch {
      // keep dialog open so the user can retry
    }
  }, [deleteId, revalidate])

  const deleting = deleteId !== null ? rules.find(r => r.id === deleteId) : null

  return (
    <section>
      <h2 className="text-base font-semibold text-text mb-1">{t('settings.mutedWords')}</h2>
      <p className="text-xs text-muted mb-4">{t('settings.mutedWordsDesc')}</p>

      <div className="space-y-2">
        {rules.length === 0 && !showAdd && (
          <p className="text-sm text-muted">{t('settings.mutedWordsEmpty')}</p>
        )}

        {rules.map(rule =>
          editingId === rule.id ? (
            <MuteRuleFormRow
              key={rule.id}
              form={form}
              options={options}
              onChange={setForm}
              onSave={handleSaveEdit}
              onCancel={() => { setEditingId(null); setForm(EMPTY_FORM) }}
            />
          ) : (
            <div key={rule.id} className="flex items-start justify-between gap-2 px-3 py-2 rounded-lg border border-border bg-bg-card">
              <div className="min-w-0 flex-1">
                <span className="text-sm font-medium text-text break-words">{rule.pattern}</span>
                <span className="block text-xs text-muted">
                  {scopeText(rule)}
                  {' · '}
                  {rule.whole_word === 1 ? t('settings.mutedWholeWord') : t('settings.mutedSubstring')}
                </span>
              </div>
              <div className="flex items-center gap-3 shrink-0 pt-0.5">
                <span className="text-xs text-muted tabular-nums">{t(rule.label_id !== null ? 'settings.mutedCountLabel' : 'settings.mutedCount', { count: String(rule.muted_count) })}</span>
                <button
                  type="button"
                  onClick={() => { setEditingId(rule.id); setForm(ruleToForm(rule)); setShowAdd(false) }}
                  className="text-muted hover:text-text transition-colors"
                  aria-label={t('settings.editMutedWord')}
                >
                  <Pencil size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => setDeleteId(rule.id)}
                  className="text-muted hover:text-error transition-colors"
                  aria-label={t('feeds.delete')}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ),
        )}

        {showAdd && (
          <MuteRuleFormRow
            form={form}
            options={options}
            onChange={setForm}
            onSave={handleCreate}
            onCancel={() => { setShowAdd(false); setForm(EMPTY_FORM) }}
          />
        )}
      </div>

      {!showAdd && editingId === null && (
        <button
          type="button"
          onClick={() => { setShowAdd(true); setForm(EMPTY_FORM) }}
          className="mt-3 inline-flex items-center gap-1.5 text-sm text-accent hover:opacity-80 transition-opacity"
        >
          <Plus size={14} />
          {t('settings.addMutedWord')}
        </button>
      )}

      {deleting && (
        <ConfirmDialog
          title={t('feeds.delete')}
          message={t('settings.mutedWordDeleteConfirm', { pattern: deleting.pattern })}
          danger
          confirmLabel={t('feeds.delete')}
          onConfirm={handleDelete}
          onCancel={() => setDeleteId(null)}
        />
      )}
    </section>
  )
}

interface MuteRuleFormRowProps {
  form: RuleForm
  options: ScopeOptions
  onChange: (f: RuleForm) => void
  onSave: () => void
  onCancel: () => void
}

function MuteRuleFormRow({ form, options, onChange, onSave, onCancel }: MuteRuleFormRowProps) {
  const { t } = useI18n()
  const canSave = isFormValid(form)

  return (
    <div className="flex flex-col gap-2 p-3 rounded-lg border border-accent bg-bg-card">
      <input
        type="text"
        aria-label={t('mute.pattern')}
        placeholder={t('mute.pattern')}
        value={form.pattern}
        maxLength={200}
        onChange={(e) => onChange({ ...form, pattern: e.target.value })}
        className="w-full px-2 py-1 text-sm rounded-lg border border-border bg-bg text-text placeholder:text-muted focus:outline-none focus:ring-1 focus:ring-accent"
      />
      <label className="flex items-center gap-2 cursor-pointer">
        <input
          type="checkbox"
          role="switch"
          checked={form.whole_word}
          onChange={(e) => onChange({ ...form, whole_word: e.target.checked })}
          className="rounded accent-accent"
        />
        <span className="text-xs text-text">{t('mute.wholeWords')}</span>
      </label>
      <Select value={form.scope} onValueChange={(v) => onChange({ ...form, scope: v })}>
        <SelectTrigger className="h-7 text-xs min-w-0" aria-label={t('mute.scope')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{t('mute.scopeAll')}</SelectItem>
          {options.feeds.length > 0 && (
            <SelectGroup>
              <SelectLabel className="text-xs text-muted">{t('mute.scopeGroupFeeds')}</SelectLabel>
              {options.feeds.map(f => (
                <SelectItem key={`f${f.id}`} value={`feed:${f.id}`}>{f.name}</SelectItem>
              ))}
            </SelectGroup>
          )}
          {options.categories.length > 0 && (
            <SelectGroup>
              <SelectLabel className="text-xs text-muted">{t('mute.scopeGroupCategories')}</SelectLabel>
              {options.categories.map(c => (
                <SelectItem key={`c${c.id}`} value={`category:${c.id}`}>{c.name}</SelectItem>
              ))}
            </SelectGroup>
          )}
          {options.labels.length > 0 && (
            <SelectGroup>
              <SelectLabel className="text-xs text-muted">{t('mute.scopeGroupLabels')}</SelectLabel>
              {options.labels.map(l => (
                <SelectItem key={`l${l.id}`} value={`label:${l.id}`}>{l.name}</SelectItem>
              ))}
            </SelectGroup>
          )}
        </SelectContent>
      </Select>
      <div className="flex items-center gap-2 self-end">
        <button
          type="button"
          onClick={onSave}
          disabled={!canSave}
          className="p-1.5 rounded-lg text-accent hover:bg-hover disabled:opacity-40 transition-colors"
          aria-label={t('mute.save')}
        >
          <Check size={16} />
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="p-1.5 rounded-lg text-muted hover:bg-hover transition-colors"
          aria-label={t('confirm.cancel')}
        >
          <X size={16} />
        </button>
      </div>
    </div>
  )
}
