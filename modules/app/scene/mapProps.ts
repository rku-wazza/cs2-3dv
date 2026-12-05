// Map prop instances: entity prop models (prop_dynamic*/prop_physics*/
// prop_door_rotating/func_breakable) that VRF's world GLB export omits —
// they are entities, not part of the map file's static prop lump, so the
// packed map GLB only ships the wall holes they fill. Placements come from
// the map VPKs' decompiled entity dumps (scripts/extract-props.mjs →
// scripts/build-props.mjs generates the table in mapPropsData.ts).
//
// game -> viewer mapping (same as the packed map GLB):
//   viewer = (game_x, game_z, -game_y), scale = 39.3701 (inches per metre).
// Entity QAngle (pitch, yaw, roll) rotates about game axes with the Source
// composition R = Rz(yaw)·Ry(pitch)·Rx(roll); that rotation is converted to
// viewer axes by the basis change C: (x,y,z)_game -> (x,z,-y)_viewer, i.e.
// viewer_R = C · game_R · C^T. For yaw-only this reduces to a plain
// rotation.y = yaw, matching the earlier hand-calibrated panels.
import * as THREE from 'three'
import { MAP_PROP_TABLE } from './mapPropsData'

export type MapPropInstance = {
  /** Model file under /maps/props/<map>/ (with path, without .vmdl). */
  model: string
  /** Entity origin in game units (x, y, z). */
  game: [number, number, number]
  /** Entity angles as Source QAngle (pitch, yaw, roll) in degrees. */
  angles: [number, number, number]
  /** Per-model yaw correction in degrees (VRF exports have their own
   * forward-axis convention vs the entity yaw; calibrated on mirage). */
  corr: number
  classname: string
}

export type PropBreak = {
  /** Seconds since the round's freeze start. */
  t: number
  /** Break position in game units. */
  x: number
  y: number
  z: number
}

const GAME_UNITS_PER_METRE = 39.3701
const DEG = Math.PI / 180

// basis change game -> viewer as a matrix (column images: game x -> viewer
// x, game y -> viewer -z, game z -> viewer y)
const GAME_TO_VIEWER = new THREE.Matrix4().set(
  1, 0, 0, 0,
  0, 0, 1, 0,
  0, -1, 0, 0,
  0, 0, 0, 1,
)
const GAME_TO_VIEWER_T = GAME_TO_VIEWER.clone().transpose()

/** Viewer-frame rotation for a Source QAngle (degrees), with an extra yaw
 * correction for the model's own frame convention. */
function qangleRotation(pitchDeg: number, yawDeg: number, rollDeg: number): THREE.Matrix4 {
  const p = pitchDeg * DEG, y = yawDeg * DEG, r = rollDeg * DEG
  // Source AngleMatrix: R = Rz(yaw)·Ry(pitch)·Rx(roll)
  const cy = Math.cos(y), sy = Math.sin(y)
  const cp = Math.cos(p), sp = Math.sin(p)
  const cr = Math.cos(r), sr = Math.sin(r)
  const game = new THREE.Matrix4().set(
    cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr, 0,
    sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr, 0,
    -sp, cp * sr, cp * cr, 0,
    0, 0, 0, 1,
  )
  const out = new THREE.Matrix4().multiplyMatrices(GAME_TO_VIEWER, game)
  return out.multiply(GAME_TO_VIEWER_T)
}

/** Load a map's entity prop models and place them at their entity
 * transforms. Returns a Group to add INTO the map object (before material
 * conversion / collision merging), or null when the map has no prop table. */
export async function loadMapProps(
  map: string,
  makeGltfLoader: () => { loadAsync: (url: string) => Promise<{ scene: THREE.Object3D }> },
): Promise<THREE.Group | null> {
  const list: MapPropInstance[] = MAP_PROP_TABLE[map] || []
  if (!list.length) return null
  const group = new THREE.Group()
  group.name = 'map-props'
  const loader = makeGltfLoader()
  let loaded = 0
  let warned = false
  await Promise.all(list.map(async (inst, i) => {
    try {
      // inst.model already ends in .glb (generated table carries it).
      const gltf = await loader.loadAsync(`/maps/props/${map}/${inst.model}`)
      const root = gltf.scene
      root.name = `prop:${i}`
      root.userData.mapProp = inst
      root.position.set(inst.game[0], inst.game[2], -inst.game[1])
      root.quaternion.setFromRotationMatrix(
        qangleRotation(inst.angles[0], inst.angles[1] + inst.corr, inst.angles[2]))
      root.scale.setScalar(GAME_UNITS_PER_METRE)
      group.add(root)
      loaded++
    } catch (e) {
      // Table and asset directories are generated together, so a failure is
      // rare — but a silent skip hides exactly the kind of path bug that
      // once left every prop unloaded. Warn once per map.
      if (!warned) { warned = true; console.warn(`[map-props] ${map}: some prop models failed to load`, e) }
    }
  }))
  if (!loaded) return null
  return group
}

// The break event position is the destroyed entity's origin, which matches
// the placement origins to a fraction of a unit — but physics props can be
// pushed around before dying, so keep a little slack. Tight enough that one
// panel's break never hides its neighbours (the market panels sit ~31 game
// units apart).
const GAME_BREAK_RADIUS = 16

/** Hide the prop instances broken at or before playback time `t` (seconds
 * since round freeze start). Call on every playback tick; it only hides,
 * never un-hides (a prop stays broken for the rest of the round). */
export function applyPropBreaks(group: THREE.Object3D | null, breaks: PropBreak[] | undefined, t: number) {
  if (!group || !breaks?.length) return
  for (const root of group.children) {
    if (root.visible === false) continue
    const inst = (root.userData as { mapProp?: MapPropInstance }).mapProp
    if (!inst) continue
    for (const b of breaks) {
      if (b.t > t) continue
      const dx = b.x - inst.game[0]
      const dy = b.y - inst.game[1]
      const dz = b.z - inst.game[2]
      if (dx * dx + dy * dy + dz * dz < GAME_BREAK_RADIUS * GAME_BREAK_RADIUS) {
        root.visible = false
        break
      }
    }
  }
}

/** Restore every prop instance (new round / seek backwards). */
export function resetPropBreaks(group: THREE.Object3D | null) {
  if (!group) return
  for (const root of group.children) root.visible = true
}
