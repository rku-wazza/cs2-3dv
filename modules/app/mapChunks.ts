import * as THREE from 'three'
import { acceleratedRaycast } from 'three-mesh-bvh'

// Map chunking: material-joined map meshes span the whole map, so Three's
// frustum culling can never reject them — the full ~1.2M triangles raster
// every frame (1.01M on de_mirage, including 242k alpha-tested foliage).
// Split anything big AND map-spanning: > MAP_CHUNK_MIN_TRIS with a world XZ
// bounding span beyond MAP_CHUNK_MIN_SPAN (a localized prop stays one mesh —
// splitting it only multiplied draw calls). Cells merge into one remainder
// mesh per source when small, so draw calls stay bounded while frustum
// culling finally rejects whole cells.
const MAP_CHUNK_SIZE = 1000
// Thresholds tuned for the balanced-power profile: 1000u cells keep chunk
// bounds small enough for PVS to test and hide (the old 1500u cells produced
// 145 chunks over the 1800u PVS maxDim limit, i.e. ~397k triangles that could
// never be culled), while the 6500-tri merge floor keeps draw calls bounded.
const MAP_CHUNK_MIN_TRIS = 12000
const MAP_CHUNK_MIN_SPAN = 2000
// Cells below this triangle count merge into ONE remainder mesh per source
// mesh instead of emitting another draw call each.
const MAP_CHUNK_MIN_CELL_TRIS = 6500

// Detail-only distance culling: ONLY explicit vegetation / small-prop mesh
// names are dropped past this radius from the camera. Name matching is
// deliberately narrow: the packed GLB merges EVERY same-material group into
// `agg_merge_*` nodes — including structural walls (sitebwall07a,
// mirage_plaster, brick_ext_04, concrete_ext_07) — so neither an
// `agg_merge` prefix nor a bounding-sphere size heuristic may be used:
// post-split wall cells are small and would pop out of distant sightlines.
// Structural walls/floors/buildings/arches/crates/scaffolding/tarps/gates
// never match these patterns and keep the full camera.far.
export const DETAIL_CULL_RADIUS = 2400
// Small placed clutter (bottles, lemons, bowls, planters) is invisible past
// this; the prop batches are big merged meshes so one test covers many props.
export const PROP_CULL_RADIUS = 1200
export type DetailCullEntry = { mesh: THREE.Mesh; x: number; y: number; z: number; r2: number }

// Small ground clutter only. Trees/palms/canopies are deliberately NOT here:
// they are large landmarks on Ancient/Mirage/Inferno, and distance-culling a
// whole tree made it vanish and reappear across a sightline (the old pattern
// matched tree|palm|branch|bark, so every tree popped at 2400u).
const DETAIL_NAME_RE = /(flower|bush|grass|ivy|wire|cable|dish|lamp|porch_light|debris|trash|paper)/i
// Tree-sized props are never distance-culled. The packed map merges prims into
// generic agg_merge_* nodes, so the MATERIAL name carries the tree identity.
const TREE_NAME_RE = /(tree|palm|canopy|banyan|cypress|willow|olive|branch|bark|foliage|leaves)/i
const detailSphereCenter = new THREE.Vector3()
function isTreeLike(mesh: THREE.Mesh): boolean {
  if (TREE_NAME_RE.test(mesh.name)) return true
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  return mats.some(m => !!m && TREE_NAME_RE.test(m.name ?? ''))
}
function isDetailMesh(mesh: THREE.Mesh): boolean {
  // Never cull a tree/palm by distance.
  if (isTreeLike(mesh)) return false
  return DETAIL_NAME_RE.test(mesh.name)
}
function detailEntry(mesh: THREE.Mesh, geo: THREE.BufferGeometry, matrixWorld: THREE.Matrix4): DetailCullEntry | null {
  if (isTreeLike(mesh)) return null
  if (!geo.boundingSphere) geo.computeBoundingSphere()
  const sphere = geo.boundingSphere
  if (!sphere) return null
  detailSphereCenter.copy(sphere.center).applyMatrix4(matrixWorld)
  const radius = DETAIL_CULL_RADIUS
  return { mesh, x: detailSphereCenter.x, y: detailSphereCenter.y, z: detailSphereCenter.z, r2: (radius + sphere.radius) ** 2 }
}

