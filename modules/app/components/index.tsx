// Presentational components extracted from App.tsx (Phase 1 split): each is
// a memoized leaf — props in, JSX out, no scene coupling.
import { memo, useEffect, useMemo, useRef } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState, KillEvent, Defuse } from '../schema'
import type { ThrowRow } from '../scene/engine'
import { radarCalibration, radarPoint } from '../mapCalibration'
import { crosshairDrawing, decodeCrosshair, fitCrosshair } from '@setposgg/cs2-crosshair'
import { crosshairToCanvas } from '@setposgg/cs2-crosshair/renderers'
import { typeName, kindColor, equipmentIcon, rosterWeapon, rosterGun } from './hudShared'
import { radarTrail } from '../scene/radar'
import { roundGameClock, formatClock } from '../scene/format'

export const RecordedCrosshair=memo(function RecordedCrosshair({code}:{code?:string}) {
  const ref=useRef<HTMLCanvasElement>(null)
  useEffect(()=>{
    const canvas=ref.current,decoded=code?decodeCrosshair(code):null
    if(!canvas||!decoded)return
    const draw=()=>{
      const width=Math.max(1,Math.round(canvas.clientWidth)),height=Math.max(1,Math.round(canvas.clientHeight))
      if(canvas.width!==width)canvas.width=width
      if(canvas.height!==height)canvas.height=height
      const context=canvas.getContext('2d')
      if(!context)return
      context.clearRect(0,0,width,height)
      crosshairToCanvas(context,crosshairDrawing(fitCrosshair(decoded,height),{width,height}))
    }
    const observer=new ResizeObserver(draw)
    observer.observe(canvas);draw()
    return()=>observer.disconnect()
  },[code])
  if(code&&decodeCrosshair(code))return <canvas ref={ref} className="recorded-crosshair" aria-label="Recorded player crosshair" title="Crosshair style and color read from this player's recorded CS2 crosshair code." />
  return <div className="crosshair" aria-label="Recorded aim direction" title="No supported crosshair code was found in the demo; showing a neutral center reticle." />
})

export const UtilityPanel=memo(function UtilityPanel({visibleThrows,selected,onWatch,playerMeta,filter,setFilter,roundFilter,setRoundFilter,replaySummary}: {visibleThrows:ThrowRow[];selected:ThrowRow|null;onWatch:(row:ThrowRow)=>void;playerMeta:(id:string|null)=>string;filter:string;setFilter:(value:string)=>void;roundFilter:string;setRoundFilter:(value:string)=>void;replaySummary:ReplaySummary|null}) {
  const demoTickRate=replaySummary?.demoTickRate??64
  return <aside className="utility-panel">
      <div className="panel-head"><h2>Utility throws</h2></div>
      <div className="filter-row"><select value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">All utility</option>{Object.keys(typeName).map(k=><option key={k} value={k}>{typeName[k]}</option>)}</select><select value={roundFilter} disabled={!replaySummary} onChange={e=>setRoundFilter(e.target.value)}><option value="current">This round</option><option value="all">All rounds</option>{replaySummary?.rounds.map(r=><option key={r.number} value={String(r.number)}>Round {r.number}</option>)}</select></div><div className="throw-list">{visibleThrows.map((row,i)=><button key={`${row.meta.number}-${row.index}-${i}`} className={`throw-card ${selected===row?'chosen':''}`} onClick={()=>onWatch(row)}><span className="throw-icon">*</span><span className="throw-main"><strong>{typeName[row.path.kind] ?? row.path.kind}</strong><small>{playerMeta(row.path.throwerSteamId)} · R{row.meta.number}</small></span><span className="throw-time">{row.path.points[0]?roundGameClock(row.meta,row.path.points[0].t,demoTickRate):'--:--'}</span></button>)}{!visibleThrows.length&&<div className="list-empty">{replaySummary?'No throws for this filter.':'Load a demo to populate throws.'}</div>}</div><div className="selected-summary"><div className="eyebrow">SELECTED THROW</div>{selected?<><strong>{typeName[selected.path.kind]} · Round {selected.meta.number}</strong><span>{playerMeta(selected.path.throwerSteamId)} · {selected.path.points.length} trajectory samples</span><button onClick={()=>onWatch(selected)}>WATCH THROW POV</button></>:<span>Choose a utility throw to inspect its recorded release view.</span>}</div>
  </aside>
})

