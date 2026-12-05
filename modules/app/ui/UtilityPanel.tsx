// Utility throws panel (left UI): filterable throw list + selected-throw
// summary. Pure presentational; selection/watch flow via props.
import { memo, useEffect, useMemo, useRef } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState, KillEvent, Defuse } from '../schema'
import type { ThrowRow } from '../scene/engine'
import { roundGameClock, formatClock } from '../scene/format'
import { latestAtOrBefore } from '../scene/util'
import { isSniperWeapon, playerZoomStage } from '../scene/camera'
import { typeName, kindColor, equipmentIcon, rosterWeapon, rosterGun } from '../hud/hudShared'
export const UtilityPanel=memo(function UtilityPanel({visibleThrows,selected,onWatch,playerMeta,filter,setFilter,roundFilter,setRoundFilter,replaySummary}: {visibleThrows:ThrowRow[];selected:ThrowRow|null;onWatch:(row:ThrowRow)=>void;playerMeta:(id:string|null)=>string;filter:string;setFilter:(value:string)=>void;roundFilter:string;setRoundFilter:(value:string)=>void;replaySummary:ReplaySummary|null}) {
  const demoTickRate=replaySummary?.demoTickRate??64
  return <aside className="utility-panel">
      <div className="panel-head"><h2>Utility throws</h2></div>
      <div className="filter-row"><select value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">All utility</option>{Object.keys(typeName).map(k=><option key={k} value={k}>{typeName[k]}</option>)}</select><select value={roundFilter} disabled={!replaySummary} onChange={e=>setRoundFilter(e.target.value)}><option value="current">This round</option><option value="all">All rounds</option>{replaySummary?.rounds.map(r=><option key={r.number} value={String(r.number)}>Round {r.number}</option>)}</select></div><div className="throw-list">{visibleThrows.map((row,i)=><button key={`${row.meta.number}-${row.index}-${i}`} className={`throw-card ${selected===row?'chosen':''}`} onClick={()=>onWatch(row)}><span className="throw-icon">*</span><span className="throw-main"><strong>{typeName[row.path.kind] ?? row.path.kind}</strong><small>{playerMeta(row.path.throwerSteamId)} · R{row.meta.number}</small></span><span className="throw-time">{row.path.points[0]?roundGameClock(row.meta,row.path.points[0].t,demoTickRate):'--:--'}</span></button>)}{!visibleThrows.length&&<div className="list-empty">{replaySummary?'No throws for this filter.':'Load a demo to populate throws.'}</div>}</div><div className="selected-summary"><div className="eyebrow">SELECTED THROW</div>{selected?<><strong>{typeName[selected.path.kind]} · Round {selected.meta.number}</strong><span>{playerMeta(selected.path.throwerSteamId)} · {selected.path.points.length} trajectory samples</span><button onClick={()=>onWatch(selected)}>WATCH THROW POV</button></>:<span>Choose a utility throw to inspect its recorded release view.</span>}</div>
  </aside>
})