/** Detail-cull entries for the placed map props (mapProps.ts). Prop batches
 *  are scene-space meshes outside the map object, so they are collected
 *  separately and appended to api.detailCullMeshes. Small clutter drops past
 *  PROP_CULL_RADIUS; nothing structural lives in this group. */
export function collectPropCullEntries(group: THREE.Object3D): DetailCullEntry[] {
  const out: DetailCullEntry[] = []
  group.updateMatrixWorld(true)
  group.traverse(o => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh || !mesh.geometry) return
    // Trees/palms stay resident: popping them across a sightline is far more
    // visible than their draw cost.
    if (isTreeLike(mesh)) return
    const inst = mesh as THREE.InstancedMesh
    let sphere: THREE.Sphere | null
    if ((inst as unknown as { isInstancedMesh?: boolean }).isInstancedMesh) {
      // InstancedMesh.geometry is ONE instance in local space: its bounding
      // sphere sits at the origin, so the cull sphere for a palm/bush
      // instanced across the map ended up at (0,0,0) and the whole batch was
      // dropped whenever the camera left the map centre. Use the
      // instance-aware sphere instead.
      inst.computeBoundingSphere()
      sphere = inst.boundingSphere
    } else {
      const geo = mesh.geometry
      if (!geo.boundingSphere) geo.computeBoundingSphere()
      sphere = geo.boundingSphere
    }
    if (!sphere) return
    detailSphereCenter.copy(sphere.center).applyMatrix4(mesh.matrixWorld)
    const radius = (mesh.material as THREE.Material)?.transparent ? PROP_CULL_RADIUS * 0.5 : PROP_CULL_RADIUS
    out.push({ mesh, x: detailSphereCenter.x, y: detailSphereCenter.y, z: detailSphereCenter.z, r2: (radius + sphere.radius) ** 2 })
  })
  return out
}

/** PVS entries for the STATIC prop batches only (breakable props keep their
 *  per-instance visibility and must never be hidden by occlusion). */
export function collectPropPvsEntries(group: THREE.Object3D): PvsEntry[] {
  const out: PvsEntry[] = []
  group.updateMatrixWorld(true)
  group.traverse(o => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh || !mesh.geometry || !mesh.name.startsWith('prop-batch:')) return
    const geo = mesh.geometry
    if (!geo.boundingBox) geo.computeBoundingBox()
    if (!geo.boundingBox) return
    const box = geo.boundingBox.clone().applyMatrix4(mesh.matrixWorld)
    const size = box.getSize(new THREE.Vector3())
    out.push({ mesh, box, maxDim: Math.max(size.x, size.y, size.z) })
  })
  return out
}

const chunkCentroid = new THREE.Vector3()
const chunkOrigin = new THREE.Vector3()

