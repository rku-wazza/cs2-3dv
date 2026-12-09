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
const MAP_CHUNK_SIZE = 1500
// Thresholds tuned for the balanced-power profile: aggressive splitting
// (3500 tris) reached ~272 world draw calls for a frustum-cull win that
// didn't pay for the extra +80 calls, so only the largest map-spanning
// meshes split and cells merge harder (measured ~180-200 calls on
// de_mirage at representative POVs).
const MAP_CHUNK_MIN_TRIS = 12000
const MAP_CHUNK_MIN_SPAN = 2000
// Cells below this triangle count merge into ONE remainder mesh per source
// mesh instead of emitting another draw call each.
const MAP_CHUNK_MIN_CELL_TRIS = 5000

// Detail-only distance culling: ONLY explicit vegetation / small-prop mesh
// names are dropped past this radius from the camera. Name matching is
// deliberately narrow: the packed GLB merges EVERY same-material group into
// `agg_merge_*` nodes — including structural walls (sitebwall07a,
// mirage_plaster, brick_ext_04, concrete_ext_07) — so neither an
// `agg_merge` prefix nor a bounding-sphere size heuristic may be used:
// post-split wall cells are small and would pop out of distant sightlines.
// Structural walls/floors/buildings/arches/crates/scaffolding/tarps/gates
// and MASK fences never match these patterns and keep the full camera.far.
export const DETAIL_CULL_RADIUS = 2400
// Alpha-tested cutouts are the most expensive fill in the map (per-fragment
// discard, DoubleSide) and the least missed at range: TWO-SIDED leaf cards
// and wire fences contribute ~840k MASK triangles on de_inferno
// (inferno_metalgates_01a_base 450k, italy_hanging_clothes_1 118k,
// cress_plant_kit_01 117k) that used to survive to camera.far. They now drop
// well before the structural sightlines do.
export const DETAIL_CULL_RADIUS_MASK = 1600
// Small placed clutter (bottles, lemons, bowls, planters) is invisible past
// this; the prop batches are big merged meshes so one test covers many props.
export const PROP_CULL_RADIUS = 1200
export type DetailCullEntry = { mesh: THREE.Mesh; x: number; y: number; z: number; r2: number }

// Small ground clutter only. Trees/palms/canopies are deliberately NOT here:
// they are large landmarks on Ancient/Mirage/Inferno, and distance-culling a
// whole tree made it vanish and reappear across a sightline (the old pattern
// matched tree|palm|branch|bark, so every tree popped at 2400u).
const DETAIL_NAME_RE = /(flower|bush|grass|ivy|wire|cable|dish|lamp|porch_light|debris|trash|paper)/i
// Tree-sized props are never distance-culled, even when their material is an
// alpha-tested leaf cutout (materialIsMask used to drop them to 1600u). The
// packed map merges prims by material, so the MATERIAL name carries the tree
// identity even when the node is a generic agg_merge_*.
const TREE_NAME_RE = /(tree|palm|canopy|banyan|cypress|willow|olive|branch|bark|foliage|leaves)/i
const detailSphereCenter = new THREE.Vector3()
function materialIsMask(mesh: THREE.Mesh): boolean {
  const mat = mesh.material as THREE.Material | undefined
  return !!mat && !Array.isArray(mat) && (mat as THREE.MeshStandardMaterial).alphaTest > 0
}
function isTreeLike(mesh: THREE.Mesh): boolean {
  if (TREE_NAME_RE.test(mesh.name)) return true
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  return mats.some(m => !!m && TREE_NAME_RE.test(m.name ?? ''))
}
function isDetailMesh(mesh: THREE.Mesh): boolean {
  // Never cull a tree/palm by distance, whatever its material looks like.
  if (isTreeLike(mesh)) return false
  // name match OR an alpha-tested material (MASK cutout: gates, clothes lines,
  // plants whose merged node names never matched the pattern)
  return DETAIL_NAME_RE.test(mesh.name) || materialIsMask(mesh)
}
function detailEntry(mesh: THREE.Mesh, geo: THREE.BufferGeometry, matrixWorld: THREE.Matrix4): DetailCullEntry | null {
  if (isTreeLike(mesh)) return null
  if (!geo.boundingSphere) geo.computeBoundingSphere()
  const sphere = geo.boundingSphere
  if (!sphere) return null
  detailSphereCenter.copy(sphere.center).applyMatrix4(matrixWorld)
  const radius = (materialIsMask(mesh) || mesh.userData.detailCull === 'mask') ? DETAIL_CULL_RADIUS_MASK : DETAIL_CULL_RADIUS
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
    // into ONE remainder mesh per source so draw calls stay bounded.
    const remainder: number[] = []
    for (const indices of buckets.values()) {
      if (indices.length / 3 >= MAP_CHUNK_MIN_CELL_TRIS) emit(indices)
      else for (const i of indices) remainder.push(i)
    }
    if (remainder.length) emit(remainder)
  }
  return { detail, structural }
}

