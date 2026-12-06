import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Inbox, Rss, Search, MessagesSquare, Settings } from 'lucide-react'
import type { AppShellProps } from '@/app'
import { getPageType } from '@/app'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { SearchDialog } from '@/components/ui/search-dialog'
import { useAppBadge, AppBadgePrompt } from './app-badge'

interface Tab {
  id: string
  label: MessageKey
  icon: typeof Inbox
  /** Path prefix that marks this tab as active */
  match?: string
  to?: string
}

const TABS: Tab[] = [
  { id: 'inbox', label: 'feeds.inbox', icon: Inbox, match: '/inbox', to: '/inbox' },
  { id: 'feeds', label: 'feeds.title', icon: Rss },
  { id: 'search', label: 'search.title', icon: Search },
  { id: 'chat', label: 'chat.title', icon: MessagesSquare, match: '/chat', to: '/chat' },
  { id: 'settings', label: 'settings.title', icon: Settings, match: '/settings', to: '/settings' },
]

/**
 * Phone chrome around the shared routes: bottom tab bar on list screens.
 * Article detail and open chat conversations are full height (back button in
 * the shared header), so the bar is hidden there.
 */
export function MobileShell({ children, openFeeds }: AppShellProps) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const [searchOpen, setSearchOpen] = useState(false)
  useAppBadge()

  const showTabs = getPageType(pathname) === 'list' && !/^\/chat\/.+/.test(pathname)

  const onTab = (tab: Tab) => {
    if (tab.id === 'feeds') openFeeds()
    else if (tab.id === 'search') setSearchOpen(true)
    else if (tab.to) void navigate(tab.to)
  }

  return (
    <>
      {children}
      {showTabs && (
        <>
          <div className="mobile-tabbar-spacer" />
          <nav className="mobile-tabbar" aria-label="Main">
            {TABS.map(tab => {
              const Icon = tab.icon
              const active = tab.match ? pathname.startsWith(tab.match) : false
              return (
                <button
                  key={tab.id}
                  type="button"
                  className="mobile-tab"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => onTab(tab)}
                >
                  <Icon size={22} strokeWidth={active ? 2.25 : 1.75} />
                  <span>{t(tab.label)}</span>
                </button>
              )
            })}
          </nav>
        </>
      )}
      {showTabs && <AppBadgePrompt />}
      {searchOpen && <SearchDialog onClose={() => setSearchOpen(false)} />}
    </>
  )
}
