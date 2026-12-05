import { memo } from 'react'

/** Page-level top bar (outside the viewer): brand + hidden demo file input. */
export const TopBar=memo(function TopBar({inputRef,onPickFile}:{
  inputRef:{current:HTMLInputElement|null}
  onPickFile:(file:File|undefined)=>void
}){
  return <header className="topbar"><div className="brand"><span className="brand-wordmark">CS2</span><span className="brand-title">Demo Viewer</span></div><input ref={inputRef} type="file" accept=".dem" hidden onChange={e=>{void onPickFile(e.currentTarget.files?.[0]);e.currentTarget.value=''}}/></header>
})
