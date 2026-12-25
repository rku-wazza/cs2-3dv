// Broadcast roster sidebar + one roster row (health/armor/kit/bomb/K-D).
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState, KillEvent, Defuse } from '../schema'
import { typeName, kindColor, equipmentIcon, rosterWeapon, rosterGun } from './hudShared'
// =========================== Roster sidebar ===========================
export const RosterSidebar=memo(function RosterSidebar({activeRound,ctRoster,tRoster,renderRosterPlayer}: {
  activeRound:Round|null;ctRoster:HudPlayerState[];tRoster:HudPlayerState[]
  renderRosterPlayer:(p:HudPlayerState,side:'left'|'right',key?:string)=>React.ReactNode
}) {
  return (
  <div className="broadcast-rosters"><div className="roster-side ct-roster"><div className="roster-title">{activeRound?.ctName||'CT'}</div>{ctRoster.map(p=>renderRosterPlayer(p,'left',p.steamId))}</div><div className="roster-side t-roster"><div className="roster-title">{activeRound?.tName||'T'}</div>{tRoster.map(p=>renderRosterPlayer(p,'right',p.steamId))}</div></div>
)})


// ============================ Roster player ============================
export type HudPlayerState = PlayerState & { disconnected?: boolean }
export const RosterPlayer=memo(function RosterPlayer({p,side,kd,hasBomb,activeBlind,time,timeRef,hudPlayerId,playerMeta,onPick}: {
  p:HudPlayerState; side:'left'|'right'; kd:{kills:number;deaths:number}; hasBomb:boolean
  activeBlind:{t:number;duration:number}|undefined; time:number; timeRef:{current:number}; hudPlayerId:string; playerMeta:(id:string|null)=>string
  onPick:(id:string)=>void
}) {
  const health=p.alive?Math.max(0,Math.min(100,p.health)):0
  const gun=rosterGun(p)
  const gunIcon=equipmentIcon(gun)
  const flashOpacity=activeBlind?Math.min(.68,.68*(1-(time-activeBlind.t)/activeBlind.duration)):0
  // Damage flash: when HP drops during playback, the lost slice of the card
  // fill shows red for 0.25 s (timeout inside this row, no parent re-render).
  const [dmg,setDmg]=useState<{from:number;to:number}|null>(null)
  const prevRef=useRef({health,time})
  const dmgRaf=useRef<number|undefined>(undefined)
  const dmgToRef=useRef<number|null>(null)
  const dmgStartRef=useRef(0)
  useEffect(()=>{
    const prev=prevRef.current
    prevRef.current={health,time}
    if(health<prev.health&&health>0&&p.alive&&!p.disconnected&&time>prev.time&&time-prev.time<=0.5){
      // Keep the original pre-damage HP while hits keep landing, so the red
      // band grows in one piece and does not re-trigger on every drop.
      const to=dmgToRef.current??prev.health
      dmgToRef.current=to
      dmgStartRef.current=time
      setDmg({from:health,to})
      // The 0.5 s window runs on PLAYBACK time, not wall clock: a paused
      // frame keeps the band, and it clears 0.5 s of demo time after the last hit.
      if(dmgRaf.current===undefined){
        const tick=()=>{
          const dt=timeRef.current-dmgStartRef.current
          if(dt>=0.5||dt<0){setDmg(null);dmgToRef.current=null;dmgRaf.current=undefined;return}
          dmgRaf.current=requestAnimationFrame(tick)
        }
        dmgRaf.current=requestAnimationFrame(tick)
      }
    }
  },[health,time,p.alive,p.disconnected,timeRef])
  useEffect(()=>()=>{if(dmgRaf.current!==undefined)cancelAnimationFrame(dmgRaf.current)},[])
    return <button type="button" onClick={()=>{if(!p.disconnected){onPick(p.steamId)}}} className={`roster-player ${side} ${p.disconnected?'disconnected':p.alive?'':'dead'} ${flashOpacity>0?'flash-blinded':''} ${p.steamId===hudPlayerId?'selected':''}`} style={{'--health-fill':`${p.disconnected?0:health}%`,'--flash-opacity':flashOpacity} as React.CSSProperties} key={p.steamId}>
      {dmg&&dmg.to>health&&<span className="roster-damage" style={{'--dmg-from':`${dmg.from}%`,'--dmg-to':`${dmg.to}%`} as React.CSSProperties} aria-hidden="true"/>}
      <span className="roster-name-row"><b>{playerMeta(p.steamId)}</b></span>
      <span className="roster-weapon-slot">{!p.disconnected&&p.alive&&gunIcon&&<img className="equipment-weapon-icon" src={gunIcon} alt={gun} title={gun}/>}</span>
      <span className="roster-health">{p.disconnected?<img src="/icons/cs2/disconnect.svg" alt="Disconnected" title="Disconnected"/>:health}</span>
      <span className="roster-kd" aria-label={`${kd.kills} kills, ${kd.deaths} deaths`}>
        {!p.disconnected&&<>
        <img className="roster-kd-icon" src="/icons/cs2/domination.svg" alt="Kills" title="Kills"/><b>{kd.kills}</b>
        <img className="roster-kd-icon" src="/icons/cs2/icon_suicide.svg" alt="Deaths" title="Deaths"/><b>{kd.deaths}</b>
        </>}
      </span>
      <span className="roster-money">{!p.disconnected&&`$${Math.max(0,p.money).toLocaleString('en-US')}`}</span>
      <span className="roster-utility-slot">{p.alive&&(p.grenades??[]).map((g,i)=>{const src=equipmentIcon(g);return src?<img key={`${g}-${i}`} src={src} alt={g} title={g}/>:null})}</span>
      <span className="roster-armor-icon-slot">{p.alive&&p.armor>0&&<img className="roster-armor-icon" src={p.helmet?'/icons/cs2/armor_helmet.svg':'/icons/cs2/armor.svg'} alt={p.helmet?'Kevlar and helmet':'Kevlar'} title={p.helmet?'Kevlar and helmet':'Kevlar'}/>}</span>
      <span className="roster-kit-slot">{side==='left'&&p.alive&&p.defuser&&<img src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}</span>
      <span className="roster-bomb-slot">{side==='right'&&p.alive&&hasBomb&&<img src="/icons/cs2/c4.svg" alt="Bomb" title="Bomb"/>}</span>
    </button>
})