// Mini radar, memoized: the 12 Hz playback clock re-render (setTime) used to
// rebuild this whole subtree — grenade trail math + SVG + one span per player
// — every tick. The player icons are repositioned imperatively at 30 Hz by
// the updateMarkers effect (data-player-id selectors), so the React tree only
// needs to re-render when the set of shown players, the round's grenade
// paths, or the floor level changes. `trailTime` only moves when a grenade
// is actually in flight; `playerKey` is the identity of the shown icons.
export const MiniRadar=memo(function MiniRadar({map,radar,hasLower,showLower,paths,round,trailTime,players,playerKey,playerMeta,containerRef}: {map:string;radar:string;hasLower:boolean;showLower:boolean;paths:GrenadePath[];round:Round|undefined;trailTime:number;players:PlayerState[];playerKey:string;playerMeta:(id:string|null)=>string;containerRef:React.Ref<HTMLDivElement>}) {
  const shownPlayers=useMemo(()=>players.filter(p=>p.alive),[playerKey]) // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="mini-radar"><div className="mini-radar-head"><div className="mini-radar-map-title"><img className="mini-radar-map-icon" src={`/map_icons/map_icon_${map}.svg`} alt="" aria-hidden="true" onError={e=>{e.currentTarget.style.display='none'}}/><span>{map.replace('de_','').toUpperCase()}</span></div>{hasLower&&<span>{showLower?'LOWER':'UPPER'}</span>}</div><div className="mini-radar-map" ref={containerRef}><img src={radar} alt={`${map} radar`} draggable={false}/><svg className="radar-trails" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label="Utility trajectories">{paths.map((path,index)=>{if(!round)return null;const trail=radarTrail(path,trailTime,map,showLower,round);if(!trail)return null;const color=kindColor[path.kind]??'#fff';return <g key={`${path.kind}-${index}`}>{trail.lineVisible&&<><polyline points={trail.projected.map(p=>`${p.x*100},${p.y*100}`).join(' ')} fill="none" stroke={color} strokeWidth=".85" strokeLinejoin="round" strokeLinecap="round"/><circle cx={trail.start.x*100} cy={trail.start.y*100} r="1.3" fill={color}/></>}{trail.landingVisible?<><circle cx={trail.landing.x*100} cy={trail.landing.y*100} r="3.1" fill="none" stroke={color} strokeWidth=".7"/><circle cx={trail.landing.x*100} cy={trail.landing.y*100} r="1.7" fill={color}/></>:<circle cx={trail.current.x*100} cy={trail.current.y*100} r="1.2" fill={color}/>}</g>})}</svg>{shownPlayers.map(p=>{const point=radarPoint(map,p.x,p.y);const isOtherFloor=!!(radarCalibration[map]?.lower&&(p.z<radarCalibration[map]!.lower!.maxZ)!==showLower);if(!point||point.x<0||point.x>1||point.y<0||point.y>1||isOtherFloor)return null;const color=p.side==='CT'?'#78b9ed':'#f0ae69';return <span key={p.steamId} className="radar-player" data-player-id={p.steamId} title={`${playerMeta(p.steamId)} · ${p.side}`} style={{left:`${point.x*100}%`,top:`${point.y*100}%`,borderColor:color,color:color,transform:`translate(-50%,-50%) rotate(${90-p.yaw}deg)`}}><i style={{backgroundColor:color}}/></span>})}</div></div>
})

// =========================== Scoreboard HUD ===========================
/** Broadcast scoreboard: team scores, round clock (timer centered on top,
 *  phase row below, bomb icon as a bottom-center overlay), the planted C4
 *  fuse bar, the defuse indicator and the round-outcome win banners. All
 *  the strips hang off the scoreboard's 100% so its height must not vary
 *  between states (the clock cell keeps its rows in place during BOMB). */
