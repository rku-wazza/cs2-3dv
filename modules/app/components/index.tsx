// Presentational components extracted from App.tsx (Phase 1 split): each is
// a memoized leaf — props in, JSX out, no scene coupling.
import { memo, useEffect, useMemo, useRef } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState } from '../schema'
import type { ThrowRow } from '../scene/engine'
import { radarCalibration, radarPoint } from '../mapCalibration'
import { crosshairDrawing, decodeCrosshair, fitCrosshair } from '@setposgg/cs2-crosshair'
import { crosshairToCanvas } from '@setposgg/cs2-crosshair/renderers'
import { typeName, kindColor } from './hudShared'
import { radarTrail } from '../scene/radar'
import { roundGameClock } from '../scene/format'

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
