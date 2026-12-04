
import * as THREE from 'three'
import { initKTX2, makeGltfLoader } from '/modules/app/viewmodelArms'
import { chunkMapMeshes, findMapLights, convertMapMaterial, ChunkPvs } from '/modules/app/mapChunks.ts'
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh'

const out = document.getElementById('out')
const log = s => { out.textContent += s + '\n' }
const renderer = new THREE.WebGLRenderer({ canvas: document.getElementById('gl'), antialias: false })
renderer.outputColorSpace = THREE.SRGBColorSpace
renderer.setPixelRatio(1)
renderer.autoClear = false
initKTX2(renderer)

const scene = new THREE.Scene()
scene.background = new THREE.Color(0x111923)
const hemi = new THREE.HemisphereLight(0xcce4ff, 0x35302a, 2.1)
scene.add(hemi)
const sun = new THREE.DirectionalLight(0xffe5c4, 2.3); sun.position.set(-700, 1500, 800); scene.add(sun)
const camera = new THREE.PerspectiveCamera(73.739, 960 / 540, 1, 8000)

const buffer = await (await fetch('/maps/de_mirage.glb')).arrayBuffer()
const gltf = await new Promise((res, rej) => makeGltfLoader().parse(buffer, '', res, rej))
const map = gltf.scene
map.updateMatrixWorld(true)
scene.add(map)
const lights = findMapLights(scene)
// collision merge: opaque meshes only (same rule as App.tsx)
map.traverse(child => {
  const mesh = child
  if (!mesh.isMesh) return
  const m = convertMapMaterial(mesh, lights)
  mesh.userData.audioOccluder = !m.transparent && !(m.alphaTest > 0)
  mesh.raycast = acceleratedRaycast
})
let totalVerts = 0, totalIdx = 0
const baseGeo = new Map()
map.traverse(child => {
  const mesh = child
  if (!mesh.isMesh || !mesh.userData.audioOccluder) return
  const geo = mesh.geometry
  if (baseGeo.has(geo)) return
  const pos = geo.getAttribute('position'); if (!pos) return
  const idx = geo.index?.array ?? (() => { const a = new Uint32Array(pos.count); for (let i = 0; i < a.length; i++) a[i] = i; return a })()
  baseGeo.set(geo, { pos, idx, matrix: mesh.matrixWorld })
  totalVerts += pos.count; totalIdx += idx.length
})
const merged = new THREE.BufferGeometry()
{
  const positions = new Float32Array(totalVerts * 3)
  const indices = totalVerts < 65536 ? new Uint16Array(totalIdx) : new Uint32Array(totalIdx)
  let vOff = 0, iOff = 0
  const v = new THREE.Vector3()
  for (const { pos, idx, matrix } of baseGeo.values()) {
    for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i).applyMatrix4(matrix); positions[(vOff + i) * 3] = v.x; positions[(vOff + i) * 3 + 1] = v.y; positions[(vOff + i) * 3 + 2] = v.z }
    const use32 = indices instanceof Uint32Array
    for (let i = 0; i < idx.length; i++) indices[iOff + i] = use32 ? idx[i] + vOff : idx[i] + vOff
    vOff += pos.count; iOff += idx.length
  }
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  merged.setIndex(new THREE.BufferAttribute(indices, 1))
}
const collision = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide }))
collision.visible = false
collision.raycast = acceleratedRaycast
merged.boundsTree = new MeshBVH(merged)
scene.add(collision)
const chunks = chunkMapMeshes(map)
map.traverse(o => { o.matrixAutoUpdate = false })
log(`chunks: detail=${chunks.detail.length} structural=${chunks.structural.length}`)
const pvs = new ChunkPvs(collision, chunks.structural)

