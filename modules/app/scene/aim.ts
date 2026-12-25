// POV aim interpolation: owns yaw/pitch wrapping + view/aim punch blending
// between two 64 Hz motion samples. `engine.ts` stays untouched and consumes
// the interpolated `yaw`, `pitch`, `viewPunch` (and now `aimPunch`) written
// into the reused `PlayerState` by `worldObjects.samplePlayersInto`.
import type { PlayerMotion, PlayerState } from '../schema'
import { shortestAngleDeg } from './camera'

export type Punch = [number, number, number]

/** Copy a punch into `dst`, or zero it when absent (rest). */
export function setPunch(dst: Punch, src: Punch | undefined): void {
  if (src) { dst[0] = src[0]; dst[1] = src[1]; dst[2] = src[2] }
  else { dst[0] = 0; dst[1] = 0; dst[2] = 0 }
}

/** Lerp a punch toward `next`; absent next decays linearly to zero. */
export function lerpPunch(dst: Punch, next: Punch | undefined, f: number): void {
  if (next) {
    dst[0] += (next[0] - dst[0]) * f
    dst[1] += (next[1] - dst[1]) * f
    dst[2] += (next[2] - dst[2]) * f
  } else {
    dst[0] -= dst[0] * f
    dst[1] -= dst[1] * f
    dst[2] -= dst[2] * f
  }
}

export interface AimPose {
  yaw: number
  pitch: number
  duck?: number
}

/** Interpolate yaw (shortest wrap), pitch and duck between pose0 and pose1. */
export function lerpAim(pose0: PlayerMotion, pose1: PlayerMotion, f: number): AimPose {
  const d0 = pose0.duck ?? 0
  const duckVal = d0 + ((pose1.duck ?? 0) - d0) * f
  return {
    yaw: pose0.yaw + shortestAngleDeg(pose1.yaw - pose0.yaw) * f,
    pitch: pose0.pitch + ((pose1.pitch ?? pose0.pitch) - pose0.pitch) * f,
    duck: duckVal > 0.01 ? duckVal : undefined,
  }
}

/**
 * Apply motion interpolation for one player into the reused `dst` state.
 * Writes x/y/z/yaw/pitch/alive/duck/scoped/air plus viewPunch/aimPunch
 * tuples (allocated once on dst, then mutated in place — zero allocs).
 * `next` is the bracketing 64 Hz sample, or undefined for a stepped pose.
 */
export function applyMotionPose(
  dst: PlayerState,
  pose: PlayerMotion,
  next: PlayerMotion | undefined,
  f: number,
  srcScoped?: boolean,
): void {
  let { x, y, z } = pose
  let yaw = pose.yaw
  let pitch = pose.pitch
  let duck = pose.duck
  const vp: Punch = dst.viewPunch ?? (dst.viewPunch = [0, 0, 0])
  const ap: Punch = dst.aimPunch ?? (dst.aimPunch = [0, 0, 0])
  setPunch(vp, pose.viewPunch)
  setPunch(ap, pose.aimPunch)
  if (next) {
    x += (next.x - x) * f; y += (next.y - y) * f; z += (next.z - z) * f
    const aim = lerpAim(pose, next, f)
    yaw = aim.yaw; pitch = aim.pitch; duck = aim.duck
    lerpPunch(vp, next.viewPunch, f)
    lerpPunch(ap, next.aimPunch, f)
  }
  dst.x = x; dst.y = y; dst.z = z
  dst.yaw = yaw; dst.pitch = pitch
  dst.alive = pose.alive; dst.duck = duck
  dst.scoped = pose.scoped ?? srcScoped
  dst.air = pose.air
}
