// Audio cue builders (Phase 1 split from App.tsx): pure conversions from
// round events to scheduled audio cues / damage markers. The playback step
// in App.tsx schedules them against the demo clock.
import type { Round, GameEvent, Side } from '../schema'
import { gunSoundCue, grenadeSoundCue, footstepCue, jumpCue, landCue, killSoundCue, c4PlantCue, c4PlantedCue, c4BeepSchedule, c4DefuseCue, c4ExplosionCue, weaponSoundevent, handlingCues, type DemoSoundCue, type DemoAudio, type ListenerPose } from '../demoAudio'
import { WEAPON_VIEWMODELS } from '../viewmodel'

type SoundCue = DemoSoundCue

export function buildSoundCues(activeRound: Round | undefined, followId: string, cameraMode: string, surfacesRev: number): SoundCue[] {
  if(!activeRound)return []
  // Side per player is constant within a round (halftime swaps happen
  // between rounds); the surface footstep soundevents are per team.
  const sides=new Map<string,Side>()
  for(const f of activeRound.frames){for(const p of f.players){if(!sides.has(p.steamId))sides.set(p.steamId,p.side)}}
  const cues=activeRound.events.flatMap(event=>{
    if(event.type==='shot'){
      const cue=gunSoundCue(event.t,event.weapon,{x:event.x,y:event.y,z:event.z},event.steamId,event.item)
      if(!cue)return []
      // 1:1 SoS path: the weapon's fire soundevent (SPECIAL1 when silenced,
      // SINGLE otherwise); the tick seeds the deterministic variant pick.
      return [{...cue,soundevent:weaponSoundevent(event.weapon,event.item),seed:event.tick}]
    }
    if(event.type==='kill'){
      // Headshot dink + death grunt straight from the game's feedback
      // soundevents; the involved players hear the attacker-feedback mix
      // when spectated in POV.
      const position={x:event.x,y:event.y,z:event.z}
      const local=cameraMode==='pov'&&((!!event.attackerSteamId&&event.attackerSteamId===followId)||event.victimSteamId===followId)
      return killSoundCue(event.t,event.headshot,position,local,event.attackerSteamId??event.victimSteamId??undefined)
    }
    if(event.type==='grenade'){
      const cue=grenadeSoundCue(event.t,event.kind,'detonate',{x:event.x,y:event.y,z:event.z})
      return cue?[cue]:[]
    }
    if(event.type==='jump'){
      const position={x:event.x,y:event.y,z:event.z}
      const local=!!event.steamId&&event.steamId===followId
      // Placeholder clips (footstep takes) until proper jump/land assets are
      // added; the followed player hears their own takeoff/landing quieter.
      const cue=event.land
        ?landCue(event.t,position,event.steamId,local?1.5:undefined)
        :jumpCue(event.t,position,event.steamId,local?0.9:undefined)
      return [cue]
    }
    if(event.type==='footstep'){
      const position={x:event.x,y:event.y,z:event.z}
      const side=event.steamId?sides.get(event.steamId):undefined
      if(event.steamId&&event.steamId===followId){
        // In the game you hear your own footsteps, just quieter than other
        // players' — play the followed player's steps as a quieter self sound.
        return [footstepCue(event.t,position,event.steamId,1.8,side)]
      }
      return [footstepCue(event.t,position,event.steamId,undefined,side)]
    }
    if(event.type==='equip'){
      const local=!!event.steamId&&event.steamId===followId
      // In POV the followed player's draw foley comes from the .vnmclip
      // CNmSoundEvents (frame-perfect) — skip the legacy hardcoded draw so
      // it doesn't double-play. Remote players keep the legacy cue.
      if(cameraMode==='pov'&&local&&event.weapon&&WEAPON_VIEWMODELS[event.weapon])return []
      const position={x:event.x,y:event.y,z:event.z}
      // Remote draws without a usable position cannot be placed in the world.
      if(!local&&(position.x===0&&position.y===0&&position.z===0))return []
      // Sequence-capable: USP-S plays the real slide rack, AK-47 foley +
      // charging handle; everything else falls back to the single clip.
      return handlingCues(event.t,'equip',event.weapon,event.steamId,local?undefined:position,local)
    }
    if(event.type==='reload'){
      const local=!!event.steamId&&event.steamId===followId
      // Same POV dedupe for reload: the reload clip's Clipin/Clipout/
      // BoltPull events carry the real choreography now.
      if(cameraMode==='pov'&&local&&event.weapon&&WEAPON_VIEWMODELS[event.weapon])return []
      const position={x:event.x,y:event.y,z:event.z}
      if(!local&&(position.x===0&&position.y===0&&position.z===0))return []
      // Sequence-capable: AK-47 mag-out -> mag-in -> bolt pull; USP-S clip
      // out -> clip in; everything else falls back to the single clip.
      return handlingCues(event.t,'reload',event.weapon,event.steamId,local?undefined:position,local)
    }
    if(event.type==='pickup'){
      // Bought/drawn weapons already play their draw via item_equip within a
      // moment; only play a pickup foley when no matching equip follows closely.
      const hasEquipNearby=activeRound.events.some(other=>
        other.type==='equip'
        &&other.steamId===event.steamId
        &&other.weapon===event.weapon
        &&other.t>=event.t
        &&other.t-event.t<0.3)
      if(hasEquipNearby)return []
      const local=!!event.steamId&&event.steamId===followId
      const position={x:event.x,y:event.y,z:event.z}
      if(!local&&(position.x===0&&position.y===0&&position.z===0))return []
return handlingCues(event.t,'pickup',event.weapon,event.steamId,local?undefined:position,local)
    }
    return []
  })
  for(const path of activeRound.grenadePaths){
    const release=path.points[0]
    if(!release||!path.throw)continue
    const cue=grenadeSoundCue(release.t,path.kind,'throw',path.throw,path.throwerSteamId??undefined)
    if(cue)cues.push(cue)
  }
  // C4 audio: the demo carries no beep events (event-scan verified), so
  // the beep schedule is synthesized from the plant -> detonation delta
  // (that delta IS the bomb's timer), with the game's own _10sec fast
  // beeps for the final 10 seconds.
  const plantedEvent=activeRound.events.find(e=>e.type==='bomb_planted')
  const defusedEvent=activeRound.events.find(e=>e.type==='bomb_defused')
  const explodedEvent=activeRound.events.find(e=>e.type==='bomb_exploded')
  // The plant foley (c4.plant + keypad) belongs to the plant MOTION, not to
  // the planted confirmation: schedule it at the non-aborted
  // bomb_beginplant and drop the whole sequence when an abort lands
  // before the bomb actually plants.
  const plantStart=plantedEvent
    ?activeRound.events.filter(e=>e.type==='plant_start'&&!e.abort&&e.t<plantedEvent.t).at(-1)
    :undefined
  const plantAborted=plantStart&&plantedEvent
    ?activeRound.events.some(e=>e.type==='plant_start'&&e.abort&&e.t>plantStart.t&&e.t<plantedEvent.t)
    :false
  const plantedKey=plantedEvent?activeRound.bomb.find(k=>k.state==='planted'&&k.x!=null):undefined
  if(plantedEvent&&plantedKey&&plantedKey.x!=null&&plantedKey.y!=null){
    const bombPos={x:plantedKey.x,y:plantedKey.y,z:plantedKey.z??0}
    // The 2026 demos (mir.dem) never emit bomb_exploded; the bomb keyframe
    // switching to 'gone' at detonation is the fallback timestamp.
    const goneT=activeRound.bomb.find(k=>k.state==='gone'&&k.t>plantedEvent.t)?.t
    const endT=explodedEvent?explodedEvent.t:(defusedEvent?defusedEvent.t:(goneT??plantedEvent.t+40))
    if(plantStart&&!plantAborted){
      // POV on the planter: their own plant_c4 viewmodel animation already
      // plays the keypad + initiate through anim-events.json, so the world
      // cue keeps only c4.plant (no double foley).
      const planterId=plantStart.type==='plant_start'?plantStart.steamId:undefined
      const localPlanter=cameraMode==='pov'&&!!planterId&&planterId===followId
      cues.push(...c4PlantCue(plantStart.t,bombPos,localPlanter))
    }else{
      // Older demos without a usable plant_start: the same anim-event
      // rhythm anchored at the arm time (best available alignment).
      cues.push(...c4PlantCue(plantedEvent.t,bombPos))
    }
    // The plant itself is confirmed by c4.plantquiet at the bomb_planted
    // stamp (authored vol 0.4, flat to ~85u → 0 at ~299u) — the planter's
    // POV viewmodel only carries the arm/keypad tracks, so this is the
    // audible "bomb is planted" foley for everyone at the site.
    cues.push(c4PlantedCue(plantedEvent.t,bombPos))
    // The beep/acceleration curve and the 10s/2s milestones key off the
    // REAL bomb timer — planted+40s, or a proven earlier explosion. A
    // defused round's 'gone' keyframe is the DEFUSER picking the bomb up at
    // the defuse time, NOT the timer expiring: keying the curve off it made
    // beeps accelerate toward the defuse and fire the 10s/2s stings even
    // with e.g. 25s still on the clock. `endT` stays the round-end cutoff —
    // a defuse stops the schedule without accelerating toward itself.
    const detonationT=explodedEvent?.t??(defusedEvent?plantedEvent.t+40:(goneT??plantedEvent.t+40))
    // Bombsite from CPlantedC4.m_nBombSite (0 = A, 1 = B): picks the beep take.
    cues.push(...c4BeepSchedule(plantedEvent.t,detonationT,bombPos,endT,plantedKey.site))
    // Detonation still plays when bomb_exploded is absent (2026 demos):
    // fall back to the 'gone' keyframe, but not when the round was defused.
    const explodeT=explodedEvent?.t??(!defusedEvent?goneT:undefined)
    if(explodeT!==undefined)cues.push(...c4ExplosionCue(explodeT,bombPos))
    for(const defuse of activeRound.defuses){
      if(defuse.startT>endT)continue
      cues.push(c4DefuseCue(defuse.startT,bombPos,false))
      if(defuse.defused)cues.push(c4DefuseCue(defuse.endT,bombPos,true))
    }
  }
  return cues.sort((a,b)=>a.t-b.t)
}

