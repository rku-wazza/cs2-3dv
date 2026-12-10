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
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { MAP_PROP_TABLE } from './mapPropsData'

export type MapPropInstance = {
  /** Model file under /maps/props/<map>/ (with path, without .vmdl). */
  model: string
  /** Entity origin in game units (x, y, z). */
  game: [number, number, number]
  /** Entity angles as Source QAngle (pitch, yaw, roll) in degrees. */
  angles: [number, number, number]
  /** Entity scales (sx, sy, sz) — omitted when [1, 1, 1]. */
  scale?: [number, number, number]
  classname: string
}

/** One placed copy inside a per-model InstancedMesh (see loadMapProps). */
type InstancedProp = {
  inst: MapPropInstance
  /** *_remainder piece (revealed by a break instead of hidden). */
  remainder: boolean
  mesh: THREE.InstancedMesh
  index: number
  /** Current visibility state (mirrors root.visible of the old design). */
  visible: boolean
  /** Unmodified instance matrix, restored by resetPropBreaks. */
  base: THREE.Matrix4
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

// Source2Viewer-CLI exports every .glb (world maps and .vmdl props alike)
// with the fixed axis mapping glb = (src_y, src_z, src_x), scaled to
// metres. Converting GLB local space into Source entity space is therefore
// one universal rotation — the right factor below — and the entity QAngle
// then applies game-true with NO per-model correction. (Applied via
// R_qangle · basis: the basis maps GLB local -> entity space first, then
// the QAngle rotates that into the world.)
const GLB_TO_ENTITY_BASIS = new THREE.Matrix4().makeRotationY(Math.PI / 2)

/** Viewer-frame rotation for a Source QAngle (degrees). */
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

// Props a demo can DESTROY must stay independent objects: applyPropBreaks
// hides the destroyed panel and reveals its *_remainder pieces, and that
// visibility is per entity. Everything else is static scenery, and those get
// merged into world-space meshes grouped by material — de_inferno places 433
// entity props (89 unique models) that previously cost one draw call per
// mesh. Merging is safe because the bake bakes into the merged geometry
// (world-space normals already applied).
const DYNAMIC_MODEL_RE = /break|_remainder|window|glass|vent|shutter|pane|door|screen|awning|flag|banner|graffiti|wall_hole|pot|chalice|vase|jar|jug|bottle|cup|plate|bowl|pizza|food|watermelon|pumpkin|melon|chicken|bird|fish|bread|cheese|apple|orange/i
// prop_physics_multiplayer / prop_dynamic cover most of the scenery on
// Inferno (507 + 113 of the 666 placed entities): they CAN be moved by the
// physics engine but never are in a demo replay, so they are batched. Only
// the destroyable/toggleable classes stay independent objects.
const DYNAMIC_CLASS_RE = /^(func_breakable|prop_door_rotating|prop_dynamic_override)$/i
/** Spatial cell for merged batches: one mesh per (material, cell) so the
 * chunk PVS / detail cull still get sensible per-region bounding spheres. */
// Static prop batches are merged per (material, cell). Keep the cell small
// enough that a batch's world extent stays under ChunkPvs's PVS_MAX_DIM so
// occlusion culling can still drop whole batches behind walls.
const STATIC_CELL_SIZE = 1024

function isDynamicProp(inst: MapPropInstance): boolean {
  if (inst.model.includes('_remainder')) return true
  if (DYNAMIC_CLASS_RE.test(inst.classname)) return true
  return DYNAMIC_MODEL_RE.test(inst.model)
}

/** Entity placement in viewer space (game -> viewer, metres -> game units). */
function placementMatrix(inst: MapPropInstance): THREE.Matrix4 {
  const q = new THREE.Quaternion().setFromRotationMatrix(
    qangleRotation(inst.angles[0], inst.angles[1], inst.angles[2]).multiply(GLB_TO_ENTITY_BASIS))
  const s = inst.scale
  const sc = s
    ? new THREE.Vector3(s[1] * GAME_UNITS_PER_METRE, s[2] * GAME_UNITS_PER_METRE, s[0] * GAME_UNITS_PER_METRE)
    : new THREE.Vector3(GAME_UNITS_PER_METRE, GAME_UNITS_PER_METRE, GAME_UNITS_PER_METRE)
  return new THREE.Matrix4().compose(
    new THREE.Vector3(inst.game[0], inst.game[2], -inst.game[1]), q, sc)
}

/** Load a map's entity prop models and place them at their entity
 * transforms. Returns a Group for the SCENE (NOT the map object — the
 * chunk PVS rewrites mesh.visible on the meshes it tracks, which would
 * resurrect break-hidden panels; see applyPropBreaks). Props keep their own
 * GLTF materials and the scene's hemi + sun lighting. Null when the map has
 * no prop table. */
export async function loadMapProps(
  map: string,
  makeGltfLoader: () => { loadAsync: (url: string) => Promise<{ scene: THREE.Object3D }> },
): Promise<THREE.Group | null> {
  const list: MapPropInstance[] = MAP_PROP_TABLE[map] || []
  if (!list.length) return null
  const group = new THREE.Group()
  group.name = 'map-props'
  // Keep every entity placement (including statically batched scenery) so
  // break diagnostics can report the true nearest prop, not just the dynamic
  // instances that applyPropBreaks can hide.
  group.userData.propInstances = list
  const loader = makeGltfLoader()
  let loaded = 0
  let warned = false
  // Parse each UNIQUE model once, then clone per instance. The table lists
  // every entity, and the same model file repeats for each placed copy
  // (de_inferno: 460 instances from 89 unique models) — one loadAsync per
  // instance re-decoded every model's textures up to ~12x, which spiked the
  // load peak hard enough to OOM-kill the app on prop-heavy maps. Clones
  // share geometry, materials and textures with the template; the load
  // pool caps concurrency so parse spikes don't stack (memory safety).
  const templates = new Map<string, Promise<THREE.Object3D>>()
  const loadTemplate = (model: string) => {
    let p = templates.get(model)
    if (!p) {
      p = loader.loadAsync(`/maps/props/${map}/${model}`).then(g => g.scene)
      templates.set(model, p)
    }
    return p
  }
  const urls = [...new Set(list.map(i => i.model))]
  const POOL = 6
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(POOL, urls.length) }, async () => {
    while (cursor < urls.length) {
      const model = urls[cursor++]
      try {
        await loadTemplate(model)
      } catch (e) {
        if (!warned) { warned = true; console.warn(`[map-props] ${map}: some prop models failed to load`, e) }
      }
    }
  }))
  // Static scenery accumulator: material + spatial cell -> geometries.
  const batches = new Map<string, { material: THREE.Material; geoms: THREE.BufferGeometry[] }>()
  const addStatic = (inst: MapPropInstance, template: THREE.Object3D) => {
    template.updateMatrixWorld(true)
    const world = placementMatrix(inst)
    const mw = new THREE.Matrix4()
    template.traverse(obj => {
      const mesh = obj as THREE.Mesh
      if (!mesh.isMesh || !mesh.geometry) return
      if (Array.isArray(mesh.material)) return // multi-material: keep it simple
      const src = mesh.geometry as THREE.BufferGeometry
      const pos = src.getAttribute('position')
      if (!pos) return
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', pos.clone())
      const nrm = src.getAttribute('normal')
      if (nrm) g.setAttribute('normal', nrm.clone())
      const uv = src.getAttribute('uv')
      if (uv) g.setAttribute('uv', uv.clone())
      if (src.index) g.setIndex(src.index.clone())
      else {
        const idx = new Uint32Array(pos.count)
        for (let i = 0; i < idx.length; i++) idx[i] = i
        g.setIndex(new THREE.BufferAttribute(idx, 1))
      }
      mw.multiplyMatrices(world, mesh.matrixWorld)
      g.applyMatrix4(mw)
      if (!g.getAttribute('normal')) g.computeVertexNormals()
      if (!g.getAttribute('uv')) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(pos.count * 2), 2))
      g.computeBoundingSphere()
      const c = g.boundingSphere?.center ?? new THREE.Vector3().setFromMatrixPosition(world)
      const cell = `${Math.floor(c.x / STATIC_CELL_SIZE)}_${Math.floor(c.z / STATIC_CELL_SIZE)}`
      const key = `${mesh.material.uuid}|${cell}`
      let b = batches.get(key)
      if (!b) { b = { material: mesh.material as THREE.Material, geoms: [] }; batches.set(key, b) }
      b.geoms.push(g)
    })
  }
  const dynamic: { inst: MapPropInstance; template: THREE.Object3D; remainder: boolean }[] = []
  await Promise.all(list.map(async (inst) => {
    try {
      // inst.model already ends in .glb (generated table carries it).
      const template = await loadTemplate(inst.model)
      if (!isDynamicProp(inst)) { addStatic(inst, template); return }
      dynamic.push({ inst, template, remainder: inst.model.includes('_remainder') })
    } catch (e) {
      // Table and asset directories are generated together, so a failure is
      // rare — but a silent skip hides exactly the kind of path bug that
      // once left every prop unloaded. Warn once per map.
      if (!warned) { warned = true; console.warn(`[map-props] ${map}: some prop models failed to load`, e) }
    }
  }))

  // Destroyable/toggleable props: one InstancedMesh per (model, child mesh).
  // A break flips ONE instance by zeroing its matrix, so the per-entity
  // visibility behaviour survive at 1/50th of the draw calls (de_inferno
  // places 433 entities; unmerged that was 600+ calls). Baking happens once
  // per InstancedMesh — instances share the geometry, which is why the light
  // bake on rotated copies is approximate (they are small clutter props).
  const byModel = new Map<string, typeof dynamic>()
  for (const d of dynamic) {
    const a = byModel.get(d.inst.model)
    if (a) a.push(d)
    else byModel.set(d.inst.model, [d])
  }
  const instancedProps: InstancedProp[] = []
  const mw = new THREE.Matrix4()
  const ZERO = new THREE.Vector3(0, 0, 0)
  for (const entries of byModel.values()) {
    const template = entries[0].template
    template.updateMatrixWorld(true)
    const meshList: THREE.Mesh[] = []
    template.traverse(o => {
      const m = o as THREE.Mesh
      if (m.isMesh && !Array.isArray(m.material)) meshList.push(m)
    })
    for (const child of meshList) {
      const geo = child.geometry.clone()
      const mat = child.material as THREE.Material
      const im = new THREE.InstancedMesh(geo, mat, entries.length)
      im.name = 'prop-inst:' + (mat.name || 'material')
      im.castShadow = im.receiveShadow = false
      // Instances start with _remainder copies scaled to zero; the bounding
      // sphere computed below therefore does not cover their revealed size,
      // so Three's frustum test could cull the whole batch once a remainder
      // appears. These batches are few and small — skip frustum culling.
      im.frustumCulled = false
      const base: THREE.Matrix4[] = []
      for (let k = 0; k < entries.length; k++) {
        const d = entries[k]
        mw.multiplyMatrices(placementMatrix(d.inst), child.matrixWorld)
        base.push(mw.clone())
        im.setMatrixAt(k, d.remainder ? mw.clone().scale(ZERO) : mw)
        instancedProps.push({ inst: d.inst, remainder: d.remainder, mesh: im, index: k, visible: !d.remainder, base: base[k] })
      }
      im.instanceMatrix.needsUpdate = true
      im.computeBoundingSphere()
      group.add(im)
      loaded++
    }
  }
  group.userData.instancedProps = instancedProps
  for (const b of batches.values()) {
    if (!b.geoms.length) continue
    const merged = mergeGeometries(b.geoms, false)
    for (const g of b.geoms) g.dispose()
    if (!merged) continue
    merged.computeBoundingSphere()
    const mesh = new THREE.Mesh(merged, b.material)
    mesh.name = 'prop-batch:' + (b.material.name || 'mat')
    mesh.matrixAutoUpdate = false
    group.add(mesh)
    loaded++
  }
  if (!loaded) return null
  console.log(`[map-props] ${map}: ${loaded} draw objects (${batches.size} batches, ${list.length} entities)`)
  return group
}