// Returns the detail-cull entries for every tagged mesh (alpha-tested MASK
// material or an agg_merge_* small-prop group). Entries carry the world
// bounding-sphere center and a squared cull radius (camera distance limit
// including the mesh's own radius); App toggles mesh.visible against them
// each frame before renderer.render.
export type PvsEntry = { mesh: THREE.Mesh; box: THREE.Box3; maxDim: number }
export type ChunkMapResult = { detail: DetailCullEntry[]; structural: PvsEntry[] }
export function chunkMapMeshes(root: THREE.Object3D): ChunkMapResult {
  const detail: DetailCullEntry[] = []
  const structural: PvsEntry[] = []
  const splits: THREE.Mesh[] = []
  root.traverse(o => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh || !mesh.parent) return
    const geo = mesh.geometry
    // Detail tagging first (MASK material or merged small prop) — chunks
    // inherit the flag from the source below.
    const detailCull = isDetailMesh(mesh)
    mesh.userData.detailCull = detailCull
    if (detailCull) {
      // Masked/prop detail draws AFTER all structural opaque geometry so its
      // depth-tested fragments only touch pixels the structure already wrote.
      mesh.renderOrder = 1
    }
    const splittable = !!geo.index && !geo.groups.length && !Array.isArray(mesh.material)
    if (splittable && geo.index!.count / 3 > MAP_CHUNK_MIN_TRIS) {
      // Localized props (XZ span under the threshold) cull fine whole; the
      // bounding box is in local space so measure it through matrixWorld.
      geo.computeBoundingBox()
      const bb = geo.boundingBox!
      chunkCentroid.set(bb.max.x - bb.min.x, 0, bb.max.z - bb.min.z).applyMatrix4(mesh.matrixWorld)
      chunkOrigin.set(bb.min.x, 0, bb.min.z).applyMatrix4(mesh.matrixWorld)
      if (Math.abs(chunkCentroid.x - chunkOrigin.x) < MAP_CHUNK_MIN_SPAN && Math.abs(chunkCentroid.z - chunkOrigin.z) < MAP_CHUNK_MIN_SPAN) {
        // Stays whole: one entry with its own sphere (detail → distance
        // cull, structural → ChunkPvs).
        if (detailCull) { const entry = detailEntry(mesh, geo, mesh.matrixWorld); if (entry) detail.push(entry) }
        else { const entry = pvsEntry(mesh, geo, mesh.matrixWorld); if (entry) structural.push(entry) }
        return
      }
      // World-spanning: split into per-cell chunks (tagged in emit below);
      // the source mesh is removed, so it gets no entry of its own.
      splits.push(mesh)
      return
    }
    // Not splittable (multi-material groups, sub-threshold, missing index):
    // stays whole — one entry with its own sphere.
    {
      if (detailCull) { const entry = detailEntry(mesh, geo, mesh.matrixWorld); if (entry) detail.push(entry) }
      else { const entry = pvsEntry(mesh, geo, mesh.matrixWorld); if (entry) structural.push(entry) }
    }
  })
  for (const mesh of splits) {
    const geo = mesh.geometry
    const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined
    if (!pos) continue
    // Bucket triangles by world-space centroid over the XZ grid.
    const buckets = new Map<number, number[]>()
    const idx = geo.index!
    const matrix = mesh.matrixWorld
    for (let i = 0; i < idx.count; i += 3) {
      let cx = 0, cz = 0
      for (let k = 0; k < 3; k++) {
        chunkCentroid.fromBufferAttribute(pos as THREE.BufferAttribute, idx.getX(i + k)).applyMatrix4(matrix)
        cx += chunkCentroid.x; cz += chunkCentroid.z
      }
      // Floor(sum/3 / size) packs into a numeric key: cellX << 16 | cellZ (offset to keep positives).
      const key = ((Math.floor(cx / (3 * MAP_CHUNK_SIZE)) + 512) << 16) | (Math.floor(cz / (3 * MAP_CHUNK_SIZE)) + 512)
      let list = buckets.get(key)
      if (!list) { list = []; buckets.set(key, list) }
      list.push(idx.getX(i), idx.getX(i + 1), idx.getX(i + 2))
    }
    const parent = mesh.parent!
    const material = mesh.material as THREE.Material
    const occluder = mesh.userData.audioOccluder
    const detailCull = mesh.userData.detailCull === true
    const emit = (indices: number[]) => {
      const chunkGeo = new THREE.BufferGeometry()
      for (const name of Object.keys(geo.attributes)) chunkGeo.setAttribute(name, geo.getAttribute(name))
      chunkGeo.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1))
      computeIndexedBounds(chunkGeo)
      const chunk = new THREE.Mesh(chunkGeo, material)
      chunk.matrixAutoUpdate = false
      chunk.matrix.copy(mesh.matrix)
      chunk.raycast = acceleratedRaycast
      chunk.userData.audioOccluder = occluder
      chunk.userData.detailCull = detailCull
      if (detailCull) {
        chunk.renderOrder = 1
        const entry = detailEntry(chunk, chunkGeo, mesh.matrixWorld)
        if (entry) detail.push(entry)
      } else {
        const entry = pvsEntry(chunk, chunkGeo, mesh.matrixWorld)
        if (entry) structural.push(entry)
      }
      parent.add(chunk)
    }
    parent.remove(mesh)
    // Dense cells become individual cullable chunks; sparse leftovers merge
    // into 2x2-cell remainder groups per source. A single whole-map remainder
    // spanned up to 6000u and could never pass PVS maxDim, so its triangles
    // were permanently uncullable; 2x2 groups stay within ~2000-2500u.
    const remainder = new Map<number, number[]>()
    for (const [key, indices] of buckets) {
      if (indices.length / 3 >= MAP_CHUNK_MIN_CELL_TRIS) emit(indices)
      else {
        const skey = (((key >> 16) >> 1) << 16) | ((key & 0xffff) >> 1)
        let list = remainder.get(skey)
        if (!list) { list = []; remainder.set(skey, list) }
        for (const i of indices) list.push(i)
      }
    }
    for (const indices of remainder.values()) emit(indices)
  }
  return { detail, structural }
}

