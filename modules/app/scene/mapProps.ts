// Map prop instances: breakable window/vent panels that VRF's world GLB
// export omits (they are prop model entities, not world brushes — the map
// only ships the wall holes they cover). Placements come from the map VPK's
// decompiled entity list (default_ents.vents): origin in game units, yaw in
// degrees around the game +Z (up) axis.
//
// game -> viewer mapping (same as the packed map GLB):
//   viewer = (game_x, game_z, -game_y), scale = 39.3701 (inches per metre),
//   and the yaw becomes a THREE rotation.y with the same sign.
import * as THREE from 'three'

export type MapPropInstance = {
  /** Model file name under /maps/props/<map>/ (without .glb). */
  model: string
  /** Entity origin in game units (x, y, z). */
  game: [number, number, number]
  /** Entity yaw in degrees (rotation about the game +Z / up axis). */
  yawDeg: number
  /** Model-frame correction in degrees added to yawDeg. VRF exports each
   * model with its own forward-axis convention, so this differs per model:
   * the CT->B sheetmetal cover and the shutter models need -90, while the
   * B-side cover is authored already aligned with the entity yaw (0).
   * Calibrated visually against the in-game panels. */
  corrDeg?: number
}

const MAP_PROPS: Record<string, MapPropInstance[]> = {
  de_mirage: [
    // CT->B wall hole steel vent ("the vent" — sheetmetal cover).
    { model: 'wall_hole_cover_sheetmetal', game: [-1336, -974, -132], yawDeg: 270, corrDeg: -90 },
    // B-side wall hole steel vent.
    { model: 'wall_hole_b_cover_sheetmetal', game: [-1172, -432, -24], yawDeg: 180, corrDeg: 0 },
    // Market window: breakable middle shutter panel + the two fixed remainders.
    { model: 'shutter_window_l_breakable', game: [-1919, -270, -72], yawDeg: 348.5, corrDeg: -90 },
    { model: 'shutter_window_l_remainder', game: [-1888, -276, -72], yawDeg: 258.5, corrDeg: -90 },
    { model: 'shutter_window_r_remainder', game: [-1952, -276, -72], yawDeg: 271.5, corrDeg: -90 },
  ],
}

const GAME_UNITS_PER_METRE = 39.3701

/** Load a map's breakable prop models and place them at their entity
 * transforms. Returns a Group to add INTO the map object (before material
 * conversion / collision merging), or null when the map has no prop table. */
export async function loadMapProps(
  map: string,
  makeGltfLoader: () => { loadAsync: (url: string) => Promise<{ scene: THREE.Object3D }> },
): Promise<THREE.Group | null> {
  const list = MAP_PROPS[map]
  if (!list?.length) return null
  const group = new THREE.Group()
  group.name = 'map-props'
  const loader = makeGltfLoader()
  for (const inst of list) {
    try {
      const gltf = await loader.loadAsync(`/maps/props/${map}/${inst.model}.glb`)
      const root = gltf.scene
      root.name = `prop:${inst.model}`
      root.position.set(inst.game[0], inst.game[2], -inst.game[1])
      root.rotation.y = ((inst.yawDeg + (inst.corrDeg ?? 0)) * Math.PI) / 180
      root.scale.setScalar(GAME_UNITS_PER_METRE)
      group.add(root)
    } catch (e) {
      console.warn(`[map-props] could not load ${map}/${inst.model}`, e)
    }
  }
  return group.children.length ? group : null
}