export function buildDamageEffects(activeRound: Round | undefined): Extract<GameEvent, { type: 'damage' }>[] {
  if(!activeRound)return []
  return activeRound.events.filter((event):event is Extract<GameEvent,{type:'damage'}>=>
    event.type==='damage'&&(event.amount??0)>0&&!!event.victim)
}

// ============================================================================
// Damage markers + playback-step audio dispatch (moved from App.tsx).
// ============================================================================

import * as THREE from 'three'
import type { SceneApi } from '../scene/engine'
import type { PlayerState, PlayerMotion } from '../schema'
import { samplePlayersInto } from '../scene/worldObjects'

export type DamageMarker = { sprite: THREE.Sprite; mesh: THREE.Mesh; until: number }
export type DamageMarkersRef = { current: DamageMarker[] }


/** Floating "−HP" sprite on the victim's model when the playhead crosses a
 *  damage event. Sprite parents to the victim's mesh; lifetime 1.1 s. */
export function spawnDamageMarker(api: SceneApi | null | undefined, markers: DamageMarker[], event: Extract<GameEvent, { type: 'damage' }>) {
  const mesh=api?.playerMeshes.get(event.victim!)
  if(!api||!mesh)return
  const text=`-${event.amount}`
  const font='700 64px Arial, sans-serif'
  const canvas=document.createElement('canvas');canvas.width=180;canvas.height=90
  const ctx=canvas.getContext('2d')!
  ctx.textAlign='center';ctx.textBaseline='middle';ctx.font=font
  ctx.shadowColor='rgba(0,0,0,0.9)';ctx.shadowBlur=8
  ctx.fillStyle=event.noScope?'#ffd257':'#ff5a5a'
  ctx.fillText(text,90,45)
  const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,transparent:true,depthTest:false,depthWrite:false}))
  sprite.scale.set(0.06,0.03,1);sprite.position.set(0,42,0);sprite.renderOrder=12
  mesh.add(sprite)
  markers.push({sprite,mesh,until:performance.now()+1100})
}

