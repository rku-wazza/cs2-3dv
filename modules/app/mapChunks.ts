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
const MAP_CHUNK_MIN_TRIS = 3500
const MAP_CHUNK_MIN_SPAN = 1600
// Cells below this triangle count merge into ONE remainder mesh per source
// mesh instead of emitting another draw call each.
const MAP_CHUNK_MIN_CELL_TRIS = 2500

const chunkCentroid = new THREE.Vector3()
const chunkOrigin = new THREE.Vector3()

export function chunkMapMeshes(root: THREE.Object3D) {
  const splits: THREE.Mesh[] = []
  root.traverse(o => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh || !mesh.parent) return
    const geo = mesh.geometry
    // Multi-material meshes draw via geometry.groups — leave those joined.
    if (!geo.index || geo.groups.length || Array.isArray(mesh.material)) return
    if (geo.index.count / 3 <= MAP_CHUNK_MIN_TRIS) return
    // Localized props (XZ span under the threshold) cull fine whole; the
    // bounding box is in local space so measure it through matrixWorld.
    geo.computeBoundingBox()
    const bb = geo.boundingBox!
    chunkCentroid.set(bb.max.x - bb.min.x, 0, bb.max.z - bb.min.z).applyMatrix4(mesh.matrixWorld)
    chunkOrigin.set(bb.min.x, 0, bb.min.z).applyMatrix4(mesh.matrixWorld)
    if (Math.abs(chunkCentroid.x - chunkOrigin.x) < MAP_CHUNK_MIN_SPAN && Math.abs(chunkCentroid.z - chunkOrigin.z) < MAP_CHUNK_MIN_SPAN) return
    splits.push(mesh)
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
    const emit = (indices: number[]) => {
      const chunkGeo = new THREE.BufferGeometry()
      for (const name of Object.keys(geo.attributes)) chunkGeo.setAttribute(name, geo.getAttribute(name))
      chunkGeo.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1))
      chunkGeo.computeBoundingSphere()
      const chunk = new THREE.Mesh(chunkGeo, material)
      chunk.matrixAutoUpdate = false
      chunk.matrix.copy(mesh.matrix)
      chunk.raycast = acceleratedRaycast
      chunk.userData.audioOccluder = occluder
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
  for (let i = 0; i < nrm.count; i++) {
    nv.fromBufferAttribute(nrm, i).applyMatrix3(normalMatrix).normalize()
    const w = 0.5 * (nv.x * hemiDir.x + nv.y * hemiDir.y + nv.z * hemiDir.z) + 0.5
    const dotNL = Math.max(0, nv.x * sunDir.x + nv.y * sunDir.y + nv.z * sunDir.z)
    let r = (hemiGround.r + (hemiSky.r - hemiGround.r) * w) * hemiInt + sunIrr.r * dotNL
    let g = (hemiGround.g + (hemiSky.g - hemiGround.g) * w) * hemiInt + sunIrr.g * dotNL
    let b = (hemiGround.b + (hemiSky.b - hemiGround.b) * w) * hemiInt + sunIrr.b * dotNL
    // BRDF_Lambert(diffuse) = diffuse/π, with diffuse = map × material color.
    r *= RECIPROCAL_PI * matColor.r
    g *= RECIPROCAL_PI * matColor.g
    b *= RECIPROCAL_PI * matColor.b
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
  const out = baked
    ? new THREE.MeshBasicMaterial({
      map: src.map ?? null, vertexColors: true,
      transparent: src.transparent, opacity: src.opacity,
      alphaTest: src.alphaTest, side,
      depthWrite: !src.transparent,
    })
    : convertMapLambert(src)
  mesh.material = out
  src.dispose() // GLTFLoader's MeshStandardMaterial is no longer referenced
  return out
}

function convertMapLambert(src: THREE.Material): THREE.MeshLambertMaterial {
  const s = src as THREE.MeshStandardMaterial
  const opaque = !s.transparent && !(s.alphaTest > 0)
  const side = opaque ? THREE.FrontSide : (s.side ?? THREE.DoubleSide)
  const out = new THREE.MeshLambertMaterial({
    map: s.map ?? null, color: s.color.clone(),
    transparent: s.transparent, opacity: s.opacity,
    alphaTest: s.alphaTest, side,
    depthWrite: !s.transparent,
  })
  src.dispose()
  return out
}