export const ScoreboardHud=memo(function ScoreboardHud({activeRound,displayScoreCt,displayScoreT,clockPhase,clockText,clockSeconds,bombActive,bombDefused,bombProgress,activeDefuse,defuseTimeLeft,defuseDone,defuseProgress,playerMeta,roundWinnerNow,tBombDetonated}: {
  activeRound:Round|null;displayScoreCt:string;displayScoreT:string;clockPhase:string;clockText:string;clockSeconds:number
  bombActive:boolean;bombDefused:boolean;bombProgress:number
  activeDefuse:Defuse|undefined;defuseTimeLeft:number;defuseDone:boolean;defuseProgress:number
  playerMeta:(id:string|null)=>string;roundWinnerNow:'CT'|'T'|null;tBombDetonated:boolean
}) {
  return (
  <div className="cs-hud">
  <div className="broadcast-team"><span className="team-name">{activeRound?.ctName||'CT'}</span><b>{displayScoreCt}</b></div>
  <div className="round-clock">
    {/* Timer centered on top; the bomb icon hangs bottom-center
        as an ABSOLUTE overlay in the (hidden) sub-row slot, so
        the clock cell — the scoreboard's tallest block — keeps
        the same height in every state and everything hung off
        the scoreboard's 100% stays put. */}
    <span className="clock-strong-row">
      <strong className={clockPhase==='BOMB'?'bomb-timer':undefined}>{clockText}</strong>
    </span>
    {clockPhase==='BOMB'&&<img className="clock-bomb-icon" src="/icons/cs2/planted_c4.svg" alt="Bomb planted"/>}
    {/* Phase only, centered; held in place (visibility:hidden)
        during BOMB so the clock cell — the scoreboard's tallest
        block — keeps the same height in every state, and
        everything hung off its 100% (fuse strip, defuse bar,
        win banner) sits at the same offset. */}
    <span className="clock-sub" style={clockPhase==='BOMB'?{visibility:'hidden'}:undefined}><span className={`phase-tag ${clockPhase.toLowerCase().replace(' ','-')}`}>{clockPhase}</span></span>
  </div>
  <div className="broadcast-team right"><b>{displayScoreT}</b><span className="team-name">{activeRound?.tName||'T'}</span></div>
  {/* Planted C4 fuse bar: full-width strip attached under the scoreboard. */}
  {(bombActive||bombDefused)&&<div className={`bomb-status${bombDefused?' defused':''}`}><div className={`bomb-progress${bombDefused?' defused':''}`} aria-label={bombDefused?'Bomb defused':`Bomb time remaining ${formatClock(clockSeconds)}`}><i style={{width:`${bombProgress}%`}}/></div></div>}
  {/* CS2 defuse indicator: full scoreboard-width cyan bar beneath the fuse strip. */}
  {activeDefuse&&<div className="defuse-status" aria-label={activeDefuse.hasKit?'Defusing with a defuse kit':'Defusing without a defuse kit'}>
    <div className="defuse-head">
      {activeDefuse.hasKit&&<img src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}
      <span className="defuse-name">{playerMeta(activeDefuse.steamId)}</span>
      <span className="defuse-label">— DEFUSING</span>
      <span className="defuse-time">{defuseTimeLeft.toFixed(1)}s</span>
    </div>
    <div className="defuse-progress"><i style={{width:`${defuseDone?100:defuseProgress}%`}}/></div>
  </div>}
  {/* Full-width broadcast WIN banner: one outcome at a time.
      CT defusal keeps the defuser icon; T detonation carries the
      planted-C4 icon in the same left slot; elimination/time
      wins are centered with no icon. */}
  {bombDefused&&<div className="round-win-banner defused"><img src="/icons/cs2/defuser.svg" alt=""/><span>COUNTER-TERRORISTS WIN · BOMB DEFUSED</span></div>}
  {!bombDefused&&roundWinnerNow==='CT'&&<div className="round-win-banner ct-win"><span>COUNTER-TERRORISTS WIN</span></div>}
  {!bombDefused&&roundWinnerNow==='T'&&(tBombDetonated
    ? <div className="round-win-banner t-win"><img src="/icons/cs2/planted_c4.svg" alt=""/><span>TERRORISTS WIN</span></div>
    : <div className="round-win-banner t-win"><span>TERRORISTS WIN</span></div>)}
  </div>
)})

