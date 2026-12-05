// Grenade trajectory projection for the mini radar (memoized per round/path).
import * as THREE from 'three'
import type { Round, GrenadePath } from '../schema'
import { radarCalibration, radarPoint } from '../mapCalibration'
import { firstPointAtOrAfter, firstPointAfter } from './util'

export type GrenadeImpact = Extract<Round['events'][number], { type: 'grenade' }>

export const EMPTY_GRENADE_PATHS: GrenadePath[] = []
const radarImpactCache = new WeakMap<Round, WeakMap<GrenadePath, GrenadeImpact | undefined>>()
// Cached per-round trail visibility windows [start, end] mirroring
// radarTrail's own show/hide math (points[0].t -> max(last.t + 2, effect
// end)). Lets the playback tick cheaply tell whether ANY grenade trail is
// currently moving/visible: when none is, MiniRadar gets a stable trailTime
// and the memoized subtree skips its re-render entirely.
const radarTrailWindowsCache = new WeakMap<Round, { start: number; end: number }[]>()
export function radarTrailWindows(round: Round): { start: number; end: number }[] {
  let windows = radarTrailWindowsCache.get(round)
  if (!windows) {
    windows = []
    for (const path of round.grenadePaths ?? []) {
      const points = path.points
      if (points.length < 2) continue
      const roundCache = radarImpactCache.get(round)
      const impact = roundCache?.get(path)
      const last = points[points.length - 1]
      const impactT = impact?.t ?? last.t
      const effectEnd = impact?.endT ?? impactT + (path.kind === 'smoke' ? 18 : path.kind === 'fire' ? 7 : .5)
      windows.push({ start: points[0].t, end: Math.max(last.t + 2, effectEnd) })
    }
    radarTrailWindowsCache.set(round, windows)
  }
  return windows
}
export function activeTrailTime(round: Round | undefined, time: number): number {
  if (!round) return 0
  for (const w of radarTrailWindows(round)) if (time >= w.start && time <= w.end) return time
  // No trail moving/visible: a stable value so the memoized MiniRadar skips.
  return 0
}

export function radarTrail(path: GrenadePath, time: number, map: string, lower: boolean, round: Round) {
  const points = path.points
  if (points.length < 2 || time < points[0].t) return null
  const cal = radarCalibration[map]
  if (!cal) return null
  if (cal.lower && (points[0].z < cal.lower.maxZ) !== lower) return null
  const last = points[points.length - 1]
  let roundCache = radarImpactCache.get(round)
  if (!roundCache) { roundCache = new WeakMap(); radarImpactCache.set(round, roundCache) }
  let impact = roundCache.get(path)
  if (!roundCache.has(path)) {
    impact = (round.events ?? []).filter((event): event is GrenadeImpact => event.type === 'grenade' && event.kind === path.kind)
      .map(event => ({ event, distance: Math.hypot(event.x - last.x, event.y - last.y), delta: Math.abs(event.t - last.t) }))
    .filter(candidate => candidate.delta <= 3 && candidate.distance <= 500)
      .sort((a, b) => (a.delta * 100 + a.distance) - (b.delta * 100 + b.distance))[0]?.event
    roundCache.set(path, impact)
  }
  const impactT = impact?.t ?? last.t
  const effectEnd = impact?.endT ?? impactT + (path.kind === 'smoke' ? 18 : path.kind === 'fire' ? 7 : .5)
  if (time > Math.max(last.t + 2, effectEnd) || time < points[0].t) return null
  const shown = points.slice(0,firstPointAfter(points,time)).map(point => ({ x: point.x, y: point.y }))
  if (time < last.t) {
    const next = firstPointAfter(points,time)
    if (next > 0) {
      const a = points[next - 1], b = points[next], f = THREE.MathUtils.clamp((time - a.t) / Math.max(.0001, b.t - a.t), 0, 1)
      shown.push({ x: THREE.MathUtils.lerp(a.x, b.x, f), y: THREE.MathUtils.lerp(a.y, b.y, f) })
    }
  }
  const source = path.throw ? { x: path.throw.x, y: path.throw.y } : { x: points[0].x, y: points[0].y }
  const projected = [source, ...shown].map(point => radarPoint(map, point.x, point.y)).filter((point): point is { x: number; y: number } => !!point)
  const landing = radarPoint(map, impact?.x ?? last.x, impact?.y ?? last.y)
  if (projected.length < 2 || !landing) return null
  return { projected, start: projected[0], current: projected.at(-1)!, landing, lineVisible: time <= last.t + 2, landingVisible: time >= impactT && time <= effectEnd }
}
