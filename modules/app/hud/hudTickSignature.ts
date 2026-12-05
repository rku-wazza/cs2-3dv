// Discrete HUD signature for the 12 Hz playback step: everything the React
// HUD displays that can change while playing. The step compares it against
// the last-rendered signature and only calls setTime (a full App re-render)
// when it actually changed.
import type { Round, PlayerMotion, PlayerState, GameEvent, PlayerConnectionEvent } from '../schema'
import { formatClock } from '../scene/format'
import { latestAtOrBefore } from '../scene/util'
import { activeTrailTime } from '../scene/radar'
import { isSniperWeapon, playerZoomStage } from '../scene/camera'

export function hudTickSignature(
  round: Round | undefined,
  t: number,
  sampled: PlayerState[],
  opts: {
    hudPlayerId: string
    cameraMode: string
    demoTickRate: number
    freezeDuration: number
    decisionTime: number
    killTimes: number[]
    povEvents: GameEvent[] | undefined
    connectionHistory: Map<string, PlayerConnectionEvent[]>
  },
): string {
  const tick = Math.floor((round?.freezeStartTick ?? 0) + t * opts.demoTickRate)
  // NOTE: the tick itself is NOT part of the signature — it moves every step.
  // Only the DISPLAYED values it feeds (connection flags below) belong here.
  let sig = ''
  for (const state of sampled) {
    const connection = latestAtOrBefore(opts.connectionHistory.get(state.steamId), tick)
    sig += `${state.steamId}:${state.side}:${state.alive ? 1 : 0}:${state.health}:${state.weapon}:${state.primary ?? ''}:${state.money}:${state.equipValue}:${state.armor}:${state.helmet ? 1 : 0}:${state.defuser ? 1 : 0}:${state.grenades?.length ?? 0}:${connection?.connected === false ? 0 : 1};`
  }
  // Round clock phase + text + bomb fuse bar (the render-time bombTimeline
  // scan, replicated here against the SAME event list at the step's time).
  let plantedAt: number | undefined, defusedAt: number | undefined, bombEnded = false
  for (const e of round?.events ?? []) {
    if (e.t > t) break
    if (e.type === 'bomb_planted') plantedAt = e.t
    else if (e.type === 'bomb_defused') { if (plantedAt !== undefined && e.t >= plantedAt) defusedAt = e.t; bombEnded = true }
    else if (e.type === 'bomb_exploded') { if (plantedAt !== undefined && e.t >= plantedAt) bombEnded = true }
  }
  const liveElapsed = Math.max(0, t - opts.freezeDuration)
  const bombRemaining = plantedAt === undefined ? 0 : Math.max(0, 40 - (t - plantedAt))
  const bombActive = plantedAt !== undefined && !bombEnded && bombRemaining > 0
  const phase = t < opts.freezeDuration ? 'FREEZETIME' : t >= opts.decisionTime ? 'ROUND END' : bombActive ? 'BOMB' : 'LIVE'
  const clockSeconds = phase === 'FREEZETIME' ? Math.max(0, Math.ceil(opts.freezeDuration - t)) : phase === 'BOMB' ? bombRemaining : phase === 'LIVE' ? Math.max(0, 115 - liveElapsed) : 0
  const bombProgressQ = bombActive ? Math.round(bombRemaining / 40 * 200) : defusedAt !== undefined ? -1 : 0
  // Latest C4 keyframe at or before t — drives the roster bomb icon (the
  // render-time bombState forward scan, replicated here; the keyframe list
  // is tiny). The marker itself is drawn imperatively by the radar effect.
  let bombStateSig = ''
  for (const frame of round?.bomb ?? []) {
    if (frame.t > t) break
    bombStateSig = `${frame.state}:${frame.carrierSteamId ?? ''}`
  }
  sig += `${phase}:${formatClock(clockSeconds)}:${bombProgressQ}:${bombStateSig}|`
  // Active defuse bar (2 % steps) + the 0.00 s countdown (0.1 s steps).
  let defuseSig = '0'
  for (const d of round?.defuses ?? []) {
    if (t >= d.startT && t < d.endT) {
      const dur = d.hasKit ? 5 : 10
      defuseSig = `${d.startT}:${d.endT}:${d.hasKit ? 1 : 0}:${d.defused ? 1 : 0}:${Math.round((t - d.startT) / dur * 50)}:${(Math.max(0, (d.defused ? d.endT : d.startT + dur) - t) * 10).toFixed(0)}`
      break
    }
  }
  sig += `${defuseSig}|`
  // Kills landed (K/D table) + killfeed fade: every kill in its final 1.35 s
  // window gets its own 0.25 s opacity bucket in the signature, so staggered
  // fades (double kills) each keep stepping.
  const killTimes = opts.killTimes
  let lo = 0, hi = killTimes.length
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (killTimes[mid] <= t) lo = mid + 1; else hi = mid }
  let fadeSig = ''
  for (let i = lo - 1; i >= 0; i--) {
    const kt = killTimes[i]
    if (t - kt >= 7) break
    const rem = 7 - (t - kt)
    if (rem < 1.35) fadeSig += `${Math.ceil(rem * 4)},`
  }
  sig += `${lo}:${fadeSig}|`
  // Spectator card ammo/reserve for the followed player (health/weapon/kit
  // are already in the roster scan above).
  const hud = sampled.find(p => p.steamId === opts.hudPlayerId)
  if (hud) sig += `${hud.ammo ?? '--'}:${hud.reserve ?? '--'}`
  // POV overlays: zoom stage (discrete), sniper flag, duck bucket, scope
  // blur buckets (velocity quantized to 10 u/s horizontal / 50 u/s vertical),
  // flash fade in 0.05 opacity steps.
  if (opts.cameraMode === 'pov' && hud) {
    const stage = playerZoomStage(opts.povEvents ?? [], opts.hudPlayerId, t, hud.weapon, hud.alive, hud.scoped)
    let blurQ = '0,0'
    const motion = round?.motion
    if (motion && motion.length >= 2) {
      let mLo = 0, mHi = motion.length
      while (mLo < mHi) { const mid = (mLo + mHi) >>> 1; if (motion[mid].t <= t) mLo = mid + 1; else mHi = mid }
      const i2 = Math.min(motion.length - 1, Math.max(1, mLo))
      const f2 = motion[i2], f1 = motion[i2 - 1]
      if (f2.t > f1.t) {
        const p1 = f1.players.find(p => p.steamId === opts.hudPlayerId)
        const p2 = f2.players.find(p => p.steamId === opts.hudPlayerId)
        if (p1 && p2) {
          const dt = f2.t - f1.t
          blurQ = `${Math.round(Math.hypot(p2.x - p1.x, p2.y - p1.y) / dt / 10)},${Math.round((p2.z - p1.z) / dt / 50)}`
        }
      }
    }
    const blind = hud.alive ? round?.blinds.filter(b => b.steamId === opts.hudPlayerId && t >= b.t && t < b.t + b.duration).at(-1) : undefined
    const flashQ = blind ? Math.round(Math.max(0, Math.min(1, (blind.t + blind.duration - t) / 1.6)) * 20) : 0
    sig += `|${stage}:${isSniperWeapon(hud.weapon) ? 1 : 0}:${(hud.duck ?? 0).toFixed(1)}:${blurQ}:${flashQ}`
  } else sig += '|-'
  // Radar grenade trails move continuously only while one is in flight.
  const trail = activeTrailTime(round, t)
  sig += `|${trail === 0 ? 0 : Math.ceil(trail * 12)}`
  return sig
}

// 2D label scratch objects (reused every frame, zero allocations)

// Scratch camera-math vectors for updateSceneFrame (reused every frame, zero
// per-frame GC allocations in the POV/follow/tactical/free camera branches).