// BufferGeometry.computeBoundingBox/computeBoundingSphere iterate the FULL
// position attribute and ignore the index. Split chunks share the source's
// attributes with a subset index, so those calls produce bounds spanning the
// entire source mesh — which poisoned both per-chunk frustum culling and the
// PVS target points. Compute true bounds from the chunk's own triangles.
function computeIndexedBounds(geo: THREE.BufferGeometry) {
  const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined
  if (!pos) return
  const idx = geo.index
  const box = new THREE.Box3()
  const v = new THREE.Vector3()
  const count = idx ? idx.count : pos.count
  for (let i = 0; i < count; i++) {
    v.fromBufferAttribute(pos, idx ? idx.getX(i) : i)
    box.expandByPoint(v)
  }
  geo.boundingBox = box
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere())
}

/** World-space Box3 entry for the PVS (structural chunks). */
// Name-based never-cull guard (structural set pieces with odd silhouettes:
// tarps, gates, fences, wall holes) — these get no PVS entry and never hide.
const PVS_NEVER_CULL_RE = /(tarp|gate_door|fence|wall_hole)/i
const pvsBoxScratch = new THREE.Box3()
function pvsEntry(mesh: THREE.Mesh, geo: THREE.BufferGeometry, matrixWorld: THREE.Matrix4): PvsEntry | null {
  if (PVS_NEVER_CULL_RE.test(mesh.name)) return null
  if (!geo.boundingBox) geo.computeBoundingBox()
  if (!geo.boundingBox) return null
  const box = pvsBoxScratch.copy(geo.boundingBox).applyMatrix4(matrixWorld).clone()
  const size = box.getSize(new THREE.Vector3())
  return { mesh, box, maxDim: Math.max(size.x, size.y, size.z) }
}

// ---------------------------------------------------------------------------
// Coarse-grid PVS: conservative BVH cell occlusion for structural chunks.
//
// Design rules (learned from the mass-hide bug: sample points sitting inside
// walls/floors made every ray "blocked", hiding whole maps):
// - Ray ORIGINS: a small eye-height neighborhood around the quantized camera
//   (±40u XZ, ±20u Y). Any origin whose short down/up/side probe starts
//   inside solid geometry is DISCARDED; if too few survive, nothing hides.
// - Ray TARGETS: 15 points per chunk (8 Box3 corners + 6 face centers +
//   center, inset 2%). A ray counts as blocked only when the nearest
//   collision hit sits ≥96u BEFORE the target — hits from the chunk's OWN
//   triangles (which live inside the shared collision mesh) at ~rayDist
//   therefore never count as occluders.
// - A chunk hides ONLY when every surviving origin × every target ray is
//   blocked; a single unblocked ray keeps it visible (zero popped geometry).
// - The 900u near guard uses Box3.distanceToPoint (not sphere center), so
//   floors/walls touching the camera cell are never even tested.
// - Chunks whose Box3 max dimension exceeds PVS_MAX_DIM (wide unsplit
//   floors/skywalls) are never culled.
// - Cache is keyed by the quantized camera cell; a cell under construction
//   keeps everything visible.
// ---------------------------------------------------------------------------
const PVS_CELL_X = 256
const PVS_CELL_Y = 160
const PVS_CELL_Z = 256
const PVS_MIN_DIST = 900
// Large merged shells (sky walls, whole archways, long exterior walls) span
// many sightlines: one visible sample point from an eye inside the cell was
// enough to pop them under the old 2800u cap. Keep anything over 1200u visible.
const PVS_MAX_DIM = 1200
const PVS_MARGIN = 96
const PVS_BUDGET_MS = 1.8
const PVS_MAX_CELLS = 64
// Bump when the cell grid, ray tables or hide rules change: it is part of the
// IndexedDB cache key, so stale solved cells stop matching.
export const PVS_CACHE_VERSION = 2

