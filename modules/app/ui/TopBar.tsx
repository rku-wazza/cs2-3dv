import { memo, useEffect, useState } from 'react'
import { ThemeSelect } from './ThemeSelect'
import { THEMES, DEFAULT_THEME_ID, themeColor, type ThemeMode } from '../themes'

const THEME_KEY = 'cs2dv-theme'
const MODE_KEY = 'cs2dv-mode'

function getInitialTheme(): string {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved && THEMES.some(theme => theme.id === saved)) return saved
  } catch { /* storage is unavailable */ }
  return DEFAULT_THEME_ID
}

function getStoredMode(): ThemeMode | null {
  try {
    const saved = localStorage.getItem(MODE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch { /* storage is unavailable */ }
  return null
}

/** Page-level top bar (outside the viewer): brand, mode switch, theme dropdown + hidden demo file input. */
export const TopBar=memo(function TopBar({inputRef,onPickFile}:{
  inputRef:{current:HTMLInputElement|null}
  onPickFile:(file:File|undefined)=>void
}){
  const [theme, setTheme] = useState<string>(getInitialTheme)
  const [preferredMode, setPreferredMode] = useState<ThemeMode|null>(getStoredMode)
  const current = THEMES.find(item => item.id === theme) ?? THEMES[0]
  const mode: ThemeMode = preferredMode && current.modes.includes(preferredMode) ? preferredMode : current.defaultMode
  const canSwitchMode = current.modes.length > 1

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.documentElement.dataset.mode = mode
    try { localStorage.setItem(THEME_KEY, theme) } catch { /* storage is unavailable */ }
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColor(current, mode))
  }, [theme, mode, current])

  useEffect(() => {
    if (!preferredMode) return
    try { localStorage.setItem(MODE_KEY, preferredMode) } catch { /* storage is unavailable */ }
  }, [preferredMode])

  const toggleMode = () => setPreferredMode(mode === 'light' ? 'dark' : 'light')

  return <header className="topbar"><div className="brand"><span className="brand-wordmark">CS2</span><span className="brand-title">Demo Viewer</span></div><input ref={inputRef} type="file" accept=".dem" hidden onChange={e=>{void onPickFile(e.currentTarget.files?.[0]);e.currentTarget.value=''}}/><div className="topbar-actions">{canSwitchMode&&<button type="button" className="mode-switch" data-mode={mode} onClick={toggleMode} title={`Switch to ${mode==='light'?'dark':'light'} mode`} aria-label={`Switch to ${mode==='light'?'dark':'light'} mode`}><svg className="mode-switch-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg className="mode-switch-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20.5 14.1A8.5 8.5 0 1 1 9.9 3.5a6.6 6.6 0 0 0 10.6 10.6Z"/></svg></button>}<div className="theme-field"><span className="theme-swatch" aria-hidden="true"/><ThemeSelect className="theme-select" radioName="cs2dv-theme-segment" ariaLabel="Theme" title={`Theme: ${current.label}`} value={theme} options={THEMES.map(item=>({value:item.id,label:item.label}))} onChange={setTheme}/></div></div></header>
})
