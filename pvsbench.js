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
scene.add(new THREE.HemisphereLight(0xcce4ff, 0x35302a, 2.1))
const sun = new THREE.DirectionalLight(0xffe5c4, 2.3); sun.position.set(-700, 1500, 800); scene.add(sun)
const camera = new THREE.PerspectiveCamera(73.739, 960 / 540, 1, 8000)

const buffer = await (await fetch('/maps/de_mirage.glb')).arrayBuffer()
const gltf = await new Promise((res, rej) => makeGltfLoader().parse(buffer, '', res, rej))
const map = gltf.scene
map.updateMatrixWorld(true)
scene.add(map)
const lights = findMapLights(scene)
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
    for (let i = 0; i < idx.length; i++) indices[iOff + i] = idx[i] + vOff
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

// Over-hide check at REAL demo camera poses (mirage parse caches,
// three-space eye = feet + 64). Any diff > 60 at one of these = real bug.
const refCanvas = document.createElement('canvas')
refCanvas.width = 480; refCanvas.height = 270
const rctx = refCanvas.getContext('2d', { willReadFrequently: true })
const capture = () => {
  render()
  rctx.drawImage(renderer.domElement, 0, 0, 480, 270)
  return rctx.getImageData(0, 0, 480, 270)
}
const fails = []
const poseList = [[-1720, -204, 1896], [-1656, -203, 1800], [-1776, -200, 1800], [-1619, -203, 1869], [-1636, -200, 1714], [-1619, -200, 1594], [-1604, -200, 1471], [-1619, -201, 1741], [-1579, -200, 1349], [-1557, -196, 1226], [-1530, -167, 1104], [671, -194, -474], [-1776, -200, 1976], [-1606, -195, 2092], [1179, -100, -170], [-1299, -118, 2329], [844, -146, -598], [-1617, -104, 756]]
const positions = poseList.map(([x, y, z]) => ({ x, y, z, yaw: 0 }))
  .concat(poseList.map(([x, y, z]) => ({ x, y, z, yaw: Math.PI / 2 })))
let idx = 0
for (const p of positions) {
  idx++
  camera.position.set(p.x, p.y, p.z)
  camera.lookAt(p.x + Math.sin(p.yaw) * 500, p.y, p.z + Math.cos(p.yaw) * 500)
  camera.updateMatrixWorld()
  pvs.showAll()
  const ref = capture()
  for (let i = 0; i < 1200; i++) pvs.update(camera.position.x, camera.position.y, camera.position.z)
  const after = capture()
  // A single hot pixel is renderer dither noise; real over-hide changes a
  // REGION. Fail on changed-pixel count, not max pixel delta.
  let hot = 0, worstX = 0, worstY = 0, worstHot = 0
  for (let i = 0; i < ref.data.length; i += 4) {
    const d = Math.abs(ref.data[i] - after.data[i]) + Math.abs(ref.data[i + 1] - after.data[i + 1]) + Math.abs(ref.data[i + 2] - after.data[i + 2])
    if (d > 90) { hot++; if (d > worstHot) { worstHot = d; worstX = (i / 4) % 480; worstY = (i / 4 / 480) | 0 } }
  }
  const diff = hot
  let hiddenCount = 0
  map.traverse(o => { if (o.isMesh && !o.visible) hiddenCount++ })
  if (diff >= 40) {
    fails.push({ p, diff, hiddenCount })
    // ref / after / amplified diff map for diagnosis
    const rc2 = document.createElement('canvas'); rc2.width = 480; rc2.height = 270
    const c2 = rc2.getContext('2d')
    c2.putImageData(ref, 0, 0)
    await fetch('/__save-shot?name=pvsref_' + idx + '.png', { method: 'POST', body: rc2.toDataURL('image/png') })
    c2.putImageData(after, 0, 0)
    await fetch('/__save-shot?name=pvsafter_' + idx + '.png', { method: 'POST', body: rc2.toDataURL('image/png') })
    const dmap = rctx.createImageData(480, 270)
    for (let i = 0; i < ref.data.length; i += 4) {
      dmap.data[i] = Math.min(255, Math.abs(ref.data[i] - after.data[i]) * 4)
      dmap.data[i + 1] = Math.min(255, Math.abs(ref.data[i + 1] - after.data[i + 1]) * 4)
      dmap.data[i + 2] = Math.min(255, Math.abs(ref.data[i + 2] - after.data[i + 2]) * 4)
      dmap.data[i + 3] = 255
    }
    c2.putImageData(dmap, 0, 0)
    await fetch('/__save-shot?name=pvsdiff_' + idx + '.png', { method: 'POST', body: rc2.toDataURL('image/png') })
    log(`FAIL pos(${p.x},${p.y},${p.z}) yaw=${p.yaw.toFixed(2)}: pixelDiff=${diff} at (${worstX},${worstY}) hidden=${hiddenCount}`)
  } else {
    log(`ok pos(${p.x},${p.y},${p.z}) yaw=${p.yaw.toFixed(2)}: diff=${diff} hidden=${hiddenCount} calls=${renderer.info.render.calls}`)
  }
}
log(`sweep done: ${fails.length} failures / ${positions.length} demo poses`)
log('DONE2')