const pvsDir = new THREE.Vector3()
const pvsEye = new THREE.Vector3()
const pvsTarget = new THREE.Vector3()
const pvsCenter = new THREE.Vector3()
const pvsHits: THREE.Intersection[] = []
// Eye-independent ray tables: a solved cell depends only on (cx, cy, cz).
// Origins cover the FULL 256x160x256 cell: a 3x3x3 grid at ±112u X/Z and
// ±64u Y (center, 8 corners, 6 face centers, 12 edge centers). A narrower
// neighborhood let a wall that blocks the eye be blocked from the cell's
// origins too, hiding a visible chunk (false cull at A-Site -> Jungle).
// Candidates that probe as solid (inside a floor/wall) are skipped.
const PVS_MAX_ORIGINS = 27
const PVS_ORIGIN_CANDIDATES: [number, number, number][] = []
for (const oy of [-64, 0, 64]) for (const ox of [-112, 0, 112]) for (const oz of [-112, 0, 112]) PVS_ORIGIN_CANDIDATES.push([ox, oy, oz])
// 15 coarse targets per chunk: 8 box corners (inset 2%) + 6 face centers +
// the box centre. Face centers close the gap where a ray slipped past a thin
// wall between corners and hid a visible chunk.
const PVS_TARGETS: [number, number, number][] = []
for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) PVS_TARGETS.push([sx, sy, sz])
for (const [sx, sy, sz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) PVS_TARGETS.push([sx, sy, sz])
PVS_TARGETS.push([0, 0, 0])

type PvsCell = {
  key: string
  done: boolean
  /** World-space centre of the 256x160x256 cell (all origins derive from it). */
  center: THREE.Vector3
  /** Indices into ChunkPvs.entries of the chunks this cell hides. */
  hidden: Set<number>
  /** Remaining entry indices to test (popped from the end). */
  queue: number[]
  origins: THREE.Vector3[]
  cursor: { entry: number; phase: 0 | 1; index: number } | null
}

// Surface samples of a 2..3 division grid: n=2 → 8 corners, n=3 → 26 surface
// points (all 27 grid points except the interior center). Keeps dense phase
// to <= 26 rays from ONE origin instead of 108.
const PVS_DENSE_FRACTIONS: Record<number, [number, number, number][]> = {}
function denseFractions(n: number): [number, number, number][] {
  let out = PVS_DENSE_FRACTIONS[n]
  if (out) return out
  out = PVS_DENSE_FRACTIONS[n] = []
  for (let ix = 0; ix < n; ix++) for (let iy = 0; iy < n; iy++) for (let iz = 0; iz < n; iz++) {
    const interior = ix > 0 && ix < n - 1 && iy > 0 && iy < n - 1 && iz > 0 && iz < n - 1
    if (interior) continue
    out.push([ix / (n - 1), iy / (n - 1), iz / (n - 1)])
  }
  return out
}

/** Stable tag for a prop-PVS entry set (part of the PVS cache key). */
export function propPvsTag(entries: PvsEntry[]): string {
  let h = 0x811c9dc5
  for (const entry of entries) {
    const pos = entry.mesh.geometry.getAttribute('position')
    const s = `${entry.mesh.name}:${pos ? pos.count : 0}:${entry.maxDim.toFixed(1)}`
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  }
  return `${entries.length}-${(h >>> 0).toString(36)}`
}

export class ChunkPvs {
  private raycaster = new THREE.Raycaster()
  private cells = new Map<string, PvsCell>()
  private appliedKey: string | null = null
  /** Called once per newly solved cell with its key and hidden entry indices. */
  onSolved: ((key: string, hidden: number[]) => void) | null = null

  constructor(private collision: THREE.Object3D, private entries: PvsEntry[]) {
    this.raycaster.firstHitOnly = true
  }

  get entryCount(): number {
    return this.entries.length
  }

  /** Restore every hidden mesh (used by benchmark harnesses for reference
   *  frames; harmless to call during normal playback). */
  showAll() {
    const prev = this.appliedKey ? this.cells.get(this.appliedKey) : undefined
    if (prev) this.setHiddenVisible(prev, true)
    this.appliedKey = null
  }

  private setHiddenVisible(cell: PvsCell, visible: boolean) {
    for (const index of cell.hidden) {
      const entry = this.entries[index]
      if (entry) entry.mesh.visible = visible
    }
  }

  private cellKey(px: number, py: number, pz: number): string {
    return `${Math.floor(px / PVS_CELL_X)},${Math.floor(py / PVS_CELL_Y)},${Math.floor(pz / PVS_CELL_Z)}`
  }

  private newCell(key: string, ix: number, iy: number, iz: number): PvsCell {
    return {
      key,
      done: false,
      center: new THREE.Vector3((ix + 0.5) * PVS_CELL_X, (iy + 0.5) * PVS_CELL_Y, (iz + 0.5) * PVS_CELL_Z),
      hidden: new Set(),
      queue: [],
      origins: [],
      cursor: null,
    }
  }

  private notifySolved(cell: PvsCell) {
    this.onSolved?.(cell.key, [...cell.hidden])
  }

  /** Blocked = the nearest collision hit sits ≥ PVS_MARGIN before the target
   *  (the chunk's own triangles at ~rayDist don't count). */
  private rayBlocked(target: THREE.Vector3): boolean {
    pvsDir.copy(target).sub(pvsEye)
    const rayDist = pvsDir.length()
    if (rayDist <= PVS_MARGIN) return false
    pvsDir.multiplyScalar(1 / rayDist)
    this.raycaster.set(pvsEye, pvsDir)
    this.raycaster.far = rayDist
    pvsHits.length = 0
    const hits = this.raycaster.intersectObject(this.collision, false, pvsHits)
    this.raycaster.far = Infinity
    return hits.length > 0 && hits[0].distance < rayDist - PVS_MARGIN
  }

  /** Resumable occluded test with a hard frame deadline. Returns true
   *  (occluded), false (visible) or null (aborted at deadline; cursor kept
   *  so the next frame continues from the same ray).
   *  Phase 1: coarse 15-point test from every surviving origin.
   *  Phase 2: dense surface grid (8 or 26 rays) from ONE nearest origin.
   *  Use Infinity as the deadline to solve without a frame budget. */
  private testEntry(entryIndex: number, cell: PvsCell, deadline: number): boolean | null {
    const cursor = cell.cursor!
    const origins = cell.origins
    const entry = this.entries[entryIndex]
    const box = entry.box
    let cast = false
    const overBudget = () => { if (!cast) return false; return performance.now() >= deadline }
    if (cursor.phase === 0) {
      const perOrigin = PVS_TARGETS.length
      const total = origins.length * perOrigin
      while (cursor.index < total) {
        if (overBudget()) return null
        const i = cursor.index
        pvsEye.copy(origins[Math.floor(i / perOrigin)])
        const [tx, ty, tz] = PVS_TARGETS[i % perOrigin]
        pvsTarget.set(
          box.min.x + (box.max.x - box.min.x) * (0.5 + 0.48 * tx),
          box.min.y + (box.max.y - box.min.y) * (0.5 + 0.48 * ty),
          box.min.z + (box.max.z - box.min.z) * (0.5 + 0.48 * tz))
        cast = true
        if (!this.rayBlocked(pvsTarget)) { cursor.index = i + 1; return false }
        cursor.index = i + 1
      }
      cursor.phase = 1
      cursor.index = 0
    }
    if (entry.maxDim < 400) return true
    const center = box.getCenter(pvsCenter)
    let nearest = origins[0]
    let best = nearest.distanceToSquared(center)
    for (let i = 1; i < origins.length; i++) {
      const d = origins[i].distanceToSquared(center)
      if (d < best) { best = d; nearest = origins[i] }
    }
    pvsEye.copy(nearest)
    const fractions = denseFractions(entry.maxDim > 700 ? 3 : 2)
    while (cursor.index < fractions.length) {
      if (overBudget()) return null
      const [fx, fy, fz] = fractions[cursor.index]
      pvsTarget.set(
        box.min.x + (box.max.x - box.min.x) * fx,
        box.min.y + (box.max.y - box.min.y) * fy,
        box.min.z + (box.max.z - box.min.z) * fz)
      cast = true
      const blocked = this.rayBlocked(pvsTarget)
      cursor.index++
      if (!blocked) return false
    }
    return true
  }

  /** Build (or rebuild) a cell's origin neighborhood + cull queue around the
   *  CELL CENTER (never the camera eye): a solved cell depends only on
   *  (cx, cy, cz), so it can be pre-warmed and cached across sessions. */
  private seedCell(cell: PvsCell) {
    const origins: THREE.Vector3[] = []
    for (const [ox, oy, oz] of PVS_ORIGIN_CANDIDATES) {
      if (origins.length >= PVS_MAX_ORIGINS) break
      const origin = new THREE.Vector3(cell.center.x + ox, cell.center.y + oy, cell.center.z + oz)
      // Discard only if the origin is enclosed by solid geometry on ALL six
      // axis directions within ~24u (inside a wall/prop shell). A point in
      // open air near a floor or wall has at least one open direction and
      // must stay: rejecting it left too few origins and caused false hides.
      let enclosed = 0
      for (const dir of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        pvsEye.copy(origin)
        pvsDir.set(dir[0], dir[1], dir[2])
        this.raycaster.set(pvsEye, pvsDir)
        this.raycaster.far = 24
        pvsHits.length = 0
        const hits = this.raycaster.intersectObject(this.collision, false, pvsHits)
        this.raycaster.far = Infinity
        if (hits.length > 0 && hits[0].distance < 24) enclosed++
      }
      if (enclosed < 6) origins.push(origin)
    }
    cell.origins = origins
    cell.queue.length = 0
    cell.cursor = null
    if (origins.length >= 3) {
      for (let i = 0; i < this.entries.length; i++) {
        const entry = this.entries[i]
        if (entry.maxDim > PVS_MAX_DIM) continue // wide floors/skywalls: never cull
        // Box-distance near guard: a chunk whose BOX reaches the cell center
        // is never tested (floors under the camera).
        if (entry.box.distanceToPoint(cell.center) <= PVS_MIN_DIST) continue
        cell.queue.push(i)
      }
    }
  }

  /** Solve a seeded cell completely (no frame budget). */
  private solveCell(cell: PvsCell) {
    if (cell.origins.length >= 3) {
      while (cell.queue.length) {
        const entryIndex = cell.queue[cell.queue.length - 1]
        if (!cell.cursor || cell.cursor.entry !== entryIndex) cell.cursor = { entry: entryIndex, phase: 0, index: 0 }
        const result = this.testEntry(entryIndex, cell, Infinity)
        if (result === null) break // defensive: Infinity never aborts
        if (result) cell.hidden.add(entryIndex)
        cell.queue.pop()
        cell.cursor = null
      }
    }
    cell.done = true
    cell.cursor = null
    this.notifySolved(cell)
  }

  update(px: number, py: number, pz: number) {
    const key = this.cellKey(px, py, pz)
    let cell = this.cells.get(key)
    if (!cell) {
      const ix = Math.floor(px / PVS_CELL_X), iy = Math.floor(py / PVS_CELL_Y), iz = Math.floor(pz / PVS_CELL_Z)
      cell = this.newCell(key, ix, iy, iz)
      this.seedCell(cell)
      this.cells.set(key, cell)
    } else {
      // Mark as most recently used.
      this.cells.delete(key)
      this.cells.set(key, cell)
    }
    if (!cell.done) {
      if (cell.origins.length >= 3) {
        // Hard per-frame deadline passed into the ray tests themselves: an
        // entry that runs out of time aborts mid-test, stays queued (cursor
        // resumes next frame) and the loop stops immediately.
        const deadline = performance.now() + PVS_BUDGET_MS
        while (cell.queue.length) {
          const entryIndex = cell.queue[cell.queue.length - 1]
          if (!cell.cursor || cell.cursor.entry !== entryIndex) cell.cursor = { entry: entryIndex, phase: 0, index: 0 }
          const result = this.testEntry(entryIndex, cell, deadline)
          if (result === null) break // stays on queue; resume next frame
          if (result) cell.hidden.add(entryIndex)
          cell.queue.pop()
          cell.cursor = null
        }
        if (!cell.queue.length) { cell.done = true; cell.cursor = null; this.notifySolved(cell) }
      } else {
        cell.done = true // too few valid origins: never hide
        this.notifySolved(cell)
      }
    }
    // Apply when the active cell changes; re-apply the active cell's set too
    // (addEntries invalidates it and a later solve can add hidden entries).
    if (cell.done) {
      if (this.appliedKey !== key) {
        const prev = this.appliedKey ? this.cells.get(this.appliedKey) : undefined
        if (prev) this.setHiddenVisible(prev, true)
        this.setHiddenVisible(cell, false)
        this.appliedKey = key
      } else {
        this.setHiddenVisible(cell, false)
      }
    } else if (this.appliedKey !== null && this.appliedKey !== key) {
      // Walking into an unbuilt 256u cell used to unhide EVERY occluded chunk
      // and leave the whole map visible until the new set converged: a full
      // map's worth of triangles plus a BVH burst, i.e. exactly the hitch felt
      // while free-camming. Keep the previous hidden set instead, and release
      // only the chunks the new cell will not re-decide (they sit inside the
      // near guard, so a stale hide would be visible).
      const prev = this.cells.get(this.appliedKey)
      if (prev) {
        if (cell.origins.length >= 3) {
          const reconsidered = new Set(cell.queue)
          for (const index of prev.hidden) if (!reconsidered.has(index)) { const e = this.entries[index]; if (e) e.mesh.visible = true }
        } else {
          this.setHiddenVisible(prev, true)
        }
      }
    }
    this.evictCells(key)
  }

  /** True when the cell containing (px,py,pz) is already solved. */
  isCellSolved(px: number, py: number, pz: number): boolean {
    return this.cells.get(this.cellKey(px, py, pz))?.done === true
  }

  /** Solve the cell containing (px,py,pz) completely, ignoring the per-frame
   *  deadline. Returns the new solved cell (key + hidden entry indices) when
   *  this call solved it; null when the cell was already solved. */
  prewarmPosition(px: number, py: number, pz: number): { key: string; hidden: number[] } | null {
    const key = this.cellKey(px, py, pz)
    let cell = this.cells.get(key)
    if (!cell) {
      const ix = Math.floor(px / PVS_CELL_X), iy = Math.floor(py / PVS_CELL_Y), iz = Math.floor(pz / PVS_CELL_Z)
      cell = this.newCell(key, ix, iy, iz)
      this.seedCell(cell)
      this.cells.set(key, cell)
    }
    if (cell.done) return null
    this.solveCell(cell)
    this.evictCells(key)
    return { key, hidden: [...cell.hidden] }
  }

  /** Solved cells as `cellKey -> hidden entry indices` (for the disk cache). */
  exportSolved(): Record<string, number[]> {
    const out: Record<string, number[]> = {}
    for (const [key, cell] of this.cells) if (cell.done) out[key] = [...cell.hidden]
    return out
  }

  /** Import previously solved cells (`cellKey -> hidden entry indices`). */
  importSolved(cells: Record<string, number[]>) {
    const keys = Object.keys(cells)
    // Newest records sit at the end; PVS_MAX_CELLS bounds the live map.
    for (let k = Math.max(0, keys.length - PVS_MAX_CELLS); k < keys.length; k++) {
      const key = keys[k]
      const match = /^(-?\d+),(-?\d+),(-?\d+)$/.exec(key)
      if (!match || this.cells.has(key)) continue
      const hidden = new Set<number>()
      for (const index of cells[key]) if (Number.isInteger(index) && index >= 0 && index < this.entries.length) hidden.add(index)
      const cell = this.newCell(key, Number(match[1]), Number(match[2]), Number(match[3]))
      cell.done = true
      cell.hidden = hidden
      this.cells.set(key, cell)
    }
  }

  /** Bound the cell cache: evict least-recently-used cells, never the active
   *  cell, and restore every mesh an evicted cell had hidden. */
  private evictCells(keepKey: string) {
    if (this.cells.size <= PVS_MAX_CELLS) return
    const activeHidden = this.appliedKey ? this.cells.get(this.appliedKey)?.hidden : undefined
    for (const [key, cell] of [...this.cells]) {
      if (this.cells.size <= PVS_MAX_CELLS) break
      if (key === keepKey || key === this.appliedKey) continue
      // An old cell's hidden set can overlap the active cell's set; only
      // restore meshes the active cell does not currently hide.
      for (const index of cell.hidden) if (!activeHidden?.has(index)) { const e = this.entries[index]; if (e) e.mesh.visible = true }
      this.cells.delete(key)
    }
  }

  /** Add entries after construction (prop batches are loaded after the map). */
  addEntries(entries: PvsEntry[]) {
    if (!entries.length) return
    for (const entry of entries) this.entries.push(entry)
    // Invalidate the built cells: their queues were seeded from the old list.
    for (const cell of this.cells.values()) {
      if (!cell.done) continue
      cell.done = false
      this.seedCell(cell)
    }
  }
}