// =========================== Roster sidebar ===========================
export const RosterSidebar=memo(function RosterSidebar({activeRound,ctRoster,tRoster,renderRosterPlayer}: {
  activeRound:Round|null;ctRoster:HudPlayerState[];tRoster:HudPlayerState[]
  renderRosterPlayer:(p:HudPlayerState,side:'left'|'right')=>React.ReactNode
}) {
  return (
  <div className="broadcast-rosters"><div className="roster-side ct-roster"><div className="roster-title">{activeRound?.ctName||'CT'}</div>{ctRoster.map(p=>renderRosterPlayer(p,'left'))}</div><div className="roster-side t-roster"><div className="roster-title">{activeRound?.tName||'T'}</div>{tRoster.map(p=>renderRosterPlayer(p,'right'))}</div></div>
)})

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

// ============================= Timeline bar =============================
/** Transport/timeline row: skip-freeze, seek slider (imperative via the
 *  refs — no React re-render per frame), timecode, speed selector, round
 *  navigation with the round picker, fullscreen. */
export const TimelineBar=memo(function TimelineBar({replaySummary,timeRef,time,freezeDuration,roundEnd,playing,speed,activeRound,roundIndex,roundPickerOpen,seekSliderRef,timecodeRef,seekTo,togglePlayback,setSpeed,changeRound,setRoundPickerOpen,gotoRound,toggleFullscreen}: {
  replaySummary:ReplaySummary|null;timeRef:React.RefObject<number>;time:number;freezeDuration:number;roundEnd:number;playing:boolean
  speed:number;activeRound:Round|null;roundIndex:number;roundPickerOpen:boolean
  seekSliderRef:React.RefObject<HTMLInputElement|null>;timecodeRef:React.RefObject<HTMLSpanElement|null>
  seekTo:(value:number)=>void;togglePlayback:()=>void;setSpeed:(value:number)=>void
  changeRound:(direction:number)=>void;setRoundPickerOpen:(value:boolean|((prev:boolean)=>boolean))=>void;gotoRound:(index:number)=>void
  toggleFullscreen:()=>void
}) {
  return (
<div className="transport">{replaySummary&&<button className="skip-freeze" disabled={time>=freezeDuration} title="Skip the remaining freezetime" onClick={()=>seekTo(freezeDuration)}>SKIP FREEZE</button>}<button title="Back five seconds" aria-label="Back five seconds" onClick={()=>seekTo(Math.max(0,timeRef.current-5))}>&#8592;</button><button className="play-control" aria-label={playing?'Pause':'Play'} onClick={togglePlayback}>{playing?<span aria-hidden="true">&#x23F8;</span>:<span aria-hidden="true">&#x25B6;</span>}</button><button title="Forward five seconds" aria-label="Forward five seconds" onClick={()=>seekTo(Math.min(roundEnd,timeRef.current+5))}>&#8594;</button><div className="seek"><input ref={seekSliderRef} type="range" min={activeRound?.frames[0]?.t??0} max={roundEnd} step=".01" value={Math.min(timeRef.current,roundEnd)} onChange={e=>seekTo(Number(e.target.value))}/></div><span ref={timecodeRef} className="timecode" title="Round clock. Timeline position is in seconds since freeze time started.">{formatClock(timeRef.current)} / {formatClock(roundEnd)}</span><select aria-label="Playback speed" value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[.25,.5,1,1.5,2,4,8].map(v=><option key={v} value={v}>{v}x</option>)}</select>{replaySummary&&<div className="round-transport-controls"><button title="Previous round" aria-label="Previous round" onClick={()=>changeRound(-1)}>◀</button><button className="round-picker-toggle" title="Pick a round" aria-expanded={roundPickerOpen} onClick={()=>setRoundPickerOpen(o=>!o)}>R{activeRound?.number??'--'} / {replaySummary.rounds.length}</button><button title="Next round" aria-label="Next round" onClick={()=>changeRound(1)}>▶</button>{roundPickerOpen&&<div className="round-picker" role="menu" aria-label="Select a round">{replaySummary.rounds.map((r,i)=>(<button key={r.number} role="menuitem" className={i===roundIndex?'active':''} title={`Round ${r.number}`} onClick={()=>{setRoundPickerOpen(false);gotoRound(i)}}>R{r.number}</button>))}</div>}</div>}<button className="fullscreen-btn" title="Fullscreen" aria-label="Fullscreen" onClick={()=>void toggleFullscreen()}>⛶</button></div>
)})


// ============================ Roster player ============================
type HudPlayerState = PlayerState & { disconnected?: boolean }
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
