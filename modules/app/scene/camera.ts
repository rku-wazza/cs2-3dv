// Camera/FOV/zoom helpers + the per-followed-player POV motion state.
import * as THREE from 'three'
import type { Round, GameEvent } from '../schema'

export function csHorizontalFovToVertical(fovDeg: number): number {
  return THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2) * 0.75))
}

// Scoped-weapon zoom semantics: snipers (awp/ssg08/scar20/g3sg1) have two
// scope stages (4:3 FOV 40 then 15); the AUG/SG556 has one ADS stage (45).
type ZoomWeaponClass = { maxStages: 0 | 1 | 2; sniper: boolean }
export function weaponZoomClass(weapon: string | undefined): ZoomWeaponClass {
  // Normalize both raw item ids ('ssg08') and the parser's display names
  // ('SSG 08', 'SCAR-20', 'SG 553'): lowercase + strip separators.
  const w = (weapon ?? '').toLowerCase().replace(/[\s-]/g, '')
  if (w === 'awp' || w === 'ssg08' || w === 'scar20' || w === 'g3sg1') return { maxStages: 2, sniper: true }
  if (w === 'aug' || w === 'sg556' || w === 'sg553') return { maxStages: 1, sniper: false }
  return { maxStages: 0, sniper: false }
}
export const isSniperWeapon = (weapon: string | undefined) => weaponZoomClass(weapon).sniper

// Per-player chronological scope-relevant events (zoom toggles increment the
// stage; equip/reload/death reset it), indexed once per round so timestamp
// lookups are O(events per player) and seeking/scrubbing stays deterministic.
export function playerEventIndex(round: Round): Map<string, GameEvent[]> {
  const index = new Map<string, GameEvent[]>()
  for (const e of round.events) {
    // round.events is in demo order; keep it that way in each bucket.
    // Shots are indexed too: bolt-action rifles drop their scope at fire.
    if (e.type === 'shot' && e.steamId) {
      let list = index.get(e.steamId); if (!list) { list = []; index.set(e.steamId, list) }
      list.push(e)
    } else if (e.type === 'zoom' || e.type === 'equip' || e.type === 'reload') {
      if (!e.steamId) continue
      let list = index.get(e.steamId); if (!list) { list = []; index.set(e.steamId, list) }
      list.push(e)
    } else if (e.type === 'kill' && e.victimSteamId) {
      let list = index.get(e.victimSteamId); if (!list) { list = []; index.set(e.victimSteamId, list) }
      list.push(e)
    }
  }
  return index
}

// Zoom stage of `steamId` at demo time `t` holding `weapon`: walk that
// player's events up to t; equip/reload/death reset to 0, zoom toggles
// cycle 0 -> 1 -> .. -> maxStages -> 0, and a shot drops bolt-action rifles
// (AWP / SSG 08) to 0 — CS2 unscopes them on fire, while the auto-snipers
// (SCAR-20 / G3SG1) and the AUG/SG556 stay scoped. Anything else (or dead)
// is stage 0. `scoped` (CCSPlayerPawn.m_bIsScoped, when the demo exposes it)
// is authoritative over the event simulation: true keeps at least stage 1,
// false forces stage 0.
export function playerZoomStage(playerEvents: GameEvent[], steamId: string, t: number, weapon: string | undefined, alive: boolean, scoped?: boolean): number {
  void steamId // events are already bucketed per player
  const cls = weaponZoomClass(weapon)
  if (!alive || cls.maxStages === 0) return 0
  if (scoped === false) return 0
  const boltAction = cls.sniper && (weapon ?? '').toLowerCase().replace(/[\s-]/g, '') !== 'scar20' && (weapon ?? '').toLowerCase().replace(/[\s-]/g, '') !== 'g3sg1'
  let stage = 0
  for (const e of playerEvents) {
    if (e.t > t) break
    if (e.type === 'zoom') stage = (stage + 1) % (cls.maxStages + 1)
    else if (e.type === 'shot' && boltAction) stage = 0
    else if (e.type !== 'shot') stage = 0
  }
  if (scoped === true) stage = Math.max(stage, 1)
  return stage
}


// (frame-to-frame speed/turn rates, teleport-guarded by the >200u jump check).
// Mutable holder: ES module imports are read-only bindings, so App mutates
// povMotion.prev instead of rebinding povMotionPrev.
export const povMotionPrev = { prev: { key: '', t: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, vz: 0, air: false } }
/** POV landing-dip spring (keyed by round|player so switches reset it). */
export const povLand = { key: '', air: false, off: 0, vel: 0 }
/** Shortest signed angle between two degree values (a - b folded to -180..180). */
export function shortestAngleDeg(diff: number): number {
  let a = diff % 360
  if (a > 180) a -= 360
  if (a < -180) a += 360
  return a
}
