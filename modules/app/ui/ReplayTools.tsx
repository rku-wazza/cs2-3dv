import { memo } from 'react'
import type { ReplaySummary } from '../schema'
import type { DemoAudio } from '../demoAudio'
import { kindColor } from '../hud/hudShared'

/** In-viewer toolbar strip above the canvas (camera mode, FPS menu, trajectory
 * legend, audio toggle + master volume, COPY SETPOS / STOP REPLAY). Sits
 * outside the viewer frame, so it lives in ui/. */
export const ReplayTools=memo(function ReplayTools({
  replaySummary,cameraMode,setCameraMode,fpsEnabled,fpsDisplay,fpsStatsRef,
  toggleFpsMonitor,copyFpsLog,audioEnabled,setAudioEnabled,audioEngine,
  masterVolume,setMasterVolume,copyPos,setposCommand,copy,busy,stopReplay,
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
  copyPos:{x:number;y:number;z:number;pitch:number;yaw:number}|undefined
  setposCommand:string
  copy:(text:string,button?:HTMLButtonElement)=>Promise<void>
  busy:boolean
  stopReplay:()=>void
}){
  return <div className="replay-tools">
    <select aria-label="Camera mode" value={cameraMode} onChange={e=>setCameraMode(e.target.value as 'pov'|'follow'|'tactical'|'free')}><option value="pov">Player POV</option><option value="follow">Third-Person</option><option value="tactical">Top-Down</option><option value="free">Free camera</option></select>
    <span className="camera-hint">{cameraMode==='pov'?'Recorded aim':'Free camera to move'}</span>
    {replaySummary&&<details className="fps-menu"><summary>{fpsEnabled?`FPS ${fpsDisplay.current.toFixed(0)}`:'FPS'}</summary><div className="fps-menu-panel"><strong>Frame rate monitor</strong><span>Live {fpsDisplay.current.toFixed(1)} FPS · Average {fpsDisplay.average.toFixed(1)} FPS</span><button type="button" className={fpsEnabled?'active':''} aria-pressed={fpsEnabled} onClick={toggleFpsMonitor}>{fpsEnabled?'Stop monitoring':'Start monitoring'}</button><button type="button" disabled={!fpsStatsRef.current.frames} onClick={e=>void copyFpsLog(e.currentTarget)}>Copy FPS log</button></div></details>}
    {replaySummary&&<div className="trajectory-legend" aria-label="Grenade trajectory colors"><span><i style={{backgroundColor:kindColor.smoke}}/>Smoke</span><span><i style={{backgroundColor:kindColor.fire}}/>Fire</span><span><i style={{backgroundColor:kindColor.he}}/>HE</span><span><i style={{backgroundColor:kindColor.flash}}/>Flash</span><span><i style={{backgroundColor:kindColor.decoy}}/>Decoy</span></div>}
    {replaySummary&&<button type="button" className={`sound-toggle${audioEnabled?' active':''}`} aria-pressed={audioEnabled} title="Play recorded gunfire and grenade sounds in sync with the demo" onClick={()=>{const next=!audioEnabled;setAudioEnabled(next);if(next)void audioEngine.current?.resume().catch(error=>console.warn('[demo-audio] Could not start audio context',error))}}>{audioEnabled?'SOUND ON':'SOUND OFF'}</button>}
    {replaySummary&&<input type="range" className="master-volume" min={0} max={1} step={0.01} value={masterVolume} aria-label="Master volume" title={`Master volume: ${(masterVolume*100).toFixed(0)}%`} style={{accentColor:'#52ddbc',width:90}} onChange={event=>setMasterVolume(Number(event.target.value))} onDoubleClick={()=>setMasterVolume(1)} />}
    <div className="copy-actions toolbar-copy-actions"><button disabled={!copyPos} data-preview={setposCommand} title="Copies position and view-angle commands: setpos + setang" onClick={e=>copyPos&&void copy(setposCommand,e.currentTarget)}>COPY SETPOS</button>{(replaySummary||busy)&&<button type="button" className="stop-replay-btn" onClick={stopReplay}>{busy?'CANCEL LOAD':'STOP REPLAY'}</button>}</div>
  </div>
})
