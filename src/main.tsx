import { useLayoutEffect, useSyncExternalStore } from 'react'
import { getLanguage, t } from './locale'
import { initializePreferences, refreshPreferences, subscribePreferences } from './client-preferences'
import { createRoot } from 'react-dom/client'
import './style.css'
import './media.css'
import './file-preview.css'
import App from './App'
import './studio.css'
import './canvas-mobile.css'

const root = createRoot(document.getElementById('root')!)
function LocalizedApp() {
  const language = useSyncExternalStore(subscribePreferences, getLanguage)
  useLayoutEffect(() => { document.documentElement.lang = language }, [language])
  return <App />
}

async function start() {
  try {
    await initializePreferences()
  } catch (error) {
    root.render(<div role="alert">{(error as Error).message} <button onClick={() => void start()}>{t('重新连接', 'Reconnect')}</button></div>)
    return
  }
  root.render(<LocalizedApp />)
  let refreshing = false
  const refresh = async () => {
    if (document.hidden || refreshing) return
    refreshing = true
    try { await refreshPreferences() } catch { /* Retry on the next refresh. */ }
    finally { refreshing = false }
  }
  window.addEventListener('focus', refresh)
  document.addEventListener('visibilitychange', refresh)
  window.setInterval(refresh, 5000)
}
void start()
