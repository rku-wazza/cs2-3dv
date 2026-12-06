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
 * transforms. Returns a Group for the SCENE (NOT the map object — the
 * chunk PVS rewrites mesh.visible on the meshes it tracks, which would
 * resurrect break-hidden panels; see applyPropBreaks). The caller runs
 * convertMapMaterial on its meshes so the baked lighting still matches
 * the map. Null when the map has no prop table. */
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
      // *_remainder models are the broken-state pieces (jagged top-edge
      // planks): hidden until a break event reveals them.
      const remainder = inst.model.includes('_remainder')
      root.userData.remainder = remainder
      root.visible = !remainder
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
// panel's break never hides its neighbours. Remainders sit ±32 game units
// from their breakable panel's origin (the jagged top corners of the pane),
// so they get their own, larger reveal radius.
const GAME_BREAK_RADIUS = 16
const REMAINDER_REVEAL_RADIUS = 40

/** Apply the breaks at or before playback time `t` (seconds since round
 * freeze start): breakable panels HIDE, their broken-state *_remainder
 * pieces REVEAL. Call on every playback tick; each direction is one-way
 * within a round. Logs each match once (round-load counts are logged in
 * playback/step.ts). */
export function applyPropBreaks(group: THREE.Object3D | null, breaks: PropBreak[] | undefined, t: number) {
  if (!group || !breaks?.length) return
  for (const root of group.children) {
    const inst = (root.userData as { mapProp?: MapPropInstance }).mapProp
    if (!inst) continue
    const remainder = (root.userData as { remainder?: boolean }).remainder === true
    // Already in the post-break state for this root — one-way per round.
    if (root.visible === remainder) continue
    for (const b of breaks) {
      if (b.t > t) continue
      const dx = b.x - inst.game[0]
      const dy = b.y - inst.game[1]
      const dz = b.z - inst.game[2]
      const r = remainder ? REMAINDER_REVEAL_RADIUS : GAME_BREAK_RADIUS
      if (dx * dx + dy * dy + dz * dz < r * r) {
        root.visible = remainder
        console.log(`[prop-breaks] ${inst.model} ${remainder ? 'revealed' : 'hidden'} @t=${b.t} (${b.x},${b.y},${b.z})`)
        break
      }
    }
  }
}

/** Restore every prop instance to its pre-break state (new round / seek
 * backwards): panels visible, remainder pieces hidden. */
export function resetPropBreaks(group: THREE.Object3D | null) {
  if (!group) return
  for (const root of group.children) {
    root.visible = (root.userData as { remainder?: boolean }).remainder !== true
  }
}
