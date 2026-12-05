// Broadcast roster sidebar + one roster row (health/armor/kit/bomb/K-D).
import { memo, useEffect, useMemo, useRef } from 'react'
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
export const RosterPlayer=memo(function RosterPlayer({p,side,kd,hasBomb,activeBlind,time,hudPlayerId,playerMeta,onPick}: {
  p:HudPlayerState; side:'left'|'right'; kd:{kills:number;deaths:number}; hasBomb:boolean
  activeBlind:{t:number;duration:number}|undefined; time:number; hudPlayerId:string; playerMeta:(id:string|null)=>string
  onPick:(id:string)=>void
}) {
  const health=p.alive?Math.max(0,Math.min(100,p.health)):0
  const gun=rosterGun(p)
  const gunIcon=equipmentIcon(gun)
  const flashOpacity=activeBlind?Math.min(.68,.68*(1-(time-activeBlind.t)/activeBlind.duration)):0
    return <button type="button" onClick={()=>{if(!p.disconnected){onPick(p.steamId)}}} className={`roster-player ${side} ${p.disconnected?'disconnected':p.alive?'':'dead'} ${flashOpacity>0?'flash-blinded':''} ${p.steamId===hudPlayerId?'selected':''}`} style={{'--health-fill':`${p.disconnected?0:health}%`,'--flash-opacity':flashOpacity} as React.CSSProperties} key={p.steamId}>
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