const render = () => { renderer.clear(); renderer.render(scene, camera) }
const snap = name => {
  const url = renderer.domElement.toDataURL('image/png')
  return fetch('/__save-shot?name=' + name, { method: 'POST', body: url }).then(() => log('shot ' + name))
}
// POVs in three-space (mirage): CT spawn, B Apartments, Mid, A Site.
const POVS = [
  { name: 'ctspawn', pos: [1337, 64, -2123], look: [1200, 64, -1500] },
  { name: 'bapts',   pos: [-830, 100, -950], look: [-300, 90, -1300] },
  { name: 'mid',     pos: [0, 64, 0],        look: [0, 64, -800] },
  { name: 'asite',   pos: [-1400, 64, 1400], look: [-400, 64, 400] },
]
for (const p of POVS) {
  camera.position.set(...p.pos); camera.lookAt(...p.look)
  camera.updateMatrixWorld()
  let hiddenBefore = 0
  map.traverse(o => { if (o.isMesh && !o.visible) hiddenBefore++ })
  // run the PVS to convergence (budgeted like the app)
  for (let i = 0; i < 1200; i++) pvs.update(camera.position.x, camera.position.y, camera.position.z)
  render()
  let hidden = 0
  map.traverse(o => { if (o.isMesh && !o.visible) hidden++ })
  log(`pov ${p.name}: hidden structural meshes=${hidden} (was ${hiddenBefore}) calls=${renderer.info.render.calls} tris=${renderer.info.render.triangles}`)
  await snap('pvs_' + p.name + '.png')
}
// Objective over-hide check: pixel-diff every camera position against a
// PVS-off reference frame. Any changed pixel = geometry wrongly hidden.
const refCanvas = document.createElement('canvas')
refCanvas.width = 480; refCanvas.height = 270
const rctx = refCanvas.getContext('2d', { willReadFrequently: true })
const capture = () => {
  render()
  rctx.drawImage(renderer.domElement, 0, 0, 480, 270)
  return rctx.getImageData(0, 0, 480, 270)
}
const bbox = new THREE.Box3().setFromObject(map)
const height = Math.min(bbox.max.y - 20, 64)
const fails = []
const positions = []
for (let ix = 0; ix < 5; ix++) for (let iz = 0; iz < 5; iz++) {
  const x = bbox.min.x + 400 + ix * ((bbox.max.x - bbox.min.x - 800) / 4)
  const z = bbox.min.z + 400 + iz * ((bbox.max.z - bbox.min.z - 800) / 4)
  positions.push({ x, z, yaw: 0 })
  positions.push({ x, z, yaw: Math.PI / 2 })
}
let idx = 0
for (const p of positions) {
  idx++
  camera.position.set(p.x, height, p.z)
  camera.lookAt(p.x + Math.sin(p.yaw) * 500, height, p.z + Math.cos(p.yaw) * 500)
  camera.updateMatrixWorld()
  pvs.showAll()
  const ref = capture()
  for (let i = 0; i < 1200; i++) pvs.update(camera.position.x, camera.position.y, camera.position.z)
  const after = capture()
  let diff = 0, worstX = 0, worstY = 0
  for (let i = 0; i < ref.data.length; i += 4) {
    const d = Math.abs(ref.data[i] - after.data[i]) + Math.abs(ref.data[i + 1] - after.data[i + 1]) + Math.abs(ref.data[i + 2] - after.data[i + 2])
    if (d > diff) { diff = d; worstX = (i / 4) % 480; worstY = (i / 4 / 480) | 0 }
  }
  let hiddenCount = 0
  map.traverse(o => { if (o.isMesh && !o.visible) hiddenCount++ })
  if (diff > 60) {
    fails.push({ p, diff, hiddenCount })
    await snap(`pvsfail_${idx}.png`)
    log(`FAIL pos(${p.x.toFixed(0)},${p.z.toFixed(0)}) yaw=${p.yaw.toFixed(2)}: pixelDiff=${diff} at (${worstX},${worstY}) hidden=${hiddenCount}`)
  } else {
    log(`ok pos(${p.x.toFixed(0)},${p.z.toFixed(0)}) yaw=${p.yaw.toFixed(2)}: diff=${diff} hidden=${hiddenCount} calls=${renderer.info.render.calls}`)
  }
}
log(`sweep done: ${fails.length} failures / ${positions.length} positions`)

