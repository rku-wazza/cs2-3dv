// Audio cue builders (Phase 1 split from App.tsx): pure conversions from
// round events to scheduled audio cues / damage markers. The playback step
// in App.tsx schedules them against the demo clock.
import type { Round, GameEvent, Side } from '../schema'
import { gunSoundCue, grenadeSoundCue, footstepCue, jumpCue, landCue, killSoundCue, c4PlantCue, c4PlantedCue, c4BeepSchedule, c4DefuseCue, c4ExplosionCue, weaponSoundevent, handlingCues, type DemoSoundCue } from '../demoAudio'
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
    cues.push(...c4BeepSchedule(plantedEvent.t,detonationT,bombPos,endT))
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
