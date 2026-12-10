import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS, KHRMeshQuantization, EXTMeshoptCompression } from '@gltf-transform/extensions'
import { dedup, prune, flatten, join, weld, transformMesh, clearNodeTransform, meshopt, getBounds } from '@gltf-transform/functions'
import { MeshoptEncoder } from 'meshoptimizer'
import fs from 'node:fs'
import path from 'node:path'

const EXPORT_ROOT = '/home/r3try/Data/BACKUP/cs2_files/cs2_files_export/maps_raw_glb'
const OUT_DIR = new URL('../assets/maps/', import.meta.url).pathname
const SCALE = 39.3701
// Retake banners / blocker volumes / tool + fog cards that must not be part of
// the playable map. Extracted from the 1a06547 map-materials dumps.
const NODRAW = JSON.parse(fs.readFileSync(new URL('./nodraw-meshsets.json', import.meta.url), 'utf8'))
const RETAKERe = /(^|\.)retake_|_retake_|wrongway|wingman/i
// The 1a06547 material dumps flatten the mesh name's dot ("....meshset_0" ->
// "..._meshset_0"); the GLB keeps the dot. Normalise every name to the dump
// spelling before the lookup.
const normMeshName = name => name.replace(/\.meshset(?=_\d+$)/, '_meshset')
const nodrawPrims = (nodraw, name) => nodraw[normMeshName(name)] ?? nodraw[name]

const srgbToLinear = c => {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}

function matrixDeterminant(m) {
  return m[0] * (m[5] * m[10] - m[6] * m[9])
    - m[4] * (m[1] * m[10] - m[2] * m[9])
    + m[8] * (m[1] * m[6] - m[2] * m[5])
}

function flipWinding(doc, mesh) {
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer()
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION')
    if (!pos) continue
    const idx = prim.getIndices()
    const src = idx ? idx.getArray() : (() => {
      const a = new Uint32Array(pos.getCount())
      for (let i = 0; i < a.length; i++) a[i] = i
      return a
    })()
    const out = new Uint32Array(src.length)
    for (let i = 0; i + 2 < src.length; i += 3) {
      out[i] = src[i]
      out[i + 1] = src[i + 2]
      out[i + 2] = src[i + 1]
    }
    prim.setIndices(doc.createAccessor().setArray(out).setType('SCALAR').setBuffer(buffer))
  }
}

function meshBoundsCenter(mesh) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  let any = false
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION')
    if (!pos) continue
    const mn = pos.getMin([]), mx = pos.getMax([])
    for (let k = 0; k < 3; k++) {
      if (mn[k] < min[k]) min[k] = mn[k]
      if (mx[k] > max[k]) max[k] = mx[k]
    }
    any = true
  }
  return any ? [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2] : null
}

function alreadyWorldPositioned(center, m) {
  if (!center) return false
  const cl = Math.hypot(center[0], center[1], center[2])
  if (cl < 250) return false
  const d = Math.hypot(center[0] - m[12], center[1] - m[13], center[2] - m[14])
  return d < Math.max(64, cl * 0.02)
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
const isIdentity = m => m.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-6)

const args = process.argv.slice(2)
const mapDirs = args.length
  ? args.map(a => path.join(EXPORT_ROOT, path.basename(a)))
  : fs.readdirSync(EXPORT_ROOT).filter(d => fs.existsSync(path.join(EXPORT_ROOT, d, `${d}.glb`))).map(d => path.join(EXPORT_ROOT, d))

const M = [0, 0, -SCALE, 0, 0, SCALE, 0, 0, SCALE, 0, 0, 0, 0, 0, 0, 1]

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder })
await MeshoptEncoder.ready