export function pruneDamageMarkers(markers: DamageMarker[], now:number) {
  for(let i=markers.length-1;i>=0;i--){
    const m=markers[i]
    if(now<m.until)continue
    m.mesh.remove(m.sprite);m.sprite.material.map?.dispose();m.sprite.material.dispose()
    markers.splice(i,1)
  }
}

export function clearDamageMarkers(markers: DamageMarker[]) {
  for(const m of markers){m.mesh.remove(m.sprite);m.sprite.material.map?.dispose();m.sprite.material.dispose()}
  markers.length=0
}

// Listener scratch (module-level, zero-alloc per frame like the scene's).
const listenerPlayerScratch: PlayerState[] = []
const listenerPoseScratch = new Map<string, PlayerMotion>()

export type AudioListener = ListenerPose

/** Listener ear for spatial pan + wall occlusion. POV: the followed player's
 *  eye (+64u above their feet z). Other camera modes: the camera pose
 *  converted back to CS2 space (x, -z, y) so audio stays anchored to what
 *  the viewer sees, with yaw from the camera forward. */
export function computeAudioListener(
  cameraMode: string, followId: string, activeRound: Round | undefined, t: number,
  sceneApi: { current: { camera: THREE.PerspectiveCamera } | null }, audioDir: THREE.Vector3,
): AudioListener | undefined {
  if(cameraMode==='pov'){
    const listenerState=samplePlayersInto(activeRound,t,listenerPlayerScratch,listenerPoseScratch).find(player=>player.steamId===followId)
    return listenerState?{x:listenerState.x,y:listenerState.y,yaw:listenerState.yaw,z:listenerState.z+64-18*(listenerState.duck??0)}:undefined
  }
  const cam=sceneApi.current?.camera
  if(cam){
    cam.getWorldDirection(audioDir)
    return {x:cam.position.x,y:-cam.position.z,z:cam.position.y,yaw:Math.atan2(-audioDir.z,audioDir.x)*180/Math.PI}
  }
  return undefined
}