// ---------------------------------------------------------------------------
// Static-light bake: evaluate the scene's hemi + sun illumination per vertex
// ONCE on map load, then draw the map with MeshBasicMaterial — the fragment
// shader loses every lighting product term on 1M+ tris. The bake replicates
// three's Lambert math exactly (WebGLLights uniforms + BRDF_Lambert's 1/π),
// so brightness and tint are pixel-identical for the per-face-dense map
// geometry. Multi-material meshes can't share one baked color attribute, so
// they keep live Lambert lighting.
// ---------------------------------------------------------------------------

export const RECIPROCAL_PI = 1 / Math.PI
// Minimum hemisphere (indirect) irradiance the bake writes, in the same
// pre-RECIPROCAL_PI units as the light intensities: 0.14 linear after the
// divide. Without it shadowed/back-facing surfaces bake to pure black.
const AMBIENT_FLOOR = 0.14 * Math.PI
const bakeNormalMatrix = new THREE.Matrix3()
const bakeNormal = new THREE.Vector3()

export type MapBakeLights = {
  hemiDir: THREE.Vector3
  hemiSky: THREE.Color
  hemiGround: THREE.Color
  hemiInt: number
  sunDir: THREE.Vector3
  sunIrr: THREE.Color
}

// Read the map lighting exactly the way three's WebGLLights does:
// - HemisphereLight direction = its world position (our hemi sits at the
//   origin, so the direction is zero and the sky/ground mix is a constant
//   50/50 — handled by the zero-length vector).
// - DirectionalLight direction points from target.position to light.position
//   (world space; the shader's view-space dots are rotation-invariant).
export function mapBakeLights(hemi: THREE.HemisphereLight | null | undefined, sun: THREE.DirectionalLight | null | undefined): MapBakeLights {
  const hemiDir = hemi ? new THREE.Vector3().setFromMatrixPosition(hemi.matrixWorld) : new THREE.Vector3()
  if (hemiDir.lengthSq() > 0) hemiDir.normalize()
  const sunDir = sun ? new THREE.Vector3().copy(sun.position).sub(sun.target.position).normalize() : new THREE.Vector3()
  return {
    hemiDir,
    hemiSky: hemi ? hemi.color : new THREE.Color(0),
    hemiGround: hemi ? hemi.groundColor : new THREE.Color(0),
    hemiInt: hemi?.intensity ?? 0,
    sunDir,
    sunIrr: sun ? new THREE.Color(sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity) : new THREE.Color(0),
  }
}

export function findMapLights(scene: THREE.Object3D | null | undefined): MapBakeLights {
  let hemi: THREE.HemisphereLight | undefined
  let sun: THREE.DirectionalLight | undefined
  scene?.traverse(o => {
    const light = o as THREE.Light
    if ((light as THREE.HemisphereLight).isHemisphereLight && !hemi) hemi = light as THREE.HemisphereLight
    else if ((light as THREE.DirectionalLight).isDirectionalLight && !sun) sun = light as THREE.DirectionalLight
  })
  return mapBakeLights(hemi, sun)
}