for (const mapDir of mapDirs) {
  const map = path.basename(mapDir)
  const src = path.join(mapDir, `${map}.glb`)
  const out = path.join(OUT_DIR, `${map}.glb`)
  if (!fs.existsSync(src)) { console.log(`[skip] ${map}: no ${src}`); continue }
  console.log(`[pack] ${map} (${(fs.statSync(src).size / 1e6).toFixed(0)} MB) ...`)
  const t0 = Date.now()

  let doc
  try {
    doc = await io.read(src)
  } catch (err) {
    console.log(`[skip] ${map}: read failed: ${err.message}`)
    continue
  }
  const root = doc.getRoot()

  for (const ext of root.listExtensionsUsed()) {
    if (ext.extensionName === KHRMeshQuantization.extensionName || ext.extensionName === EXTMeshoptCompression.extensionName) continue
    ext.dispose()
  }

  // Strip retake banners / tool volumes BEFORE flatten so per-mesh names and
  // primitive order still match the 1a06547 material dumps.
  const dropMeshes = new Set()
  const dropPrims = new Map()
  const nodraw = NODRAW[map] || {}
  const seenNodraw = new Set()
  for (const mesh of root.listMeshes()) {
    const name = mesh.getName()
    const prims = nodrawPrims(nodraw, name)
    if (prims?.length) seenNodraw.add(name)
    if (RETAKERe.test(name)) { dropMeshes.add(mesh); continue }
    if (!prims?.length) continue
    const all = mesh.listPrimitives()
    const keep = all.filter((_, i) => !prims.includes(i))
    if (!keep.length) dropMeshes.add(mesh)
    else dropPrims.set(mesh, new Set(prims))
  }
  let droppedPrims = 0
  for (const [mesh, idx] of dropPrims) {
    const all = mesh.listPrimitives()
    for (const i of idx) { all[i].dispose(); droppedPrims++ }
  }
  for (const mesh of dropMeshes) {
    for (const node of root.listNodes()) if (node.getMesh() === mesh) node.dispose()
    mesh.dispose()
  }
  if (dropMeshes.size || droppedPrims) {
    console.log(`[pack] ${map}: dropped ${dropMeshes.size} retake/nodraw meshes, ${droppedPrims} primitives`)
  }
  const seenNodrawNorm = new Set([...seenNodraw].map(normMeshName))
  const missingNodraw = Object.keys(nodraw).filter(n => !seenNodrawNorm.has(normMeshName(n)))
  if (missingNodraw.length) console.log(`[pack] ${map}: WARN ${missingNodraw.length} nodraw meshset names not found in GLB, e.g. ${missingNodraw[0]}`)

  await doc.transform(flatten())
  const baked = new Set()
  for (const node of root.listNodes()) {
    const mesh = node.getMesh()
    if (!mesh) continue
    const matrix = node.getMatrix()
    if (isIdentity(matrix)) continue
    if (baked.has(mesh)) continue
    baked.add(mesh)
    if (alreadyWorldPositioned(meshBoundsCenter(mesh), matrix)) {
      node.setMatrix(IDENTITY)
      continue
    }
    if (matrixDeterminant(matrix) < 0) flipWinding(doc, mesh)
    clearNodeTransform(node)
  }

  for (const mesh of root.listMeshes()) transformMesh(mesh, M)

  const buffer = root.listBuffers()[0] ?? doc.createBuffer()
  const el = new Float32Array(4)
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      prim.setMaterial(null)
      const pos = prim.getAttribute('POSITION')
      const n = pos ? pos.getCount() : 0
      const c = prim.getAttribute('COLOR_0')
      if (c && n) {
        const step = Math.max(1, Math.floor(n / 4096))
        let zeroGreen = 0, rMax = 0, bMax = 0, count = 0
        for (let i = 0; i < n; i += step) {
          c.getElement(i, el)
          count++
          if (el[1] < 0.02) zeroGreen++
          if (el[0] > rMax) rMax = el[0]
          if (el[2] > bMax) bMax = el[2]
        }
        const shaderData = count > 0 && zeroGreen / count > 0.5 && (rMax > 0.05 || bMax > 0.05)
        if (shaderData) {
          prim.setAttribute('COLOR_0', doc.createAccessor().setArray(new Float32Array(n * 3).fill(1)).setType('VEC3').setBuffer(buffer))
        } else {
          const arr = new Float32Array(n * 3)
          for (let i = 0; i < n; i++) {
            c.getElement(i, el)
            const unpainted = el[3] < 0.05 && (el[0] + el[1] + el[2]) < 0.05
            arr[i * 3] = unpainted ? 1 : srgbToLinear(Math.max(0, Math.min(255, Math.round(el[0] * 255))))
            arr[i * 3 + 1] = unpainted ? 1 : srgbToLinear(Math.max(0, Math.min(255, Math.round(el[1] * 255))))
            arr[i * 3 + 2] = unpainted ? 1 : srgbToLinear(Math.max(0, Math.min(255, Math.round(el[2] * 255))))
          }
          prim.setAttribute('COLOR_0', doc.createAccessor().setArray(arr).setType('VEC3').setBuffer(buffer))
        }
      } else if (n) {
        prim.setAttribute('COLOR_0', doc.createAccessor().setArray(new Float32Array(n * 3).fill(1)).setType('VEC3').setBuffer(buffer))
      }
      for (const name of ['TEXCOORD_0', 'TEXCOORD_1', 'TEXCOORD_2', 'TEXCOORD_3', '_TEXCOORD_4', 'NORMAL', 'TANGENT', 'JOINTS_0', 'WEIGHTS_0']) {
        prim.setAttribute(name, null)
      }
    }
  }

  await doc.transform(
    weld({ tolerance: 0.0001 }),
    join({ keepNamed: false }),
    dedup(),
    prune({ keepAttributes: false, keepLeaves: false }),
    meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
  )

  fs.mkdirSync(OUT_DIR, { recursive: true })
  await io.write(out, doc)

  const scene = root.listScenes()[0]
  const bbox = getBounds(scene)
  console.log(`[pack] ${map} -> ${(fs.statSync(out).size / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
  console.log(`[pack]   viewer-space bounds min [${bbox.min.map(v => v.toFixed(0)).join(',')}] max [${bbox.max.map(v => v.toFixed(0)).join(',')}]`)
}
console.log('[pack] done')
