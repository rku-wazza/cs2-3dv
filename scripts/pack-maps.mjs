/**
 * Pack the CS2 map exports into lean viewer GLBs:
 *
 *   node pack-maps.mjs <map> [<map> ...]
 *   node pack-maps.mjs              (every map with an export GLB)
 *
 * Input:  <export>/maps/<map>/<map>.glb  (Source 2 Viewer world export:
 *         every meshset as its own mesh, vertex colors on most prims,
 *         no materials/textures, 100-700 MB)
 * Output: assets/maps/<map>.glb         (one merged mesh, positions only
 *         + vertex colors, meshopt-compressed)
 *
 * Coordinate verification (measured on de_dust2, see git history):
 * the export GLB is glTF Y-up metres (VRF divides Source inches by 0.0254).
 * Cross-checked against assets/maps/de_dust2.mesh.bin.gz (whole-map
 * vertex grid) and the d2.dem player foot coordinates — footprint
 * correlation 0.64, side-view correlation 0.50, BOTH with zero offset:
 *
 *   game_x = glb_z * 39.3701
 *   game_y = glb_x * 39.3701
 *   game_z = glb_y * 39.3701
 *
 * and the viewer renders game (x, y, z) as three.js (x, z, -y), so the GLB
 * is baked directly in VIEWER space (no runtime transform):
 *
 *   viewer_x =  glb_z * 39.3701
 *   viewer_y =  glb_y * 39.3701
 *   viewer_z = -glb_x * 39.3701
 */
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS, KHRMeshQuantization, EXTMeshoptCompression } from '@gltf-transform/extensions'
import { dedup, prune, flatten, join, weld, transformMesh, meshopt, getBounds } from '@gltf-transform/functions'
import { MeshoptEncoder } from 'meshoptimizer'
import fs from 'node:fs'
import path from 'node:path'

const EXPORT_ROOT = '/home/r3try/Data/BACKUP/cs2_files/cs2_files_export/maps'
const OUT_DIR = new URL('../assets/maps/', import.meta.url).pathname
const SCALE = 39.3701 // Source inches per glTF metre (VRF exports 1 inch = 0.0254)

const args = process.argv.slice(2)
const mapDirs = args.length
  ? args.map(a => path.join(EXPORT_ROOT, path.basename(a)))
  : fs.readdirSync(EXPORT_ROOT).filter(d => fs.existsSync(path.join(EXPORT_ROOT, d, `${d}.glb`))).map(d => path.join(EXPORT_ROOT, d))

// viewer = M · glb (column-major, glTF convention)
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

  // Drop every extension we don't use (KHR_lights_punctual, texture
  // extensions, …); meshopt is re-added at the end.
  for (const ext of root.listExtensionsUsed()) {
    if (ext.extensionName === KHRMeshQuantization.extensionName || ext.extensionName === EXTMeshoptCompression.extensionName) continue
    ext.dispose()
  }

  // Bake every node transform into the vertices, then place the geometry in
  // viewer space so the runtime needs no transform at all.
  await doc.transform(flatten())
  for (const mesh of root.listMeshes()) transformMesh(mesh, M)

  // Colors live on most prims; give the rest a neutral white so join() can
  // merge everything into a single mesh (one draw call, one BVH).
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer()
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (!prim.getAttribute('COLOR_0')) {
        const count = prim.getAttribute('POSITION').getCount()
        const white = new Uint8Array(count * 4).fill(255)
        prim.setAttribute('COLOR_0', doc.createAccessor().setArray(white).setType('VEC4').setNormalized(true).setBuffer(buffer))
      }
      // Position + vertex color are all the viewer needs (MeshBasicMaterial).
      for (const name of ['TEXCOORD_0', 'TEXCOORD_1', 'TEXCOORD_2', '_TEXCOORD_4', 'NORMAL', 'TANGENT', 'JOINTS_0', 'WEIGHTS_0']) {
        prim.setAttribute(name, null)
      }
      // sRGB -> linear, the same conversion the mesh.bin.gz loader applies
      // (three expects linear-space vertex colors for the sRGB output pass).
      const color = prim.getAttribute('COLOR_0')
      const arr = color.getArray()
      if (arr instanceof Uint8Array || arr instanceof Int8Array) {
        for (let i = 0; i < color.getCount() * 4; i += 4) {
          for (let c = 0; c < 3; c++) {
            const v = arr[i + c] / 255
            arr[i + c] = Math.round((v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * 255)
          }
        }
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

  // Report the packed bounds in viewer space for the scale-check log.
  const scene = root.listScenes()[0]
  const bbox = getBounds(scene)
  console.log(`[pack] ${map} -> ${(fs.statSync(out).size / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
  console.log(`[pack]   viewer-space bounds min [${bbox.min.map(v => v.toFixed(0)).join(',')}] max [${bbox.max.map(v => v.toFixed(0)).join(',')}]`)
}
console.log('[pack] done')
