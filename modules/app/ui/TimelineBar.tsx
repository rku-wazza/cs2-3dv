// Transport/timeline row: skip-freeze, seek slider, timecode, speed,
// round navigation + picker, fullscreen.
import { memo, useEffect, useMemo, useRef } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState, KillEvent, Defuse } from '../schema'
import { formatClock } from '../scene/format'
import { RangeSlider } from './RangeSlider'
import { ThemeSelect } from './ThemeSelect'
import { useFloatingMenu } from './floating'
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
  const roundToggleRef=useRef<HTMLButtonElement|null>(null)
  const roundPickerRef=useRef<HTMLDivElement|null>(null)
  useFloatingMenu(roundPickerOpen,roundToggleRef,roundPickerRef,{align:'center',gap:10})
  return (
<div className="transport">{replaySummary&&<button className="skip-freeze" disabled={time>=freezeDuration} title="Skip the remaining freezetime" onClick={()=>seekTo(freezeDuration)}>SKIP FREEZE</button>}<button title="Back five seconds" aria-label="Back five seconds" onClick={()=>seekTo(Math.max(0,timeRef.current-5))}>&#8592;</button><button className="play-control" aria-label={playing?'Pause':'Play'} onClick={togglePlayback}>{playing?<span aria-hidden="true">&#x23F8;</span>:<span aria-hidden="true">&#x25B6;</span>}</button><button title="Forward five seconds" aria-label="Forward five seconds" onClick={()=>seekTo(Math.min(roundEnd,timeRef.current+5))}>&#8594;</button><div className="seek"><RangeSlider inputRef={seekSliderRef} min={activeRound?.frames[0]?.t??0} max={roundEnd} step=".01" value={Math.min(timeRef.current,roundEnd)} ariaLabel="Round timeline" formatValue={formatClock} onChange={seekTo}/></div><span ref={timecodeRef} className="timecode" title="Round clock. Timeline position is in seconds since freeze time started.">{formatClock(timeRef.current)} / {formatClock(roundEnd)}</span><ThemeSelect className="speed-select" radioName="cs2dv-speed-segment" ariaLabel="Playback speed" value={String(speed)} options={[.25,.5,1,1.5,2,4,8].map(v=>({value:String(v),label:`${v}x`}))} onChange={value=>setSpeed(Number(value))} />{replaySummary&&<div className="round-transport-controls"><button title="Previous round" aria-label="Previous round" onClick={()=>changeRound(-1)}>◀</button><button ref={roundToggleRef} className="round-picker-toggle" title="Pick a round" aria-expanded={roundPickerOpen} onClick={()=>setRoundPickerOpen(o=>!o)}>R{activeRound?.number??'--'} / {replaySummary.rounds.length}</button><button title="Next round" aria-label="Next round" onClick={()=>changeRound(1)}>▶</button>{roundPickerOpen&&<div ref={roundPickerRef} className="round-picker" role="menu" aria-label="Select a round">{replaySummary.rounds.map((r,i)=>(<button key={r.number} role="menuitem" className={i===roundIndex?'active':''} title={`Round ${r.number}`} onClick={()=>{setRoundPickerOpen(false);gotoRound(i)}}>R{r.number}</button>))}</div>}</div>}<button className="fullscreen-btn" title="Fullscreen" aria-label="Fullscreen" onClick={()=>void toggleFullscreen()}>⛶</button></div>
)})