// Bakes diffuse lighting into a 'color' attribute (linear values, as the
// shader multiplies them). Returns false when the geometry can't be baked.
export function bakeVertexLighting(geo: THREE.BufferGeometry, matColor: THREE.Color, matrixWorld: THREE.Matrix4, lights: MapBakeLights): boolean {
  const nrm = geo.getAttribute('normal') as THREE.BufferAttribute | undefined
  if (!nrm || !geo.getAttribute('position')) return false
  const srcColor = geo.getAttribute('color') as THREE.BufferAttribute | undefined
  const normalMatrix = bakeNormalMatrix.getNormalMatrix(matrixWorld)
  const out = new Float32Array(nrm.count * 3)
  const nv = bakeNormal
  const { hemiDir, hemiSky, hemiGround, hemiInt, sunDir, sunIrr } = lights
  // Soft filmic highlight shoulder (world-bake only — viewmodels keep their
  // own unlit-bake path). Sun-facing surfaces with the default hemi 2.1 /
  // sun 2.3 reach ~1.33 linear; with NoToneMapping that clipped pale tans
  // and creams (plaster, parasol canvas, scaffolding) to washed-out white.
  // Identity below 0.55 (shadows/midtones untouched), asymptote 0.88 so the
  // brightest sun-lit albedos keep their warm saturation instead of
  // flattening to paper white. KNEE lives in OUTPUT-linear scale (after the
  // diffuse/π × albedo multiply — sun-facing pale walls reach ~1.33 there).
  const KNEE = 0.55, SHOULDER = 0.88 - KNEE
  const shoulder = (v: number) => v <= KNEE ? v : KNEE + SHOULDER * (1 - Math.exp(-(v - KNEE) / SHOULDER))
  for (let i = 0; i < nrm.count; i++) {
    nv.fromBufferAttribute(nrm, i).applyMatrix3(normalMatrix).normalize()
    const w = 0.5 * (nv.x * hemiDir.x + nv.y * hemiDir.y + nv.z * hemiDir.z) + 0.5
    const dotNL = Math.max(0, nv.x * sunDir.x + nv.y * sunDir.y + nv.z * sunDir.z)
    // Ambient floor: the bake is the ONLY lighting a MeshBasicMaterial gets,
    // so faces turned away from the sun and downward-facing props fell to
    // ~0 and crushed dark albedos (Ancient's shipping crates, wall backsides)
    // into flat #000 with no readable texture. Keep the hemisphere term at or
    // above 0.14 linear (0.14·π before the RECIPROCAL_PI divide) so shadow
    // troughs still show grain and edges instead of a black hole.
    const ambR = Math.max((hemiGround.r + (hemiSky.r - hemiGround.r) * w) * hemiInt, AMBIENT_FLOOR)
    const ambG = Math.max((hemiGround.g + (hemiSky.g - hemiGround.g) * w) * hemiInt, AMBIENT_FLOOR)
    const ambB = Math.max((hemiGround.b + (hemiSky.b - hemiGround.b) * w) * hemiInt, AMBIENT_FLOOR)
    let r = ambR + sunIrr.r * dotNL
    let g = ambG + sunIrr.g * dotNL
    let b = ambB + sunIrr.b * dotNL
    // BRDF_Lambert(diffuse) = diffuse/π, with diffuse = map × material color.
    r *= RECIPROCAL_PI * matColor.r
    g *= RECIPROCAL_PI * matColor.g
    b *= RECIPROCAL_PI * matColor.b
    // Compress the final diffuse AFTER the albedo multiply (KNEE is in
    // output-linear scale, where sun-facing walls reach ~1.33).
    r = shoulder(r)
    g = shoulder(g)
    b = shoulder(b)
    if (srcColor) { r *= srcColor.getX(i); g *= srcColor.getY(i); b *= srcColor.getZ(i) }
    out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b
  }
  geo.setAttribute('color', new THREE.BufferAttribute(out, 3))
  return true
}

