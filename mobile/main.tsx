import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App, { AppShellContext } from '@/app'
import '@/index.css'
import './mobile.css'
import { flushOfflineQueue } from '@/lib/offlineQueue'
import { MobileShell } from './mobile-shell'

// Reachable at <main-domain>/mobile/ and at the root of a dedicated subdomain.
const onMobilePath = location.pathname.startsWith('/mobile')
const basename = onMobilePath ? '/mobile' : ''

// registerType 'autoUpdate' (skipWaiting + clientsClaim) activates new versions on its own.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('/mobile/sw.js', { scope: onMobilePath ? '/mobile/' : '/' })
    .catch(() => {})
}

window.addEventListener('online', () => flushOfflineQueue().catch(() => {}))
if (navigator.onLine) flushOfflineQueue().catch(() => {})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && navigator.onLine) flushOfflineQueue().catch(() => {})
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppShellContext.Provider value={MobileShell}>
      <App basename={basename} />
    </AppShellContext.Provider>
  </StrictMode>,
)
