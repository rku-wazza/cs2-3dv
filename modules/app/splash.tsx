// Boot splash: the small always-on-top window shown while the main app
// prepares its weapon models. Rendered in its own webview window loading
// the same SPA with ?splash=1 (as #splash) — this branch must stay CHEAP:
// no three.js, no demo graph, just the status text driven by Tauri events.
import React from 'react'
import { createRoot } from 'react-dom/client'
import './styles/theme-tokens.css'
import './splash.css'

// The splash is a separate window on the same origin, so it shares the saved
// theme and mode values written by TopBar. Apply them before the first render.
function applySavedTheme() {
  let theme = 'raycast'
  let mode = 'dark'
  try {
    theme = localStorage.getItem('cs2dv-theme') || theme
    const savedMode = localStorage.getItem('cs2dv-mode')
    if (savedMode === 'light' || savedMode === 'dark') mode = savedMode
    else if (theme !== 'raycast') mode = 'light'
  } catch { /* storage is unavailable */ }
  document.documentElement.dataset.theme = theme
  document.documentElement.dataset.mode = mode
}

applySavedTheme()

function Splash() {
  const ref = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    let disposed = false
    void (async () => {
      // The Tauri event API only exists in the desktop runtime; in a plain
      // browser the splash just sits on its starting state (dev-only case).
      try {
        const { listen } = await import('@tauri-apps/api/event')
        const un1 = await listen<{ done: number; total: number; phase?: string }>('vm-preload-progress', ev => {
          if (disposed) return
          const label = ref.current
          if (label) label.textContent = ev.payload.phase === 'build' ? 'Building weapon viewmodels' : 'Preparing weapon models'
        })
        const un2 = await listen('vm-preload-done', () => {
          // The Rust side closes this window; nothing to do here.
        })
        void [un1, un2]
      } catch { /* not in Tauri */ }
    })()
    return () => { disposed = true }
  }, [])
  return (
    <div className="splash">
      <div ref={ref} className="splash-status">Preparing weapon models</div>
    </div>
  )
}

if (location.hash.includes('splash')) {
  createRoot(document.getElementById('root')!).render(<Splash />)
} else {
  void import('./App').then(({ default: App }) => {
    createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)
  })
}
