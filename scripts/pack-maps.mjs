/**
 * Pack the CS2 map exports into lean viewer GLBs with real tiled textures:
 *
 *   node pack-maps.mjs <map> [<map> ...]
 *   node pack-maps.mjs              (every map with an export GLB)
 *
 * Input:  <export>/maps/<map>/<map>.glb  (Source 2 Viewer world export:
 *         every meshset as its own mesh, UVs + normals on all prims,
 *         no materials/textures, 100-700 MB)
 * Output: assets/maps/<map>.glb         (one merged mesh; position/uv/normal;
 *         per-material baseColor textures resized to <=512px WebP via sharp
 *         and embedded (EXT_texture_webp), meshopt-compressed)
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
import { ALL_EXTENSIONS, KHRMeshQuantization, EXTMeshoptCompression, EXTTextureWebP } from '@gltf-transform/extensions'
import { dedup, prune, flatten, join, weld, transformMesh, meshopt, getBounds } from '@gltf-transform/functions'
import { MeshoptEncoder } from 'meshoptimizer'
import sharp from 'sharp'
import fs from 'node:fs'
import path from 'node:path'

const EXPORT_ROOT = '/home/r3try/Data/BACKUP/cs2_files_export/maps'
const MATERIALS_ROOT = '/home/r3try/Data/BACKUP/cs2_files_export'
const FACESET_MATS_PATH = new URL('./map-materials/faceset-materials.json', import.meta.url).pathname
const OUT_DIR = new URL('../assets/maps/', import.meta.url).pathname
const SCALE = 39.3701 // Source inches per glTF metre (VRF exports 1 inch = 0.0254)
const TEX_MAX = 128   // longest texture side; ~16 MB VRAM/map and every .glb well under GitHub's 100 MB

// ---------------------------------------------------------------- materials
// Primitive i of glTF mesh '<name>' maps to the i-th UNIQUE material of the
// matching '<name>_meshset_<N>.dmx' facesets (VRF merges same-material
// facesets into one primitive; multi-prim meshes split only on material).

let FACESET_MATS = null
try {
  FACESET_MATS = JSON.parse(fs.readFileSync(FACESET_MATS_PATH, 'utf8'))
} catch {
  console.log('[bake] no faceset-materials.json — no materials to assign')
}

// Untextured specials with no texture param at all: flat factors, never white.
const MATERIAL_FALLBACKS = {
  'materials/dev/black_simple.vmat': [22, 24, 28],          // #16181c charcoal (unlit black)
  'materials/liquids/inferno_fountain.vmat': [62, 92, 110], // #3e5c6e muted fountain blue-slate
}

const vmatCache = new Map()   // vmat path -> {solid:[r,g,b]} | {texPath,tint,layerTint,decal,alphaTest}
let bakeStats = { solid: 0, textured: 0, missing: 0, novmats: 0 }

function parseVec(s) {
  const m = s.match(/\[\s*([^\]]+)\]/)
  if (!m) return null
  return m[1].trim().split(/\s+/).map(Number)
}

function loadVmatPath(rel) {
  // Source props share materials across content roots: the map vpk stores
  // them under materials/<map>/..., shared model materials live under
  // materials/models/..., and extracted layout varies with the tool. Probe
  // the direct path first, then the known alternates.
  let p = MATERIALS_ROOT + '/' + rel
  if (!fs.existsSync(p)) {
    const alts = [
      p.replace('/models/de_inferno/', '/materials/de_inferno/'),
      rel.startsWith('models/') ? MATERIALS_ROOT + '/materials/' + rel : null,
      MATERIALS_ROOT + '/materials/de_inferno/' + rel,
    ]
    for (const a of alts) if (a && fs.existsSync(a)) { p = a; break }
  }
  return p
}

function resolveTexturePath(ref, vmatDir) {
  // ref is a vpk path like 'materials/.../foo_color.png', possibly a .vtex
  // with a '_psd_<hash>' or '_tga_<hash>' compiled-suffix.
  const stems = []
  const push = s => { if (s && !stems.includes(s)) stems.push(s) }
  const raw = ref.replace(/\.(png|tga|psd|vtex)$/i, '')
  push(raw)
  push(raw.replace(/(_psd|_tga|_psd_ng)_?[0-9a-f]{8}$/i, ''))
  for (const stem of stems) {
    const dir = path.dirname(MATERIALS_ROOT + '/' + stem)
    const base = path.basename(stem)
    if (fs.existsSync(MATERIALS_ROOT + '/' + stem + '.png')) return MATERIALS_ROOT + '/' + stem + '.png'
    const dirFiles = fs.existsSync(dir) ? fs.readdirSync(dir) : []
    const hit = dirFiles.find(f => f.toLowerCase().startsWith(base.toLowerCase()) && f.toLowerCase().endsWith('.png'))
    if (hit) return path.join(dir, hit)
  }
  // VRF-generated tint/inline textures next to the vmat
  const dirFiles = fs.existsSync(vmatDir) ? fs.readdirSync(vmatDir) : []
  const gen = dirFiles.find(f => f.toLowerCase().includes('_vmat_g_tcolor_') && f.toLowerCase().endsWith('.png'))
  if (gen) return path.join(vmatDir, gen)
  return null
}

function loadVmat(rel) {
  if (vmatCache.has(rel)) return vmatCache.get(rel)
  const p = loadVmatPath(rel)
  let out = null
  if (fs.existsSync(p)) {
    const text = fs.readFileSync(p, 'utf8')
    const shader = text.match(/"shader"\s+"([^"\n]+)"/)?.[1] ?? ''
    const tint = parseVec(text.match(/"g_vColorTint"\s+"([^"\n]+)"/)?.[1] ?? '[1 1 1 1]') ?? [1, 1, 1, 1]
    const translucent = /"F_TRANSLUCENT"\s+"1"/.test(text)
    // alpha-tested surfaces (foliage cards, grates): MASK mode renders the
    // texture's own alpha instead of translucent blending.
    const alphaTest = /"F_ALPHA_TEST"\s+"1"/.test(text) || /vegetation|foliage/i.test(shader) || /foliage|grass|grate/i.test(rel)
    // layer decals (bombsite letters, road striping): TextureColor is the
    // alpha MASK, the actual color is the TextureLayer1Color vector. Same
    // shape when TextureColor itself is a vector (e.g. puddles).
    const layerTintV = parseVec(text.match(/"TextureLayer1Color"\s+"([^"\n]+)"/)?.[1] ?? '')
      ?? parseVec(text.match(/"TextureColor"\s+"(\[[^"\n]+\])"/)?.[1] ?? '')
    // authoritative: compiled g_tColor; fallback: TextureColor param
    const refs = []
    const gT = text.match(/"g_tColor"\s+"([^"\n]+)"/)?.[1]
    const tCol = text.match(/"TextureColor"\s+"([^"\n]+)"/)?.[1]
    // multi-layer blend materials (csgo_environment_blend) split color across
    // TextureColor1/2/3; layer 1 is the dominant surface
    const tCol1 = text.match(/"TextureColor1"\s+"([^"\n]+)"/)?.[1]
    if (tCol && /\.(png|tga|psd|vtex)$/i.test(tCol)) refs.push(tCol)   // plain exported png name
    if (tCol1 && /\.(png|tga|psd|vtex)$/i.test(tCol1)) refs.push(tCol1) // blend layer 1
    if (gT && /\.(png|tga|psd|vtex)$/i.test(gT)) refs.push(gT)        // compiled vtex name
    let texPath = null
    for (const r of refs) {
      texPath = resolveTexturePath(r, path.dirname(p))
      if (texPath) break
    }
    if (texPath) {
      // when the color comes from a vector (layer tint / flat TextureColor),
      // the resolved texture is only the alpha mask: its RGB gets flattened
      // to the tint color at texture-build time (see webpFromPng).
      out = { texPath, tint: tint.slice(0, 3), decal: translucent, alphaTest: alphaTest && !translucent, layerTint: layerTintV?.slice(0, 3) }
      bakeStats.textured++
    } else if (refs.length === 0) {
      // no texture at all: the TextureColor/g_tColor value is a flat color
      const v = parseVec(tCol ?? gT ?? '')
      if (v) {
        out = { solid: v.slice(0, 3).map(c => Math.max(0, Math.min(255, Math.round(c * 255)))) }
        bakeStats.solid++
      }
    }
    if (!out) {
      // texture unresolvable: use the TextureColor vector when there is one;
      // shader-typed fallbacks for untextured specials (unlit black surfaces,
      // procedural water); else the tint. Never fall back to pure white.
      const v = layerTintV ?? parseVec(tCol ?? '')
      const over = MATERIAL_FALLBACKS[rel]
      let base
      if (over) base = over
      else if (v && refs.length === 0) base = v.slice(0, 3)              // intentional flat color
      else if (v && refs.length > 0) base = v.slice(0, 3).map(c => c * 0.55) // vtex-only tint -> muted
      else base = /black/.test(shader) ? [0.086, 0.094, 0.11]
        : /water|liquid/.test(shader) ? [0.243, 0.361, 0.431]
        : tint
      out = { solid: base.slice(0, 3).map(c => Math.max(0, Math.min(255, Math.round(c * 255)))) }
      bakeStats.missing++
      ;(bakeStats.missingList ??= []).push(rel)
    }
  } else {
    out = null
    bakeStats.missing++
    ;(bakeStats.missingList ??= []).push(rel + ' (vmat missing)')
  }
  vmatCache.set(rel, out)
  return out
}

const srgbToLinear = c => {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}

// Resize + encode an albedo PNG to embedded WebP. For layer-decal masks the
// RGB is flattened to the tint color and only the alpha channel survives.
async function webpFromPng(pngPath, flatRgb) {
  const resize = s => s.resize({ width: TEX_MAX, height: TEX_MAX, fit: 'inside', withoutEnlargement: true })
  if (flatRgb) {
    const { data, info } = await resize(sharp(pngPath).ensureAlpha()).raw().toBuffer({ resolveWithObject: true })
    for (let i = 0; i < data.length; i += 4) {
      data[i] = flatRgb[0]; data[i + 1] = flatRgb[1]; data[i + 2] = flatRgb[2]
    }
    return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).webp({ quality: 70 }).toBuffer()
  }
  return resize(sharp(pngPath)).webp({ quality: 70 }).toBuffer()
}

async function getDocMaterial(doc, matCache, texCache, rel, mat) {
  if (matCache.has(rel)) return matCache.get(rel)
  const name = rel ? rel.split('/').pop().replace(/\.vmat$/, '') : 'missing'
  const m = doc.createMaterial(name).setRoughnessFactor(0.92).setMetallicFactor(0).setDoubleSided(true)
  if (!mat) {
    // vmat file itself missing: muted neutral, never white
    m.setBaseColorFactor([0.62, 0.6, 0.56, 1])
  } else if (mat.solid) {
    const [r, g, b] = mat.solid
    m.setBaseColorFactor([srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), 1])
  } else {
    // textured: one shared WebP texture per resolved PNG (+ tint variant)
    const tint = mat.layerTint ?? mat.tint
    const key = mat.texPath + '|' + (mat.layerTint ? tint.join(',') : '')
    let tex = texCache.get(key)
    if (!tex) {
      const buf = await webpFromPng(mat.texPath, mat.layerTint ? tint : null)
      tex = doc.createTexture(name).setImage(new Uint8Array(buf)).setMimeType('image/webp')
      texCache.set(key, tex)
    }
    m.setBaseColorTexture(tex)
    const info = m.getBaseColorTextureInfo()
    info.setWrapS(10497).setWrapT(10497) // REPEAT — Source UVs assume wrapping
    if (mat.layerTint) m.setBaseColorFactor([srgbToLinear(tint[0]), srgbToLinear(tint[1]), srgbToLinear(tint[2]), 1])
    else if (tint && (tint[0] !== 1 || tint[1] !== 1 || tint[2] !== 1)) {
      m.setBaseColorFactor([srgbToLinear(Math.round(tint[0] * 255)), srgbToLinear(Math.round(tint[1] * 255)), srgbToLinear(Math.round(tint[2] * 255)), 1])
    }
    if (mat.decal) m.setAlphaMode('BLEND')
    else if (mat.alphaTest) m.setAlphaMode('MASK').setAlphaCutoff(0.5)
  }
  matCache.set(rel, m)
  return m
}

async function bakeMaterials(doc, map) {
  const tbl = FACESET_MATS?.[map] ?? {}
  const root = doc.getRoot()
  const texCache = new Map()   // png path (+tint) -> Document Texture
  const matCache = new Map()   // vmat rel -> Document Material
  for (const mesh of root.listMeshes()) {
    // Names come in shapes: '<worldnode>.meshset_<N>' (or without the dot:
    // '<worldnode>meshset_<N>'), plus '<...>_fragment<k>' shards.
    const raw = mesh.getName().includes('_meshset')
      ? mesh.getName()
      : mesh.getName().replace(/\.?meshset/, '_meshset')
    let dmxName = tbl[raw] !== undefined ? raw : raw.replace(/_fragment\d+$/, '')
    if (tbl[dmxName] === undefined) {
      // fragment names may also lack the _meshset_N suffix entirely
      const stripped = raw.replace(/_fragment\d+$/, '')
      const key = Object.keys(tbl).find(k => k.startsWith(stripped + '_meshset_'))
      if (key) dmxName = key
    }
    const fsMats = tbl[dmxName]
    if (!fsMats) { bakeStats.novmats += mesh.listPrimitives().length; continue }
    const uniq = []
    for (const m of fsMats) if (m && !uniq.includes(m)) uniq.push(m)
    const prims = mesh.listPrimitives()
    for (let i = 0; i < prims.length; i++) {
      const rel = uniq[Math.min(i, uniq.length - 1)]
      const mat = rel ? loadVmat(rel) : null
      // Textured materials need UVs; the export always carries TEXCOORD_0,
      // but guard against surprises so a texture never renders un-UVED.
      if (mat?.texPath && !prims[i].getAttribute('TEXCOORD_0')) mat = { solid: [190, 186, 178] }
      prims[i].setMaterial(await getDocMaterial(doc, matCache, texCache, rel, mat))
    }
  }
}

// de_ancient jungle: the giant banyan/tropical canopies and the skybox tree
// cards extend far beyond the playable area (radar rect: game x [-2953, 2167],
// y [-2956, 2164]), and each merged prim spans both in-map and out-of-map
// space — so the trim is per TRIANGLE: keep faces whose centroid is inside
// the rect (+150u margin). In-map plants (ferns/roots/yucca, other materials)
// are untouched; a canopy overhanging a wall gets clipped at the wall.
const ANCIENT_CANOPY = /ancient_banyan|ancient_tropical_foliage|skybox_tree_cards|tree_dead_branches/
const ANCIENT_RECT = { gx: [-2953 - 150, 2167 + 150], gy: [-2956 - 150, 2164 + 150] } // game units

function trimCanopyTriangles(doc, map) {
  if (map !== 'de_ancient') return
  const root = doc.getRoot()
  const buffer = root.listBuffers()[0] ?? doc.createBuffer()
  let kept = 0, dropped = 0
  for (const mesh of root.listMeshes()) {
    for (const prim of [...mesh.listPrimitives()]) {
      const matName = prim.getMaterial()?.getName() ?? ''
      if (!ANCIENT_CANOPY.test(matName)) continue
      const pos = prim.getAttribute('POSITION')
      if (!pos) continue
      const pa = pos.getArray()
      const idx = prim.getIndices()
      const vc = pos.getCount()
      const src = idx ? idx.getArray() : (() => { const a = new Uint32Array(vc); for (let i = 0; i < vc; i++) a[i] = i; return a })()
      const out = []
      for (let t = 0; t < src.length; t += 3) {
        const i0 = src[t], i1 = src[t + 1], i2 = src[t + 2]
        // positions are viewer-space after transformMesh: game x = viewer x,
        // game y = -viewer z
        const mx = (pa[i0 * 3] + pa[i1 * 3] + pa[i2 * 3]) / 3
        const mz = (pa[i0 * 3 + 2] + pa[i1 * 3 + 2] + pa[i2 * 3 + 2]) / 3
        if (mx >= ANCIENT_RECT.gx[0] && mx <= ANCIENT_RECT.gx[1]
          && -mz >= ANCIENT_RECT.gy[0] && -mz <= ANCIENT_RECT.gy[1]) { out.push(i0, i1, i2); kept++ }
        else dropped++
      }
      if (out.length === 0) { prim.dispose(); continue }
      if (out.length !== src.length) {
        prim.setIndices(doc.createAccessor().setArray(new Uint32Array(out)).setBuffer(buffer))
      }
    }
  }
  console.log(`[foliage] de_ancient: kept ${kept} / dropped ${dropped} canopy triangles outside the playable rect`)
}

const args = process.argv.slice(2)
const mapDirs = args.length
  ? args.map(a => path.join(EXPORT_ROOT, path.basename(a)))
  : fs.readdirSync(EXPORT_ROOT).filter(d => fs.existsSync(path.join(EXPORT_ROOT, d, `${d}.glb`))).map(d => path.join(EXPORT_ROOT, d))

// viewer = M · glb (column-major, glTF convention); transformMesh also
// transforms NORMAL (applyNormalMatrix), so lit rendering stays correct.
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
  // extensions, …); meshopt/webp are re-added below.
  for (const ext of root.listExtensionsUsed()) {
    if (ext.extensionName === KHRMeshQuantization.extensionName || ext.extensionName === EXTMeshoptCompression.extensionName) continue
    ext.dispose()
  }

  // Assign per-material Document materials (with embedded WebP albedos)
  // BEFORE flatten() renames and merges the meshes (primitive i <-> unique
  // faceset material of the matching dmx meshset).
  if (FACESET_MATS) await bakeMaterials(doc, map)

  // Nodraw tool geometry never renders in game: hammer brushes, decal overlay
  // projections (pattern lives in texture alpha — unreproducible; they
  // z-fight over the base surface), and any prim whose material lives under
  // materials/tools/ (blocklight volumes, clip brushes, …), and fog/dust/
  // steam volumes from materials/effects (invisible ambience), and
  // see-through glass (alpha-blended reflections are unreproducible;
  // opaque/stained window materials stay).
  const isNodraw = m => m.startsWith('materials/tools/') || /effects\/smoke\/|fog|lightshaft/i.test(m)
    || (/glass/i.test(m) && !/opaque|stained/i.test(m))
  for (const mesh of [...root.listMeshes()]) {
    const rawName = mesh.getName()
    const dmxName = rawName.includes('_meshset') ? rawName : rawName.replace(/\.?meshset/, '_meshset')
    if (/\.hammer_mesh/.test(rawName) || /_mesh_overlay\d/.test(dmxName)) { mesh.dispose(); continue }
    const fsMats = FACESET_MATS?.[map]?.[dmxName]
    if (!fsMats) continue
    const uniq = []
    for (const m of fsMats) if (m && !uniq.includes(m)) uniq.push(m)
    if (!uniq.length || uniq.every(isNodraw)) mesh.dispose()
  }

  // Bake every node transform into the vertices (incl. normals), then place
  // the geometry in viewer space so the runtime needs no transform at all.
  await doc.transform(flatten())
  for (const mesh of root.listMeshes()) transformMesh(mesh, M)
  trimCanopyTriangles(doc, map)

  // Keep position + uv + normal (Lambert lighting + tiled textures); drop
  // everything else, including the export's unused vertex colors.
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      prim.setAttribute('COLOR_0', null)
      for (const name of ['TEXCOORD_1', 'TEXCOORD_2', '_TEXCOORD_4', 'TANGENT', 'JOINTS_0', 'WEIGHTS_0']) {
        prim.setAttribute(name, null)
      }
    }
  }

  doc.createExtension(EXTTextureWebP)

  await doc.transform(
    weld({ tolerance: 0.0001 }),
    join({ keepNamed: false }), // prims sharing a material merge -> one draw call per material
    dedup(),
    prune({ keepAttributes: false, keepLeaves: false }),
    meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
  )

  fs.mkdirSync(OUT_DIR, { recursive: true })
  await io.write(out, doc)

  const texCount = root.listTextures().length
  const matCount = root.listMaterials().length
  if (FACESET_MATS) console.log(`[bake] ${map}: solid=${bakeStats.solid} textured=${bakeStats.textured} missing=${bakeStats.missing} no-vmat-prims=${bakeStats.novmats} textures=${texCount} materials=${matCount}`)
  if (bakeStats.missingList?.length) console.log('[bake-missing]', [...new Set(bakeStats.missingList)].length, 'unique;', bakeStats.missingList.slice(0, 8))
  bakeStats = { solid: 0, textured: 0, missing: 0, novmats: 0 }

  // Report the packed bounds in viewer space for the scale-check log.
  const scene = root.listScenes()[0]
  const bbox = getBounds(scene)
  console.log(`[pack] ${map} -> ${(fs.statSync(out).size / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
  console.log(`[pack]   viewer-space bounds min [${bbox.min.map(v => v.toFixed(0)).join(',')}] max [${bbox.max.map(v => v.toFixed(0)).join(',')}]`)
}
console.log('[pack] done')