// The break event position is the destroyed entity's origin, which matches
// the placement origins to a fraction of a unit — but physics props can be
// pushed around before dying, so keep a little slack. Tight enough that one
// panel's break never hides its neighbours. Remainders sit ±32 game units
// from their breakable panel's origin (the jagged top corners of the pane),
// so they get their own, larger reveal radius.
const GAME_BREAK_RADIUS = 36
const REMAINDER_REVEAL_RADIUS = 48
// Break events already checked for a match (matched or not) — keeps the
// diagnostic scan to one pass per event per round. Cleared by reset.
const checkedBreakEvents = new Set<string>()
const breakKey = (b: PropBreak) => `${b.t}|${b.x}|${b.y}|${b.z}`

/** Apply the breaks at or before playback time `t` (seconds since round
 * freeze start): breakable panels HIDE, their broken-state *_remainder
 * pieces REVEAL. Call on every playback tick; each direction is one-way
 * within a round. Logs each match once (round-load counts are logged in
 * playback/step.ts). */
export function applyPropBreaks(group: THREE.Object3D | null, breaks: PropBreak[] | undefined, t: number) {
  if (!group || !breaks?.length) return
  applyInstancedBreaks(group, breaks, t)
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
  checkedBreakEvents.clear()
  resetInstancedBreaks(group)
  for (const root of group.children) {
    root.visible = (root.userData as { remainder?: boolean }).remainder !== true
  }
}