// GLTFLoader hands us MeshStandardMaterial; bake lighting where possible and
// draw with MeshBasicMaterial (zero per-fragment lighting). With allowBake
// false, falls back to Lambert with the same side/alpha flags (the pre-bake
// app baseline). Returns the replacement material (source is disposed).
export function convertMapMaterial(mesh: THREE.Mesh, lights: MapBakeLights, allowBake = true): THREE.Material {
  const src = mesh.material as THREE.MeshStandardMaterial
  if (src.map) src.map.anisotropy = 1 // map textures: cheap trilinear, no 8×/16× aniso bandwidth
  if (Array.isArray(src)) {
    // Multi-material meshes draw via geometry.groups: one shared color
    // attribute can't carry per-group tints, so keep live lighting.
    const out = src.map(convertMapLambert)
    mesh.material = out
    return out[0]
  }
  const opaque = !src.transparent && !(src.alphaTest > 0)
  const side = opaque ? THREE.FrontSide : (src.side ?? THREE.DoubleSide)
  const baked = allowBake && bakeVertexLighting(mesh.geometry, src.color.clone(), mesh.matrixWorld, lights)
  const decal = src.transparent && !src.alphaTest
  const out = baked
    ? new THREE.MeshBasicMaterial({
      map: src.map ?? null, vertexColors: true,
      transparent: src.transparent, opacity: src.opacity,
      alphaTest: src.alphaTest, side,
      depthWrite: !src.transparent,
      // Decal overlays (bombsite letters, lane paint, weathering) are
      // coplanar with the surface they sit on: without a depth bias they
      // z-fight / disappear into the wall. offset by -2/-2 = one depth unit
      // toward the camera at every distance.
      polygonOffset: decal,
      polygonOffsetFactor: decal ? -2 : 0,
      polygonOffsetUnits: decal ? -2 : 0,
    })
    : convertMapLambert(src)
  if (src.transparent) {
    // Blend decals must never occlude: draw after opaque geometry.
    mesh.renderOrder = 2
  }
  mesh.material = out
  src.dispose() // GLTFLoader's MeshStandardMaterial is no longer referenced
  return out
}