// ---- Experiment: V2 occlusion test (dense face sampling + ray-box entry) ----
// Chunk hidden iff from EVERY origin, EVERY sampled direction toward the
// chunk's box surface is blocked. Phase 1 = 15 coarse points; phase 2 = dense
// face grid (spacing ~128u) from the 4 origins nearest the chunk.
const v2Ray = new THREE.Raycaster()
v2Ray.firstHitOnly = true
const v2Dir = new THREE.Vector3()
const v2Hits = []
const v2Eye = new THREE.Vector3()
const v2Tmp = new THREE.Vector3()
const v2BoxPts = []
for (let gx = 0; gx < 2; gx++) for (let gy = 0; gy < 2; gy++) for (let gz = 0; gz < 2; gz++) v2BoxPts.push([gx, gy, gz])
function v2Blocked(target, maxDist) {
  v2Dir.copy(target).sub(v2Eye)
  const dist = v2Dir.length()
  if (dist <= 96 || dist > maxDist + 96) return false
  v2Dir.multiplyScalar(1 / dist)
  v2Ray.set(v2Eye, v2Dir)
  v2Ray.far = dist
  v2Hits.length = 0
  const hits = v2Ray.intersectObject(collision, false, v2Hits)
  v2Ray.far = Infinity
  return hits.length > 0 && hits[0].distance < dist - 96
}
function v2Occluded(entry, origins) {
  const box = entry.box
  const size = box.getSize(v2Tmp)
  // phase 1: 15 coarse points (corners, face centers, center), inset 2%
  for (const origin of origins) {
    v2Eye.copy(origin)
    for (let sx = -1; sx <= 1; sx++) for (let sy = -1; sy <= 1; sy++) for (let sz = -1; sz <= 1; sz++) {
      if (!sx && !sy && !sz) continue
      const maxDim = Math.max(size.x, size.y, size.z)
      if (Math.abs(sx) + Math.abs(sy) + Math.abs(sz) === 2) continue // skip edge midpoints (18) -> 15 pts
      v2Tmp.set(
        box.min.x + (box.max.x - box.min.x) * (0.5 + 0.48 * sx),
        box.min.y + (box.max.y - box.min.y) * (0.5 + 0.48 * sy),
        box.min.z + (box.max.z - box.min.z) * (0.5 + 0.48 * sz))
      if (!v2Blocked(v2Tmp, 1e9)) return false
    }
  }
  // phase 2: dense face grid from the 4 origins nearest the box center
  const center = box.getCenter(new THREE.Vector3())
  const sorted = [...origins].sort((a, b) => a.distanceToSquared(center) - b.distanceToSquared(center)).slice(0, 4)
  const nx = Math.min(12, Math.max(2, Math.ceil(size.x / 128)))
  const ny = Math.min(12, Math.max(2, Math.ceil(size.y / 128)))
  const nz = Math.min(12, Math.max(2, Math.ceil(size.z / 128)))
  const targets = []
  for (const [axis, n] of [['x', nx], ['y', ny], ['z', nz]]) {
    for (let side = 0; side < 2; side++) {
      for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) {
        const p = new THREE.Vector3()
        const u = (a + 0.5) / n, w = (b + 0.5) / n
        if (axis === 'x') { p.set(side ? box.max.x : box.min.x, box.min.y + u * size.y, box.min.z + w * size.z) }
        else if (axis === 'y') { p.set(box.min.x + u * size.x, side ? box.max.y : box.min.y, box.min.z + w * size.z) }
        else { p.set(box.min.x + u * size.x, box.min.y + w * size.y, side ? box.max.z : box.min.z) }
        targets.push(p)
      }
    }
  }
  for (const origin of sorted) {
    v2Eye.copy(origin)
    for (const t of targets) if (!v2Blocked(t, 1e9)) return false
  }
  return true
}
// V2 cell evaluation over the same positions, measured for over-hide via pixels
const v2Fails = []
idx = 0
for (const p of positions) {
  idx++
  camera.position.set(p.x, height, p.z)
  camera.lookAt(p.x + Math.sin(p.yaw) * 500, height, p.z + Math.cos(p.yaw) * 500)
  camera.updateMatrixWorld()
  pvs.showAll()
  const ref = capture()
  // run V2 manually: replicate cell build + queue with v2Occluded
  const px = camera.position.x, py = camera.position.y, pz = camera.position.z
  const ex = (Math.floor(px / 100) + 0.5) * 100, ey = (Math.floor(py / 100) + 0.5) * 100, ez = (Math.floor(pz / 100) + 0.5) * 100
  const origins = []
  for (const [ox, oy, oz] of [[-40,-20,-40],[-40,-20,0],[-40,-20,40],[-40,0,-40],[-40,0,0],[-40,0,40],[-40,20,-40],[-40,20,0],[-40,20,40],[0,-20,-40],[0,-20,0],[0,-20,40],[0,0,-40],[0,0,0],[0,0,40],[0,20,-40],[0,20,0],[0,20,40],[40,-20,-40],[40,-20,0],[40,-20,40],[40,0,-40],[40,0,0],[40,0,40],[40,20,-40],[40,20,0],[40,20,40]]) {
    const o = new THREE.Vector3(ex + ox, ey + oy, ez + oz)
    let inside = false
    for (const d of [[0,-1,0],[0,1,0],[1,0,0]]) {
      v2Eye.copy(o); v2Dir.set(d[0], d[1], d[2])
      v2Ray.set(v2Eye, v2Dir); v2Ray.far = 8
      v2Hits.length = 0
      const hits = v2Ray.intersectObject(collision, false, v2Hits)
      v2Ray.far = Infinity
      if (hits.length > 0 && hits[0].distance < 8) { inside = true; break }
    }
    if (!inside) origins.push(o)
  }
  const hidden = new Set()
  if (origins.length >= 3) {
    for (const entry of chunks.structural) {
      if (entry.maxDim > 1800) continue
      if (entry.box.distanceToPoint(origins[0]) <= 900) continue
      if (v2Occluded(entry, origins)) hidden.add(entry.mesh)
    }
  }
  for (const m of hidden) m.visible = false
  const after = capture()
  for (const m of hidden) m.visible = true
  let diff = 0, worstX = 0, worstY = 0
  for (let i = 0; i < ref.data.length; i += 4) {
    const d = Math.abs(ref.data[i] - after.data[i]) + Math.abs(ref.data[i + 1] - after.data[i + 1]) + Math.abs(ref.data[i + 2] - after.data[i + 2])
    if (d > diff) { diff = d; worstX = (i / 4) % 480; worstY = (i / 4 / 480) | 0 }
  }
  if (diff > 60) {
    v2Fails.push({ p, diff })
    log(`V2FAIL pos(${p.x.toFixed(0)},${p.z.toFixed(0)}) yaw=${p.yaw.toFixed(2)}: diff=${diff} at (${worstX},${worstY}) hidden=${hidden.size}`)
  } else {
    log(`v2ok pos(${p.x.toFixed(0)},${p.z.toFixed(0)}) yaw=${p.yaw.toFixed(2)}: diff=${diff} hidden=${hidden.size}`)
  }
}
log(`V2 sweep done: ${v2Fails.length} failures / ${positions.length}`)
// ---- Ray truth for one culprit: what exactly blocks eye->van rays? ----
{
  camera.position.set(-1172, height, -1651)
  camera.lookAt(-1172, height, -1151)
  camera.updateMatrixWorld()
  const ex = (Math.floor(-1172 / 100) + 0.5) * 100, ey = (Math.floor(64 / 100) + 0.5) * 100, ez = (Math.floor(-1651 / 100) + 0.5) * 100
  const eye = new THREE.Vector3(ex, ey, ez)
  const van = map.getObjectByName('n0_lr0_agg_merge_van1_0_fragment1')
  const tarps = []
  map.traverse(o => { if (o.name && o.name.includes('tarp_a_diffuse')) tarps.push(o) })
  for (const [label, obj] of [['van', van], ['tarp', tarps[0]]]) {
    if (!obj) { log(label + ' not found'); continue }
    const box = new THREE.Box3().setFromObject(obj)
    log(`${label} box min=(${box.min.x.toFixed(0)},${box.min.y.toFixed(0)},${box.min.z.toFixed(0)}) max=(${box.max.x.toFixed(0)},${box.max.y.toFixed(0)},${box.max.z.toFixed(0)})`)
    const rc = new THREE.Raycaster(); rc.firstHitOnly = true
    const dir = new THREE.Vector3(); const hits = []
    let openCount = 0, blockedCount = 0
    const samples = []
    for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) {
      const u = (a + 0.5) / 6, w = (b + 0.5) / 6
      samples.push(new THREE.Vector3(box.min.x + u * (box.max.x - box.min.x), box.min.y + w * (box.max.y - box.min.y), box.min.z)) // -z face
      samples.push(new THREE.Vector3(box.min.x + u * (box.max.x - box.min.x), box.min.y + w * (box.max.y - box.min.y), box.max.z)) // +z face
      samples.push(new THREE.Vector3(box.min.x, box.min.y + u * (box.max.y - box.min.y), box.min.z + w * (box.max.z - box.min.z))) // -x face
      samples.push(new THREE.Vector3(box.max.x, box.min.y + u * (box.max.y - box.min.y), box.min.z + w * (box.max.z - box.min.z))) // +x face
    }
    for (const s of samples) {
      dir.copy(s).sub(eye)
      const dist = dir.length()
      dir.multiplyScalar(1 / dist)
      rc.set(eye, dir); rc.far = dist
      hits.length = 0
      const h = rc.intersectObject(collision, false, hits)
      rc.far = Infinity
      if (!h.length || h[0].distance >= dist - 96) { openCount++; continue }
      blockedCount++
      if (blockedCount <= 6) {
        const p = h[0].point
        log(`  blocked: target=(${s.x.toFixed(0)},${s.y.toFixed(0)},${s.z.toFixed(0)}) tDist=${dist.toFixed(0)} hit@${h[0].distance.toFixed(0)} point=(${p.x.toFixed(0)},${p.y.toFixed(0)},${p.z.toFixed(0)})`)
      }
    }
    log(`${label}: open=${openCount} blocked=${blockedCount} of ${samples.length} (eye=(${ex},${ey},${ez}))`)
  }
  log('RAYTRUTH_DONE')
}