const ZERO_VEC = new THREE.Vector3(0, 0, 0)

/** Break handling for the instanced prop copies: hiding is a zero-scale
 * instance matrix, so one InstancedMesh serves every placed copy. */
function applyInstancedBreaks(group: THREE.Object3D, breaks: PropBreak[], t: number) {
  const list = (group.userData as { instancedProps?: InstancedProp[] }).instancedProps
  if (!list?.length) return
  const dirty = new Set<THREE.InstancedMesh>()
  for (const e of list) {
    // Already in the post-break state for this instance — one-way per round.
    if (e.visible === e.remainder) continue
    for (const b of breaks) {
      if (b.t > t) continue
      const dx = b.x - e.inst.game[0]
      const dy = b.y - e.inst.game[1]
      const dz = b.z - e.inst.game[2]
      const r = e.remainder ? REMAINDER_REVEAL_RADIUS : GAME_BREAK_RADIUS
      if (dx * dx + dy * dy + dz * dz < r * r) {
        e.visible = e.remainder
        e.mesh.setMatrixAt(e.index, e.remainder ? e.base : e.base.clone().scale(ZERO_VEC))
        dirty.add(e.mesh)
        console.log(`[prop-breaks] ${e.inst.model} ${e.remainder ? 'revealed' : 'hidden'} @t=${b.t} (${b.x},${b.y},${b.z})`)
        break
      }
    }
  }
  for (const m of dirty) m.instanceMatrix.needsUpdate = true
  // Diagnose break events that never matched a prop: log the nearest prop
  // distance once so a radius/coordinate mismatch is visible in the console.
  // Scan ALL placements, not just the instanced ones — breakables batched as
  // static scenery still count as a coordinate match.
  const all = (group.userData as { propInstances?: MapPropInstance[] }).propInstances ?? []
  for (const b of breaks) {
    if (b.t > t) continue
    const key = breakKey(b)
    if (checkedBreakEvents.has(key)) continue
    checkedBreakEvents.add(key)
    let nearest2 = Infinity
    let nearestModel = '(none)'
    for (const e of all) {
      if (e.model.includes('_remainder')) continue
      const dx = b.x - e.game[0]
      const dy = b.y - e.game[1]
      const dz = b.z - e.game[2]
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 < nearest2) { nearest2 = d2; nearestModel = e.model }
    }
    if (nearest2 > GAME_BREAK_RADIUS * GAME_BREAK_RADIUS) {
      console.log(`[prop-breaks] UNMATCHED @t=${b.t} (${b.x},${b.y},${b.z}) nearest ${nearestModel} ${Math.sqrt(nearest2).toFixed(1)}u > ${GAME_BREAK_RADIUS}u`)
    } else {
      console.log(`[prop-breaks] event @t=${b.t} (${b.x},${b.y},${b.z}) -> ${nearestModel} ${Math.sqrt(nearest2).toFixed(1)}u`)
    }
  }
}

function resetInstancedBreaks(group: THREE.Object3D) {
  const list = (group.userData as { instancedProps?: InstancedProp[] }).instancedProps
  if (!list?.length) return
  const dirty = new Set<THREE.InstancedMesh>()
  for (const e of list) {
    e.visible = !e.remainder
    e.mesh.setMatrixAt(e.index, e.remainder ? e.base.clone().scale(ZERO_VEC) : e.base)
    dirty.add(e.mesh)
  }
  for (const m of dirty) m.instanceMatrix.needsUpdate = true
}
