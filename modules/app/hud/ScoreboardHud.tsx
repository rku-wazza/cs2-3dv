// Broadcast scoreboard HUD (teams, clock, fuse bar, defuse bar, win
// banners). All strips hang off the scoreboard's 100%.
import { memo, useEffect, useMemo, useRef } from 'react'
import type { Round, RoundMeta, ReplaySummary, GrenadePath, PlayerState, KillEvent, Defuse } from '../schema'
import { equipmentIcon } from './hudShared'
import { formatClock } from '../scene/format'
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

