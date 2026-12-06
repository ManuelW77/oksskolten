import { useEffect, useState } from 'react'
import useSWR from 'swr'
import { fetcher } from '@/lib/fetcher'
import { useI18n } from '@/lib/i18n'
import { inboxUnreadTotal } from '@/lib/unreadCounts'
import type { FeedWithCounts } from '../shared/types'

/** Same polling as the sidebar, so SWR shares one request. */
const FEEDS_POLL = { refreshInterval: 60_000, revalidateOnFocus: true }
const DISMISS_KEY = 'mobile-badge-prompt-dismissed'

const badgeSupported = typeof navigator !== 'undefined' && 'setAppBadge' in navigator

/**
 * Keeps the home-screen icon badge equal to the Inbox unread count.
 * The badge only updates while the app is open or in the background; there is
 * no push, so a closed app keeps its last number until it is opened again.
 */
export function useAppBadge(): void {
  const { data } = useSWR<{ feeds: FeedWithCounts[] }>('/api/feeds', fetcher, FEEDS_POLL)

  useEffect(() => {
    if (!badgeSupported || !data) return
    const count = inboxUnreadTotal(data.feeds)
    const update = count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()
    update.catch(() => {})
  }, [data])
}

function isStandalone(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

/**
 * iOS only shows the badge once notifications are allowed, and asking needs a
 * tap. Shown once in the installed app until enabled or dismissed.
 */
export function AppBadgePrompt() {
  const { t } = useI18n()
  const [visible, setVisible] = useState(() =>
    badgeSupported
    && 'Notification' in window
    && Notification.permission === 'default'
    && isStandalone()
    && localStorage.getItem(DISMISS_KEY) !== '1',
  )

  if (!visible) return null

  const close = () => {
    localStorage.setItem(DISMISS_KEY, '1')
    setVisible(false)
  }

  return (
    <div className="mobile-badge-prompt" role="dialog" aria-live="polite">
      <span>{t('mobile.badgePrompt')}</span>
      <div className="mobile-badge-prompt-actions">
        <button type="button" onClick={close}>{t('mobile.badgeDismiss')}</button>
        <button
          type="button"
          className="primary"
          onClick={() => { void Notification.requestPermission().finally(close) }}
        >
          {t('mobile.badgeEnable')}
        </button>
      </div>
    </div>
  )
}