/** Mutable cue/damage cursor state for the playback step (indexes survive
 *  across frames and are re-seeked on backward/forward jumps). */
export type CueCursor = { cueIndex:number; effectIndex:number; lastPlaybackTime:number }

export function initCueCursor(soundCues: SoundCue[], damageEffects: Extract<GameEvent,{type:'damage'}>[], t:number): CueCursor {
  let cueIndex=soundCues.findIndex(cue=>cue.t>t);if(cueIndex<0)cueIndex=soundCues.length
  let effectIndex=damageEffects.findIndex(event=>event.t>t);if(effectIndex<0)effectIndex=damageEffects.length
  return {cueIndex,effectIndex,lastPlaybackTime:t}
}

export function reseekCueCursor(cursor: CueCursor, soundCues: SoundCue[], damageEffects: Extract<GameEvent,{type:'damage'}>[], current:number, markers: DamageMarker[]) {
  let cueIndex=soundCues.findIndex(cue=>cue.t>current);if(cueIndex<0)cueIndex=soundCues.length
  let effectIndex=damageEffects.findIndex(event=>event.t>current);if(effectIndex<0)effectIndex=damageEffects.length
  cursor.cueIndex=cueIndex;cursor.effectIndex=effectIndex
  clearDamageMarkers(markers)
}

/** Play every cue whose time falls in (current, next] and spawn the damage
 *  markers the playhead just crossed. Returns the advanced cursor. */
export function dispatchDueCues(
  cursor: CueCursor, soundCues: SoundCue[], damageEffects: Extract<GameEvent,{type:'damage'}>[],
  audioEngine: { current: DemoAudio | null }, listener: ListenerPose | undefined,
  current:number, next:number, audioEnabled: boolean,
  api: SceneApi | null | undefined, markers: DamageMarker[],
) {
  while(cursor.cueIndex<soundCues.length&&soundCues[cursor.cueIndex].t<=next){
    if(soundCues[cursor.cueIndex].t>current)void audioEngine.current?.play(soundCues[cursor.cueIndex],listener)?.catch?.((err:unknown)=>console.warn('[demo-audio] cue failed',err))
    cursor.cueIndex++
  }
  while(cursor.effectIndex<damageEffects.length&&damageEffects[cursor.effectIndex].t<=next){
    const event=damageEffects[cursor.effectIndex]
    if(event.t>current)spawnDamageMarker(api,markers,event)
    cursor.effectIndex++
  }
  pruneDamageMarkers(markers,performance.now())
  void audioEnabled
}
