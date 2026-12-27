import { memo, useRef, useState } from 'react'
import type { ReplaySummary } from '../schema'
import type { DemoAudio } from '../demoAudio'
import { kindColor } from '../hud/hudShared'
import { Select } from './Select'
import { RangeSlider } from './RangeSlider'
import { useFloatingMenu } from './floating'

/** In-viewer toolbar strip above the canvas (camera mode, FPS menu, trajectory
 * legend, Settings menu, COPY SETPOS / STOP REPLAY). Sits outside the viewer
 * frame, so it lives in ui/. */
export const ReplayTools=memo(function ReplayTools({
  replaySummary,cameraMode,setCameraMode,fpsEnabled,fpsDisplay,fpsStatsRef,
  toggleFpsMonitor,copyFpsLog,audioEnabled,setAudioEnabled,audioEngine,
  masterVolume,setMasterVolume,hudHidden,setHudHidden,xrayEnabled,setXrayEnabled,
  exposure,setExposure,toneMappingMode,setToneMappingMode,sunScale,setSunScale,
  lightmapScale,setLightmapScale,copyPos,setposCommand,copy,busy,stopReplay,
}:{
  replaySummary:ReplaySummary|null
  cameraMode:string
  setCameraMode:(mode:'pov'|'follow'|'tactical'|'free')=>void
  fpsEnabled:boolean
  fpsDisplay:{current:number;average:number}
  fpsStatsRef:{current:{frames:number}}
  toggleFpsMonitor:()=>void
  copyFpsLog:(button:HTMLButtonElement)=>void
  audioEnabled:boolean
  setAudioEnabled:(value:boolean)=>void
  audioEngine:{current:DemoAudio|null}
  masterVolume:number
  setMasterVolume:(value:number)=>void
  hudHidden:boolean
  setHudHidden:(value:boolean)=>void
  xrayEnabled:boolean
  setXrayEnabled:(value:boolean)=>void
  exposure:number
  setExposure:(value:number)=>void
  toneMappingMode:'neutral'|'agx'|'aces'
  setToneMappingMode:(value:'neutral'|'agx'|'aces')=>void
  sunScale:number
  setSunScale:(value:number)=>void
  lightmapScale:number
  setLightmapScale:(value:number)=>void
  copyPos:{x:number;y:number;z:number;pitch:number;yaw:number}|undefined
  setposCommand:string
  copy:(text:string,button?:HTMLButtonElement)=>Promise<void>
  busy:boolean
  stopReplay:()=>void
}){
  const [fpsOpen,setFpsOpen]=useState(false)
  const [settingsOpen,setSettingsOpen]=useState(false)
  const fpsSummaryRef=useRef<HTMLElement|null>(null)
  const fpsPanelRef=useRef<HTMLDivElement|null>(null)
  const settingsSummaryRef=useRef<HTMLElement|null>(null)
  const settingsPanelRef=useRef<HTMLDivElement|null>(null)
  useFloatingMenu(fpsOpen,fpsSummaryRef,fpsPanelRef,{gap:8})
  useFloatingMenu(settingsOpen,settingsSummaryRef,settingsPanelRef,{gap:8,align:'end'})
  return <div className="replay-tools">
    <Select ariaLabel="Camera mode" value={cameraMode} options={[{value:'pov',label:'Player POV'},{value:'follow',label:'Third-Person'},{value:'tactical',label:'Top-Down'},{value:'free',label:'Free camera'}]} onChange={value=>setCameraMode(value as 'pov'|'follow'|'tactical'|'free')} />
    <span className="camera-hint">{cameraMode==='pov'?'Recorded aim':'Free camera to move'}</span>
    {replaySummary&&<details className="fps-menu" onToggle={e=>setFpsOpen(e.currentTarget.open)}><summary ref={fpsSummaryRef}>{fpsEnabled?`FPS ${fpsDisplay.current.toFixed(0)}`:'FPS'}</summary><div ref={fpsPanelRef} className="fps-menu-panel"><strong>Frame rate monitor</strong><span>Live {fpsDisplay.current.toFixed(1)} FPS · Average {fpsDisplay.average.toFixed(1)} FPS</span><button type="button" className={fpsEnabled?'active':''} aria-pressed={fpsEnabled} onClick={toggleFpsMonitor}>{fpsEnabled?'Stop monitoring':'Start monitoring'}</button><button type="button" disabled={!fpsStatsRef.current.frames} onClick={e=>void copyFpsLog(e.currentTarget)}>Copy FPS log</button></div></details>}
    {replaySummary&&<div className="trajectory-legend" aria-label="Grenade trajectory colors"><span><i style={{backgroundColor:kindColor.smoke}}/>Smoke</span><span><i style={{backgroundColor:kindColor.fire}}/>Fire</span><span><i style={{backgroundColor:kindColor.he}}/>HE</span><span><i style={{backgroundColor:kindColor.flash}}/>Flash</span><span><i style={{backgroundColor:kindColor.decoy}}/>Decoy</span></div>}
    {replaySummary&&<details className="fps-menu settings-menu" onToggle={e=>setSettingsOpen(e.currentTarget.open)}><summary ref={settingsSummaryRef}>Settings</summary><div ref={settingsPanelRef} className="fps-menu-panel settings-menu-panel">
      <strong>Audio</strong>
      <button type="button" className={audioEnabled?'active':''} aria-pressed={audioEnabled} title="Play recorded gunfire and grenade sounds in sync with the demo" onClick={()=>{const next=!audioEnabled;setAudioEnabled(next);if(next)void audioEngine.current?.resume().catch(error=>console.warn('[demo-audio] Could not start audio context',error))}}>{audioEnabled?'Sound: On':'Sound: Off'}</button>
      <label className="settings-row" htmlFor="settings-volume"><span>Master volume</span><b>{(masterVolume*100).toFixed(0)}%</b></label>
      <RangeSlider id="settings-volume" min={0} max={1} step={0.01} value={masterVolume} ariaLabel="Master volume" title="Double-click to reset to 100%" formatValue={value=>`${(value*100).toFixed(0)}%`} onChange={setMasterVolume} onDoubleClick={()=>setMasterVolume(1)} />
      <strong>View</strong>
      <button type="button" className={hudHidden?'active':''} aria-pressed={hudHidden} title="Hide the in-viewer HUD" onClick={()=>setHudHidden(!hudHidden)}>Hide HUD (H)</button>
      <button type="button" className={xrayEnabled?'active':''} aria-pressed={xrayEnabled} title="See players through walls" onClick={()=>setXrayEnabled(!xrayEnabled)}>X-Ray (X)</button>
      <label className="settings-row" htmlFor="settings-tonemap"><span>Tone map</span><b>{toneMappingMode==='neutral'?'Neutral':toneMappingMode==='agx'?'AgX':'ACES'}</b></label>
      <Select id="settings-tonemap" ariaLabel="Tone mapping" value={toneMappingMode} options={[{value:'neutral',label:'Neutral'},{value:'agx',label:'AgX'},{value:'aces',label:'ACES'}]} onChange={value=>setToneMappingMode(value as 'neutral'|'agx'|'aces')} />
      <label className="settings-row" htmlFor="settings-exposure"><span>Exposure</span><b>{exposure.toFixed(2)}</b></label>
      <RangeSlider id="settings-exposure" min={0.30} max={1.50} step={0.02} value={exposure} ariaLabel="Exposure" title="Double-click to reset to 0.68" formatValue={value=>value.toFixed(2)} onChange={setExposure} onDoubleClick={()=>setExposure(0.68)} />
      <label className="settings-row" htmlFor="settings-sun"><span>Sun</span><b>{sunScale.toFixed(1)}</b></label>
      <RangeSlider id="settings-sun" min={0.5} max={6.0} step={0.1} value={sunScale} ariaLabel="Sun strength" title="Double-click to reset to 3.0" formatValue={value=>value.toFixed(1)} onChange={setSunScale} onDoubleClick={()=>setSunScale(3.0)} />
      <label className="settings-row" htmlFor="settings-lightmap"><span>Lightmap</span><b>{lightmapScale.toFixed(2)}</b></label>
      <RangeSlider id="settings-lightmap" min={0.5} max={5.0} step={0.05} value={lightmapScale} ariaLabel="Lightmap strength" title="Double-click to reset to 4.0" formatValue={value=>value.toFixed(2)} onChange={setLightmapScale} onDoubleClick={()=>setLightmapScale(4.0)} />
    </div></details>}
    <div className="copy-actions toolbar-copy-actions"><button disabled={!copyPos} data-preview={setposCommand} title="Copies position and view-angle commands: setpos + setang" onClick={e=>copyPos&&void copy(setposCommand,e.currentTarget)}>COPY SETPOS</button>{(replaySummary||busy)&&<button type="button" className="stop-replay-btn" onClick={stopReplay}>{busy?'CANCEL LOAD':'STOP REPLAY'}</button>}</div>
  </div>
})
