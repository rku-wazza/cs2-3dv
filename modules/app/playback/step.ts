// Playback step: the per-render-frame demo clock advance, driven by the
// scene engine's single rAF loop (no rAF scheduling of its own). Handles:
// time stepping + end-of-round stop, seek detection (cue re-seek), the
// spatial-audio listener + cue/damage dispatch, the POV death-follow
// switch, the imperative transport tick, and the HUD-signature gated
// React re-render.
import type { Round, ReplaySummary, KillEvent, GameEvent, PlayerConnectionEvent } from '../schema'
import type { DemoAudio, DemoSoundCue, ListenerPose } from '../demoAudio'
import type { SceneApi } from '../scene/engine'
import { audioDir } from '../scene/engine'
import { samplePlayersInto } from '../scene/worldObjects'
import { hudTickSignature } from '../hud/hudTickSignature'
import { initCueCursor, reseekCueCursor, dispatchDueCues, computeAudioListener, type CueCursor, type DamageMarkersRef } from '../audio/cues'
import { applyPropBreaks, resetPropBreaks } from '../scene/mapProps'

// Live playback tick store: during playback the transport (seek slider +
// timecode) follows the clock through emitPlaybackTime with no React re-render.
const playbackTickListeners = new Set<(t: number) => void>()
export function emitPlaybackTime(t: number) { for (const l of playbackTickListeners) l(t) }
export function onPlaybackTick(listener: (t: number) => void) { playbackTickListeners.add(listener); return () => playbackTickListeners.delete(listener) }

export type PlaybackStepDeps = {
  activeRound: Round
  replaySummary: ReplaySummary | null
  followId: string
  cameraMode: string
  speed: number
  audioEnabled: boolean
  soundCues: DemoSoundCue[]
  damageEffects: Extract<GameEvent, { type: 'damage' }>[]
  end: number
  decisionTime: number
  freezeDuration: number
  roundKillTimes: number[]
  povEventIndex: Map<string, GameEvent[]>
  connectionHistory: Map<string, PlayerConnectionEvent[]>
  selectedThrowerSteamId: string
  timeRef: { current: number }
  playbackStepRef: { current: ((now: number) => void) | null }
  audioEngine: { current: DemoAudio | null }
  sceneApi: { current: SceneApi | null }
  damageMarkersRef: DamageMarkersRef
  hudSigRef: { current: string }
  emitPlaybackTime: (t: number) => void
  setTime: (t: number) => void
  setPlaying: (playing: boolean) => void
  setFollowId: (id: string) => void
  setCameraMode: (mode: 'pov' | 'free' | 'tactical') => void
}

// Scratch for the HUD-signature player sampling (module-level, zero alloc).
const hudSigPlayers: import('../schema').PlayerState[] = []
const hudSigPoses = new Map<string, import('../schema').PlayerMotion>()

/** Build the step closure; App's effect installs it on playbackStepRef. */
export function createPlaybackStep(deps: PlaybackStepDeps): (now: number) => void {
  const { activeRound,replaySummary,followId,cameraMode,speed,audioEnabled,soundCues,damageEffects,end,
    decisionTime,freezeDuration,roundKillTimes,povEventIndex,connectionHistory,
    timeRef,audioEngine,sceneApi,damageMarkersRef,hudSigRef,emitPlaybackTime,
    setTime,setPlaying,setFollowId,setCameraMode } = deps
  const hudPlayerId=followId||deps.selectedThrowerSteamId
  hudSigRef.current='' // force one render on (re)install so stale sigs never pin a stale HUD
  let last=performance.now(),uiTick=0
  const cursor=initCueCursor(soundCues,damageEffects,timeRef.current)
  // Breakable prop state. `undefined` = not resolved yet; NEVER null, because
  // the props group loads asynchronously with the map. Nulling it here used to
  // race the load and make the first step() skip applyPropBreaks forever.
  let propsGroup: import('three').Object3D | undefined
  console.log(`[prop-breaks] round ${activeRound.number ?? '?'}: ${activeRound.propBreaks?.length ?? 0} break events`)
  const watchedDeaths=cameraMode==='pov'&&followId?activeRound.events.filter((event):event is KillEvent=>event.type==='kill'&&event.victimSteamId===followId&&!!event.attackerSteamId).sort((a,b)=>a.t-b.t):[]
  let deathIndex=watchedDeaths.findIndex(event=>event.t>timeRef.current)
  if(deathIndex<0)deathIndex=watchedDeaths.length
  const step=(now:number)=>{
    const dt=Math.max(0,(now-last)/1000);last=now
    const current=timeRef.current,next=current+dt*speed
    if(next>=end){timeRef.current=end;setTime(end);setPlaying(false);return}
    const soughtBackward=current<cursor.lastPlaybackTime-.05
    const soughtForward=current-cursor.lastPlaybackTime>dt*speed+.15
    // Resolve the props group lazily: the map (and its <map-props> overlay)
    // may still be loading on the first frames. Once found, restore its
    // break state before applying this round's break timeline.
    if(!propsGroup&&sceneApi.current){
      const found=sceneApi.current.scene.getObjectByName('map-props')
      if(found){propsGroup=found;resetPropBreaks(propsGroup)}
    }
    if(soughtBackward||soughtForward){
      reseekCueCursor(cursor,soundCues,damageEffects,current,damageMarkersRef.current)
      if(propsGroup)resetPropBreaks(propsGroup)
    }
    else if(audioEnabled){
      const listener=computeAudioListener(cameraMode,followId,activeRound,current,sceneApi,audioDir)
      dispatchDueCues(cursor,soundCues,damageEffects,audioEngine,listener,current,next,audioEnabled,sceneApi.current,damageMarkersRef.current)
    }
    cursor.lastPlaybackTime=next
    while(deathIndex<watchedDeaths.length&&watchedDeaths[deathIndex].t<=current)deathIndex++
    const death=watchedDeaths[deathIndex]
    if(death&&death.t<=next){
      deathIndex++
      const killerId=death.attackerSteamId!
      window.setTimeout(()=>{if(timeRef.current>=death.t&&cameraMode==='pov'&&followId===death.victimSteamId){setFollowId(killerId);setCameraMode('pov')}},1000)
    }
    timeRef.current=next
    if(propsGroup)applyPropBreaks(propsGroup,activeRound.propBreaks,next)
    // Transport first: the seek slider + timecode follow every rendered
    // frame through the imperative tick store — no React re-render.
    emitPlaybackTime(next)
    // React re-render only when the discrete HUD signature changed
    // (roster values, clock text, bomb/defuse bars, killfeed, POV scope
    // and flash overlays, radar trails). A quiet stretch of gameplay —
    // running, holding an angle — never touches the React tree now.
    if(now-uiTick>=83){
      uiTick=now
      const sig=hudTickSignature(activeRound,next,samplePlayersInto(activeRound,next,hudSigPlayers,hudSigPoses),{
        hudPlayerId,cameraMode,demoTickRate:replaySummary?.demoTickRate??64,freezeDuration,decisionTime,
        killTimes:roundKillTimes,povEvents:povEventIndex.get(hudPlayerId),connectionHistory,
      })
      if(sig!==hudSigRef.current){hudSigRef.current=sig;setTime(next)}
    }
  }
  return step
}