function convertMapLambert(src: THREE.Material): THREE.MeshLambertMaterial {
  const s = src as THREE.MeshStandardMaterial
  const opaque = !s.transparent && !(s.alphaTest > 0)
  const side = opaque ? THREE.FrontSide : (s.side ?? THREE.DoubleSide)
  const decal = s.transparent && !s.alphaTest
  const out = new THREE.MeshLambertMaterial({
    map: s.map ?? null, color: s.color.clone(),
    transparent: s.transparent, opacity: s.opacity,
    alphaTest: s.alphaTest, side,
    depthWrite: !s.transparent,
    polygonOffset: decal,
    polygonOffsetFactor: decal ? -2 : 0,
    polygonOffsetUnits: decal ? -2 : 0,
  })
  src.dispose()
  return out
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
const PVS_MAX_DIM = 1800
const PVS_MARGIN = 96
const PVS_REEVAL_DIST = 80
const PVS_BUDGET_MS = 1.5

const pvsDir = new THREE.Vector3()
const pvsEye = new THREE.Vector3()
const pvsTarget = new THREE.Vector3()
const pvsTmp = new THREE.Vector3()
const pvsCenter = new THREE.Vector3()
const pvsHits: THREE.Intersection[] = []
// (origin offsets, target points) are module-constant tables.
const PVS_ORIGIN_OFFSETS: [number, number, number][] = []
for (const ox of [-40, 0, 40]) for (const oy of [-20, 0, 20]) for (const oz of [-40, 0, 40]) PVS_ORIGIN_OFFSETS.push([ox, oy, oz])
const PVS_TARGETS: [number, number, number][] = []
for (const sx of [-1, 0, 1]) for (const sy of [-1, 0, 1]) for (const sz of [-1, 0, 1]) {
  if (sx === 0 && sy === 0 && sz === 0) continue
  if (sx * sy === 0 && sy * sz === 0 && sx * sz === 0) PVS_TARGETS.push([sx, sy, sz]) // 6 face centers
  if (sx !== 0 && sy !== 0 && sz !== 0) PVS_TARGETS.push([sx, sy, sz]) // 8 corners
}
PVS_TARGETS.push([0, 0, 0]) // box center — 15 targets total

export class ChunkPvs {
  private raycaster = new THREE.Raycaster()
  private cells = new Map<string, { done: boolean; framesWorked?: number; evalEye: THREE.Vector3; hidden: Set<THREE.Mesh>; queue: PvsEntry[]; origins: THREE.Vector3[] }>()
  private appliedKey: string | null = null

  /** Restore every hidden mesh (used by benchmark harnesses for reference
   *  frames; harmless to call during normal playback). */
  showAll() {
    const prev = this.appliedKey ? this.cells.get(this.appliedKey) : undefined
    if (prev) for (const mesh of prev.hidden) mesh.visible = true
    this.appliedKey = null
  }

  constructor(private collision: THREE.Object3D, private entries: PvsEntry[]) {
    this.raycaster.firstHitOnly = true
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

  /** Phase 1: coarse 15-point test (8 corners + 6 face centers + center,
   *  inset 2%) from every surviving origin; any open ray → visible. */
  private occludedCoarse(entry: PvsEntry, origins: THREE.Vector3[]): boolean {
    const box = entry.box
    for (const origin of origins) {
      pvsEye.copy(origin)
      for (const [tx, ty, tz] of PVS_TARGETS) {
        pvsTarget.set(
          box.min.x + (box.max.x - box.min.x) * (0.5 + 0.48 * tx),
          box.min.y + (box.max.y - box.min.y) * (0.5 + 0.48 * ty),
          box.min.z + (box.max.z - box.min.z) * (0.5 + 0.48 * tz))
        if (!this.rayBlocked(pvsTarget)) return false
      }
    }
    return true
  }

  /** Phase 2: dense face grid (~256u spacing, 2..4 divisions per axis, max
   *  96 targets) from the 4 origins nearest the chunk. Skipped for small
   *  chunks (maxDim < 400u — the coarse grid already samples them finely
   *  relative to their size, and dense would only burn the cell budget). */
  private occludedDense(entry: PvsEntry, origins: THREE.Vector3[]): boolean {
    if (entry.maxDim < 400) return true
    const box = entry.box
    const size = box.getSize(pvsTmp)
    const center = box.getCenter(pvsCenter)
    const sorted = origins.length <= 4 ? origins : [...origins].sort((a, b) => a.distanceToSquared(center) - b.distanceToSquared(center)).slice(0, 4)
    const nx = Math.min(4, Math.max(2, Math.ceil(size.x / 256)))
    const ny = Math.min(4, Math.max(2, Math.ceil(size.y / 256)))
    const nz = Math.min(4, Math.max(2, Math.ceil(size.z / 256)))
    for (const axis of [0, 1, 2]) {
      const n = axis === 0 ? nx : axis === 1 ? ny : nz
      for (let side = 0; side < 2; side++) {
        for (let a = 0; a < n; a++) {
          for (let b = 0; b < n; b++) {
            const u = (a + 0.5) / n, w = (b + 0.5) / n
            if (axis === 0) pvsTarget.set(side ? box.max.x : box.min.x, box.min.y + u * size.y, box.min.z + w * size.z)
            else if (axis === 1) pvsTarget.set(box.min.x + u * size.x, side ? box.max.y : box.min.y, box.min.z + w * size.z)
            else pvsTarget.set(box.min.x + u * size.x, box.min.y + w * size.y, side ? box.max.z : box.min.z)
            for (const origin of sorted) {
              pvsEye.copy(origin)
              if (!this.rayBlocked(pvsTarget)) return false // any open ray → visible
            }
          }
        }
      }
    }
    return true
  }

  private occluded(entry: PvsEntry, origins: THREE.Vector3[]): boolean {
    return this.occludedCoarse(entry, origins) && this.occludedDense(entry, origins)
  }

  /** Build (or rebuild) a cell's origin neighborhood + cull queue around a
   *  TRUE eye position. The 256u grid bounds the cache; evaluation always
   *  starts from where the camera actually is, so a larger grid costs cache
   *  identity only, never eye accuracy. */
  private seedCell(cell: NonNullable<ReturnType<ChunkPvs['cells']['get']>>, ex: number, ey: number, ez: number) {
    const origins: THREE.Vector3[] = []
    for (const [ox, oy, oz] of PVS_ORIGIN_OFFSETS) {
      const origin = new THREE.Vector3(ex + ox, ey + oy, ez + oz)
      // Discard if inside solid geometry: down/up/side probes must find
      // open space within ~8u around the origin.
      let inside = false
      for (const dir of [[0, -1, 0], [0, 1, 0], [1, 0, 0]]) {
        pvsEye.copy(origin)
        pvsDir.set(dir[0], dir[1], dir[2])
        this.raycaster.set(pvsEye, pvsDir)
        this.raycaster.far = 8
        pvsHits.length = 0
        const hits = this.raycaster.intersectObject(this.collision, false, pvsHits)
        this.raycaster.far = Infinity
        if (hits.length > 0 && hits[0].distance < 8) { inside = true; break }
      }
      if (!inside) origins.push(origin)
    }
    cell.origins = origins
    cell.queue.length = 0
    if (origins.length >= 3) {
      for (const entry of this.entries) {
        if (entry.maxDim > PVS_MAX_DIM) continue // wide floors/skywalls: never cull
        // Box-distance near guard: a chunk whose BOX reaches the eye is
        // never tested (floors under the camera).
        if (entry.box.distanceToPoint(pvsTmp.set(ex, ey, ez)) <= PVS_MIN_DIST) continue
        cell.queue.push(entry)
      }
    }
  }

  update(px: number, py: number, pz: number) {
    const key = `${Math.floor(px / PVS_CELL_X)},${Math.floor(py / PVS_CELL_Y)},${Math.floor(pz / PVS_CELL_Z)}`
    let cell = this.cells.get(key)
    if (!cell) {
      cell = { done: false, hidden: new Set(), queue: [], origins: [], framesWorked: 0, evalEye: new THREE.Vector3(px, py, pz) }
      this.seedCell(cell, px, py, pz)
      this.cells.set(key, cell)
    } else if (cell.done && cell.evalEye.distanceToSquared(pvsTmp.set(px, py, pz)) > PVS_REEVAL_DIST * PVS_REEVAL_DIST) {
      // The camera drifted deep into the cell since this set was evaluated:
      // re-evaluate from the true position (cheap — dense is capped and the
      // cold-cell guard converges a rebuild in 1-3 frames).
      for (const mesh of cell.hidden) mesh.visible = true
      cell.hidden.clear()
      cell.done = false
      cell.framesWorked = 0
      cell.evalEye.set(px, py, pz)
      this.seedCell(cell, px, py, pz)
    }
    if (!cell.done && cell.origins.length >= 3) {
      // Cold-cell finish guard: a fresh cell gets a one-time larger budget
      // (4x) for its first 3 frames so it converges in 1-3 frames instead of
      // trickling at 1.5 ms for 20+ — while trickling, the map stays fully
      // visible (showAll) the whole time and moving players never see the
      // culling kick in.
      const budget = (cell.framesWorked = (cell.framesWorked ?? 0) + 1) <= 3 ? PVS_BUDGET_MS * 4 : PVS_BUDGET_MS
      const t0 = performance.now()
      while (cell.queue.length) {
        const entry = cell.queue[cell.queue.length - 1]
        if (this.occluded(entry, cell.origins)) cell.hidden.add(entry.mesh)
        cell.queue.pop()
        if (performance.now() - t0 > budget) break
      }
      if (!cell.queue.length) cell.done = true
    } else if (!cell.done) cell.done = true // too few valid origins: never hide
    // Apply only when the completed hidden set changes — moving within a
    // cell (or building a new one) keeps the previous state untouched.
    if (cell.done && this.appliedKey !== key) {
      const prev = this.appliedKey ? this.cells.get(this.appliedKey) : undefined
      if (prev) for (const mesh of prev.hidden) mesh.visible = true
      for (const mesh of cell.hidden) mesh.visible = false
      this.appliedKey = key
    } else if (!cell.done && this.appliedKey !== null && this.appliedKey !== key) {
      // Walking into an unbuilt 256u cell used to unhide EVERY occluded chunk
      // and leave the whole map visible until the new set converged: a full
      // map's worth of triangles plus a BVH burst, i.e. exactly the hitch felt
      // while free-camming. Keep the previous hidden set instead, and release
      // only the chunks the new cell will not re-decide (they sit inside the
      // near guard, so a stale hide would be visible).
      const prev = this.cells.get(this.appliedKey)
      if (prev) {
        const reconsidered = new Set<THREE.Mesh>()
        for (const entry of cell.queue) reconsidered.add(entry.mesh)
        if (cell.origins.length >= 3) {
          for (const mesh of prev.hidden) if (!reconsidered.has(mesh)) mesh.visible = true
        } else {
          for (const mesh of prev.hidden) mesh.visible = true
        }
      }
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
      cell.framesWorked = 0
      cell.queue.length = 0
      for (const entry of this.entries) {
        if (entry.maxDim > PVS_MAX_DIM) continue
        if (entry.box.distanceToPoint(cell.evalEye) <= PVS_MIN_DIST) continue
        cell.queue.push(entry)
      }
    }
  }
}
