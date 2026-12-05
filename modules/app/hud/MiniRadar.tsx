// Mini radar (HUD): grenade trail SVG + player icons; the icon layer is
// repositioned imperatively at 30 Hz by App's marker effect.
import { memo, useEffect, useMemo, useRef } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState, KillEvent, Defuse } from '../schema'
import type { ThrowRow } from '../scene/engine'
import { radarTrail } from '../scene/radar'
import { roundGameClock, formatClock } from '../scene/format'
import { isSniperWeapon, playerZoomStage } from '../scene/camera'
import { radarCalibration, radarPoint } from '../mapCalibration'
import { crosshairDrawing, decodeCrosshair, fitCrosshair } from '@setposgg/cs2-crosshair'
import { crosshairToCanvas } from '@setposgg/cs2-crosshair/renderers'
import { typeName, kindColor, equipmentIcon, rosterWeapon, rosterGun } from './hudShared'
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

