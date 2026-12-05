// Broadcast killfeed (fade window + world-death/suicide handling).
import { memo, useEffect, useMemo, useRef } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState, KillEvent, Defuse } from '../schema'
import { typeName, kindColor, equipmentIcon, rosterWeapon, rosterGun } from './hudShared'
// ============================== Killfeed ==============================
function KillfeedIcon({file,label}:{file:string;label:string}) { return <img className="killfeed-icon" src={`/icons/cs2/${file}.svg`} alt={label} title={label}/> }
type FeedItem = { kind:'kill'; id:string; t:number; opacity:number; event:KillEvent } | { kind:'disconnect'; id:string; t:number; opacity:number; steamId:string; tick:number }
export const Killfeed=memo(function Killfeed({recentFeed,playerMeta,sideAtTick}: {
  recentFeed:FeedItem[];playerMeta:(id:string|null)=>string;sideAtTick:(steamId:string|null|undefined,tick:number)=>'CT'|'T'|undefined
}) {
  return (
  <div className="killfeed">{recentFeed.map(item=>{
    if(item.kind==='disconnect')return <div key={item.id} data-kill-id={item.id} style={{opacity:item.opacity}}><span style={{'--feed-team-color':sideAtTick(item.steamId,item.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(item.steamId)}</span><b className="killfeed-weapon"><img src="/icons/cs2/disconnect.svg" alt="Disconnected" title="Disconnected"/></b></div>
    const event=item.event
    const worldDeath=event.weapon.toLowerCase()==='world'||!event.attackerSteamId||event.attackerSteamId===event.victimSteamId
    if(worldDeath)return <div key={item.id} data-kill-id={item.id} style={{opacity:item.opacity}}><span style={{'--feed-team-color':sideAtTick(event.victimSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.victimSteamId)}</span><KillfeedIcon file="icon_suicide" label="World death"/></div>
    const weaponIcon=equipmentIcon(event.weapon)
    return <div key={item.id} data-kill-id={item.id} style={{opacity:item.opacity}}>
      {event.revenge&&<KillfeedIcon file="revenge" label="Revenge"/>}{event.dominated&&<KillfeedIcon file="domination" label="Domination"/>}{event.attackerBlind&&<KillfeedIcon file="blind_kill" label="Attacker blinded"/>}
      <span style={{'--feed-team-color':sideAtTick(event.attackerSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.attackerSteamId)}</span>
      {event.assisterSteamId&&event.assisterSteamId!==event.attackerSteamId&&<span className="killfeed-assist"><i>+</i>{event.assistedFlash&&<KillfeedIcon file="flashbang_assist" label="Flash assist"/>}<span style={{'--feed-team-color':sideAtTick(event.assisterSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.assisterSteamId)}</span></span>}
      {weaponIcon&&<b className="killfeed-weapon"><img src={weaponIcon} alt={event.weapon} title={event.weapon}/></b>}
      {event.noScope&&<KillfeedIcon file="noscope" label="No scope"/>}{event.thruSmoke&&<KillfeedIcon file="smoke_kill" label="Smoke kill"/>}{event.penetrated&&<KillfeedIcon file="penetrate" label="Wall penetration"/>}{event.headshot&&<KillfeedIcon file="icon_headshot" label="Headshot"/>}
      <span style={{'--feed-team-color':sideAtTick(event.victimSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.victimSteamId)}</span>
    </div>
  })}</div>
)})

