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
import { dedup, prune, flatten, join, weld, transformMesh, clearNodeTransform, meshopt, getBounds, simplifyPrimitive } from '@gltf-transform/functions'
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer'
import sharp from 'sharp'
import fs from 'node:fs'
import path from 'node:path'

// Sources now live in-repo: assets/maps/<map>/<map>.glb (raw Source 2
// Viewer world export per map; the packed output lands next to the folders).
// Textures/vmats still come from the external export root's materials/.
const EXPORT_ROOT = '/home/r3try/Data/BACKUP/cs2_files/cs2_files_export/maps_raw_glb'
const MATERIALS_ROOT = '/home/r3try/Data/BACKUP/cs2_files/cs2_files_export'
const FACESET_MATS_PATH = new URL('./map-materials/faceset-materials.json', import.meta.url).pathname
const OUT_DIR = new URL('../assets/maps/', import.meta.url).pathname
const SCALE = 39.3701 // Source inches per glTF metre (VRF exports 1 inch = 0.0254)
const TEX_MAX = 128        // longest texture side for opaque albedos
const TEX_MAX_MASK = 256   // alpha-tested cutouts (foliage/gates): 128px disintegrates thin leaves
const TEX_MAX_DECAL = 256  // blend decals (graffiti, cracks, glyphs): thin strokes die at 128px

// Two-layer blend materials (csgo_environment_blend etc.) are composited at
// PACK time into one albedo: Layer 2 (the moss/tile overlay) is masked over
// Layer 1 by Layer 2's own heightmap around g_flHeightMapZeroPoint2. Source
// evaluates the same blend per texel, so a texture-space composite is exact
// for the shared UV set, costs nothing at runtime, and keeps ONE texture and
// ONE opaque material per blend vmat.
// Simplification is restricted to SMALL, self-contained clutter meshes.
// simplifyPrimitive's error is RELATIVE to the primitive's own bounding
// sphere, so the 1,500-3,160-inch world-spanning facades (inferno_stone_wall*,
// bk01_trim_*, n0_lr0_c16_*) got a 4% budget = 60-126 INCHES of allowed
// movement: it tore diagonal holes through walls and collapsed doorway
// floors. Anything wider than SIMPLIFY_MAX_SPAN (13 m) is now left at full
// resolution, and the meshes that do get simplified keep their border
// vertices pinned (lockBorder) with a 1.5% budget (≈4 in on a crate).
const SIMPLIFY_MIN_TRIS = +(process.env.SIMPLIFY_MIN_TRIS || 1200)
const SIMPLIFY_RATIO = +(process.env.SIMPLIFY_RATIO || 0.5)
const SIMPLIFY_ERROR = +(process.env.SIMPLIFY_ERROR || 0.015)
// Hard ceiling on the ABSOLUTE world-space error a simplification may
// introduce, in inches. simplifyPrimitive's `error` is relative to the
// primitive's bounding sphere, so the effective budget is recomputed per
// primitive from its own radius: a 1,600-inch-radius facade gets a 0.00125
// ratio (= 2 inches) instead of the old flat 4% (= 64 inches of shredding),
// while a 40-inch crate still gets the full SIMPLIFY_ERROR.
const SIMPLIFY_ABS_ERROR = +(process.env.SIMPLIFY_ABS_ERROR || 2)
// Decorative clutter (lamps, gutters, cables, bicycles, curbs, parasols,
// door trim...) is what bloats the VRF export: inferno alone ships 8.3M tris
// because every lamp post is 84k triangles. Those pieces are never part of
// the walkable silhouette, so they get a looser relative budget (still
// lockBorder + an absolute 6-inch ceiling) instead of being skipped outright
// when their hull is large. Structural walls/floors/plaster stay on the
// absolute 2-inch path above.
const DECOR_ERROR = +(process.env.DECOR_ERROR || 0.006)
const DECOR_RATIO = +(process.env.DECOR_RATIO || 0.3)
const DECOR_ABS_ERROR = +(process.env.DECOR_ABS_ERROR || 6)
const DECOR_RE = /(vespa|trike|bicycle|chair|table|lamp|gutter|cable|curb|bollard|statue|barrel|bag_|_bag|planter|scaffold|door_detail|stone_wall_09_trim|stone_trim_block|roofkit|parasol|basket|pot_|vase|cart_|wheel|lantern|awning|cloth|hanging|spindle|debris|bottle|paper|poster|sign_|_sign)/i

// vmat color keys, collected verbatim from decompiled CS2 vmats:
//   csgo_complex (model tint):    g_vColorTint + F_TINT_MASK/TextureTintMask
//   csgo_environment_blend:       TextureColor1/2, g_vTextureColorTint1/2,
//                                 TextureLayer1Color (decal masks)
//   csgo_foliage / grass:         F_ALPHA_TEST + g_flAlphaTestReference cutout
function vmatVec(text, key) {
  return parseVec(text.match(new RegExp(`"${key}"\\s+"([^"\\n]+)"`))?.[1] ?? '')
}
function vmatFloat(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s+"?([0-9.]+)"?`))
  return m ? parseFloat(m[1]) : null
}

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

// Per-entity hammer_mesh chunks (props the world export keeps outside the
// aggregated meshsets — e.g. mirage's A-site crate stacks). Generated by
// scripts/extract-hammer-materials.py from the vpk's decompiled entity
// models: mesh name -> the vmat(s) that chunk renders with.
const HAMMER_MATS = {}
for (const m of ['de_mirage', 'de_anubis', 'de_cache', 'de_dust2', 'de_inferno', 'de_nuke', 'de_ancient']) {
  try { HAMMER_MATS[m] = JSON.parse(fs.readFileSync(new URL(`map-materials/${m}.hammer.json`, import.meta.url), 'utf8')) } catch { /* none */ }
}

// Untextured specials with no texture param at all: flat factors, never white.
// Values are 0..255 sRGB BYTES (they are bytes, not 0..1 floats — the
// unresolvable-texture branch must not scale them again; the 255x overflow
// bug clamped black_simple and inferno_fountain to pure white).
const MATERIAL_FALLBACKS = {
  'materials/dev/black_simple.vmat': [22, 24, 28],          // #16181c charcoal (unlit black)
  'materials/liquids/inferno_fountain.vmat': [62, 92, 110], // #3e5c6e muted fountain blue-slate
}

const vmatCache = new Map()   // vmat path -> {solid:[r,g,b]} | {texPath,tint,layerTint,decal,alphaTest}
let bakeStats = { solid: 0, textured: 0, missing: 0, novmats: 0, blend: 0 }

// Nodraw classification shared by bakeMaterials (per primitive) and the mesh
// loop: material paths that never render in game.
const isNodraw = m => m.startsWith('materials/tools/') || /effects\/smoke\/|fog|lightshaft/i.test(m)
  || (/glass/i.test(m) && !/opaque|stained/i.test(m))
// Primitives bakeMaterials resolved to a nodraw vmat (removed later, so a
// blocklight volume can go without taking its crate with it).
let NODRAW_PRIMS = []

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
    // All color vectors are 0..1 floats in the vmat (parseVec). They are
    // treated as sRGB and converted to linear at material build time.
    const tint = vmatVec(text, 'g_vColorTint') ?? [1, 1, 1, 1]
    const tint1 = vmatVec(text, 'g_vTextureColorTint1')
    const tint2 = vmatVec(text, 'g_vTextureColorTint2')
    // Overlays/decals never carry F_TRANSLUCENT — they announce blending with
    // their own flags: csgo_static_overlay.vfx + F_BLEND_MODE "1|2|3" (the
    // inferno graffiti/bombsite signs, anubis glyphs), csgo_decalmodulate.vfx
    // + F_OVERLAY (nuke asphalt cracks). Packed as OPAQUE these drew their
    // texture's black background as giant black floor/wall quads — the crack
    // textures alone are ~59% alpha=0. Shader name + flags decide; filenames
    // stay out of it (a "_decal_" opaque wall texture exists in the wild).
    const overlayDecal = /static_overlay|decalmodulate/i.test(shader)
      || /"F_OVERLAY"\s+"1"/.test(text)
      || /"F_BLEND_MODE"\s+"[1-9]/.test(text)
      || /"F_MODULATE_2X"\s+"1"/.test(text)
    const translucent = /"F_TRANSLUCENT"\s+"1"/.test(text) || overlayDecal
    // csgo_environment_blend / csgo_grass_blend composite TWO albedo layers.
    // TextureColor1/2 are complete, already-coloured stone/moss/tile textures
    // and g_vTextureColorTint1/2 are per-layer multipliers the shader applies
    // THROUGH the layer mask — multiplying a whole surface by them (as a
    // single-layer material) painted Inferno's tile floors crimson and left
    // Ancient's moss walls flat. Blend vmats therefore keep their textures
    // untinted and are composited into one albedo below.
    const isBlend = /_blend\b/i.test(shader)
    // alpha-tested surfaces (foliage cards, grates): MASK mode renders the
    // texture's own alpha instead of translucent blending. Only the vmat's own
    // flags decide it: blend shaders use their alpha channel as a blend/ground
    // weight, so a filename match ("_grass_blend") must never turn them into
    // cutouts — that punched see-through holes through every blended wall.
    const alphaRef = vmatFloat(text, 'g_flAlphaTestReference')
    // ONLY these two set alphaTest. g_flAlphaTestReference alone is present on
    // solid opaque materials too (it is an unused default in many vmat
    // presets), so trusting it compiled plastic_crate_kit_01 (82k tris) and
    // terrace_parasol_01 (80k tris) as MASK — DoubleSide + per-fragment
    // discard on solid geometry, which cost more than it saved.
    const alphaTest = /"F_ALPHA_TEST"\s+"1"/.test(text)
      || /vegetation|foliage/i.test(shader)
    // layer decals (bombsite letters, road striping): TextureColor is the
    // alpha MASK, the actual color is the TextureLayer1Color vector. Same
    // shape when TextureColor itself is a vector (e.g. puddles).
    const tCol = text.match(/"TextureColor"\s+"([^"\n]+)"/)?.[1]
    const layerTintV = vmatVec(text, 'TextureLayer1Color')
      ?? (/\[[^"\n]+\]/.test(tCol ?? '') ? parseVec(tCol) : null)
    // Texture refs, per shader family:
    //   csgo_complex:            TextureColor
    //   csgo_environment(_blend): TextureColor1 + TextureColor2 (+ tints 1/2)
    //   compiled fallback:       g_tColor[1]
    // The packed viewer renders ONE albedo per material: pick the first layer
    // that resolves and carry ITS layer tint (tint1 for layer 1, tint2 for
    // layer 2) — two layers of the same blend vmat must not dedup-merge onto
    // one untinted material.
    const gT = text.match(/"g_tColor"\s+"([^"\n]+)"/)?.[1]
    const tCol1 = text.match(/"TextureColor1"\s+"([^"\n]+)"/)?.[1]
    const tCol2 = text.match(/"TextureColor2"\s+"([^"\n]+)"/)?.[1]
    const gT1 = text.match(/"g_tColor1"\s+"([^"\n]+)"/)?.[1]
    const refs = []
    if (tCol && /\.(png|tga|psd|vtex)$/i.test(tCol)) refs.push({ ref: tCol, tint: tint.slice(0, 3) })
    // blend layer tints are per-layer multipliers applied through the layer
    // mask; on their own they only discolour the layer (see isBlend above)
    const WHITE = [1, 1, 1]
    if (tCol1 && /\.(png|tga|psd|vtex)$/i.test(tCol1)) refs.push({ ref: tCol1, tint: isBlend ? WHITE : (tint1 ?? tint).slice(0, 3) })
    if (tCol2 && /\.(png|tga|psd|vtex)$/i.test(tCol2)) refs.push({ ref: tCol2, tint: isBlend ? WHITE : (tint2 ?? tint).slice(0, 3) })
    if (gT && /\.(png|tga|psd|vtex)$/i.test(gT)) refs.push({ ref: gT, tint: tint.slice(0, 3) })
    if (gT1 && /\.(png|tga|psd|vtex)$/i.test(gT1)) refs.push({ ref: gT1, tint: (tint1 ?? tint).slice(0, 3) })
    // Blend vmat with both layers resolvable: composite Layer 2 over Layer 1
    // with Layer 2's height map as the mask (see blendLayers below).
    if (isBlend && tCol1 && tCol2) {
      const l1 = resolveTexturePath(tCol1, path.dirname(p))
      const l2 = tCol1 === tCol2 ? null : resolveTexturePath(tCol2, path.dirname(p))
      if (l1 && l2) {
        const hRef = text.match(/"TextureHeight2"\s+"([^"\n]+)"/)?.[1]
        const h2 = hRef ? resolveTexturePath(hRef, path.dirname(p)) : null
        out = {
          texPath: l1, layers: [l1, l2], height2: h2,
          heightZero: vmatFloat(text, 'g_flHeightMapZeroPoint2') ?? 0.5,
          heightSoft: Math.max(0.02, vmatFloat(text, 'g_flBorderSoftness2') ?? 0.12),
          decal: false, alphaTest: false, alphaCutoff: 0.5,
        }
        bakeStats.textured++
        vmatCache.set(rel, out)
        return out
      }
    }
    let texPath = null
    let chosen = null
    for (const r of refs) {
      texPath = resolveTexturePath(r.ref, path.dirname(p))
      if (texPath) { chosen = r; break }
    }
    if (texPath) {
      // when the color comes from a vector (layer tint / flat TextureColor),
      // the resolved texture is only the alpha mask: its RGB gets flattened
      // to the tint color at texture-build time (see webpFromPng).
      const decal = translucent || !!layerTintV
      out = {
        texPath, tint: chosen.tint, decal,
        alphaTest: alphaTest && !translucent,
        alphaCutoff: alphaRef != null ? Math.min(0.95, Math.max(0.05, alphaRef)) : 0.5,
        layerTint: layerTintV?.slice(0, 3),
      }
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
      const over = MATERIAL_FALLBACKS[rel]
      if (over) {
        // already 0..255 bytes — use directly
        out = { solid: over.slice(0, 3) }
      } else {
        const v = layerTintV ?? parseVec(tCol ?? '')
        let base
        if (v && refs.length === 0) base = v.slice(0, 3).map(c => Math.round(c * 255))              // intentional flat color
        else if (v && refs.length > 0) base = v.slice(0, 3).map(c => Math.round(c * 0.55 * 255))   // vtex-only tint -> muted
        else {
          const f = /black/.test(shader) ? [0.086, 0.094, 0.11]
            : /water|liquid/.test(shader) ? [0.243, 0.361, 0.431]
            : tint
          base = f.slice(0, 3).map(c => Math.round(c * 255))
        }
        out = { solid: base }
      }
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

// WebGL mip generation averages straight (non-premultiplied) RGBA, so the
// RGB of fully transparent texels bleeds into the leaf colour at mip 1+.
// Source cutouts store black (or white) there, which turned every distant
// fern/bush card solid black until the camera was close enough to sample
// mip 0. Grow the nearest opaque colour outward instead: each pass fills the
// still-transparent texels with the mean RGB of their already-filled
// neighbours, so every mip level keeps the leaf colour.
function dilateTransparent(data, W, H, ch) {
  const total = W * H
  const done = new Uint8Array(total)
  const pending = []
  for (let i = 0; i < total; i++) {
    if (data[i * ch + 3] > 0) done[i] = 1
    else pending.push(i)
  }
  if (!pending.length) return 0
  let filled = 0
  for (let pass = 0; pass < 8 && pending.length; pass++) {
    const next = []
    const newly = []
    for (const i of pending) {
      const x = i % W, y = (i / W) | 0
      let r = 0, g = 0, b = 0, n = 0
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= H) continue
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue
          const xx = x + dx
          if (xx < 0 || xx >= W) continue
          const j = yy * W + xx
          if (!done[j]) continue
          const o = j * ch
          r += data[o]; g += data[o + 1]; b += data[o + 2]; n++
        }
      }
      if (n) { newly.push([i, r / n, g / n, b / n]); filled++ } else next.push(i)
    }
    for (const [i, r, g, b] of newly) {
      const o = i * ch
      data[o] = Math.round(r); data[o + 1] = Math.round(g); data[o + 2] = Math.round(b)
      done[i] = 1
    }
    pending.length = 0
    for (const i of next) pending.push(i)
    if (!newly.length) break
  }
  return filled
}

// Resize + encode an albedo PNG to embedded WebP. For layer-decal masks the
// RGB is flattened to the tint color and only the alpha channel survives.
async function webpFromPng(pngPath, flatRgb, mask, opts = {}) {
  // Blend decals share the alpha-aware path: their transparent texels also
  // bleed colour into mips, and thin strokes/cracks need the 256px budget.
  const decal = !!opts.decal && !flatRgb
  const texMax = mask ? TEX_MAX_MASK : decal ? TEX_MAX_DECAL : TEX_MAX
  const resize = s => s.resize({ width: texMax, height: texMax, fit: 'inside', withoutEnlargement: true })
  if (flatRgb) {
    // flatRgb arrives as 0..1 vmat floats (parseVec); write 0..255 bytes.
    const flat = flatRgb.map(c => Math.max(0, Math.min(255, Math.round(c * 255))))
    const { data, info } = await resize(sharp(pngPath).ensureAlpha()).raw().toBuffer({ resolveWithObject: true })
    for (let i = 0; i < data.length; i += 4) {
      data[i] = flat[0]; data[i + 1] = flat[1]; data[i + 2] = flat[2]
    }
    return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).webp({ quality: 70 }).toBuffer()
  }
  if (mask || decal) {
    // Alpha-tested cutouts (foliage cards, gates) and blend decals (graffiti,
    // cracks, pylons): Source stores color only inside the opaque texels —
    // the transparent texels are white/black. A naive sharp resize averages
    // those RGBs across alpha, bleeding pale halos into every leaf edge and
    // washing the whole card toward white. Premultiplied alpha fixes it:
    // color' = color*a survives area-averaging without bleeding;
    // un-premultiply afterwards.
    const { data, info } = await sharp(pngPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const W = info.width, H = info.height, ch = info.channels
    dilateTransparent(data, W, H, ch)
    if (W > texMax || H > texMax) {
      const kx = Math.ceil(W / texMax), ky = Math.ceil(H / texMax)
      const k = Math.max(kx, ky)
      const ow = Math.ceil(W / k), oh = Math.ceil(H / k)
      const out = new Uint8Array(ow * oh * 4)
      const acc = new Float64Array(4)
      for (let oy = 0; oy < oh; oy++) {
        const y0 = oy * k, y1 = Math.min(H, y0 + k)
        for (let ox = 0; ox < ow; ox++) {
          const x0 = ox * k, x1 = Math.min(W, x0 + k)
          acc.fill(0)
          let n = 0
          for (let y = y0; y < y1; y++) {
            let idx = (y * W + x0) * ch
            for (let x = x0; x < x1; x++, idx += ch, n++) {
              const a = data[idx + 3] / 255
              acc[0] += data[idx] * a; acc[1] += data[idx + 1] * a; acc[2] += data[idx + 2] * a; acc[3] += data[idx + 3]
            }
          }
          const o = (oy * ow + ox) * 4
          // acc[3] sums the 0..255 alpha bytes, so the mean is ALREADY 0..255
          // (the old *255 here overflowed every cutout to opaque and turned
          // alpha-tested walls/foliage into solid cards).
          const aAvg = acc[3] / n
          out[o + 3] = Math.round(aAvg)
          if (acc[3] > 0) {
            // un-premultiply: mean premul color (acc/n, rgb·a scale 0..255)
            // divided by mean alpha (acc[3]/n/255) -> rgb * 255 / acc[3]
            out[o] = Math.min(255, Math.round(acc[0] * 255 / acc[3]))
            out[o + 1] = Math.min(255, Math.round(acc[1] * 255 / acc[3]))
            out[o + 2] = Math.min(255, Math.round(acc[2] * 255 / acc[3]))
          }
        }
      }
      return sharp(out, { raw: { width: ow, height: oh, channels: 4 } }).webp({ quality: 70 }).toBuffer()
    }
  }
  const { data, info } = await resize(sharp(pngPath)).raw().toBuffer({ resolveWithObject: true })
  if (opts.liftBlack) {
    // Source ships the shipping crates with a ~33,33,31 albedo, and the map
    // draws with a baked ambient floor of ~0.14 — the product is #050505, so
    // the whole crate reads as a black hole while its latches stay lit. Add a
    // flat shadow lift (offset, not gain: panel ribs keep their contrast) to
    // near-black texels of the crates/containers only.
    const ch = info.channels
    for (let i = 0; i < data.length; i += ch) {
      if (Math.max(data[i], data[i + 1], data[i + 2]) < 60) {
        data[i] = Math.min(255, data[i] + 22)
        data[i + 1] = Math.min(255, data[i + 1] + 22)
        data[i + 2] = Math.min(255, data[i + 2] + 22)
      }
    }
  }
  return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } }).webp({ quality: 70 }).toBuffer()
}

// Composite a two-layer blend vmat into ONE albedo texture.
// Source's csgo_environment_blend draws Layer 1 everywhere and masks Layer 2
// in with Layer 2's height map somewhere around g_flHeightMapZeroPoint2, so a
// per-texel mix at pack time reproduces the painted result exactly (both
// layers sample the same UVs). Layer 2's own RGB stays untouched.
async function blendLayers(l1, l2, h2, zero, soft) {
  const w = TEX_MAX, h = TEX_MAX
  const layer1 = await sharp(l1).resize({ width: w, height: h, fit: 'fill' }).removeAlpha().raw().toBuffer()
  const layer2 = await sharp(l2).resize({ width: w, height: h, fit: 'fill' }).removeAlpha().raw().toBuffer()
  let mask = null
  if (h2) {
    const hm = await sharp(h2).resize({ width: w, height: h, fit: 'fill' }).greyscale().raw().toBuffer()
    mask = new Float32Array(w * h)
    const lo = Math.max(0, zero - soft), hi = Math.min(1, zero + soft)
    for (let i = 0; i < w * h; i++) {
      const t = (hm[i] / 255 - lo) / Math.max(1e-4, hi - lo)
      const s = Math.max(0, Math.min(1, t))
      mask[i] = s * s * (3 - 2 * s)
    }
  }
  const out = Buffer.alloc(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    const a = mask ? mask[i] : 0.5
    for (let k = 0; k < 3; k++) out[i * 3 + k] = Math.round(layer1[i * 3 + k] * (1 - a) + layer2[i * 3 + k] * a)
  }
  return sharp(out, { raw: { width: w, height: h, channels: 3 } }).webp({ quality: 74 }).toBuffer()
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
    // All vmat color vectors are 0..1 sRGB floats (parseVec): convert to
    // 0..255 bytes for texture pixels and srgbToLinear(bytes) for factors.
    if (mat.layers) {
      // pre-composited two-layer blend albedo (no tint: the layers are
      // already full-colour and Source tints them per-layer, not globally)
      const key = 'blend|' + mat.layers.join('|') + '|' + (mat.height2 ?? '')
      let tex = texCache.get(key)
      if (!tex) {
        const buf = await blendLayers(mat.layers[0], mat.layers[1], mat.height2, mat.heightZero, mat.heightSoft)
        tex = doc.createTexture(name).setImage(new Uint8Array(buf)).setMimeType('image/webp')
        texCache.set(key, tex)
      }
      bakeStats.blend++
      m.setBaseColorTexture(tex)
      const info = m.getBaseColorTextureInfo()
      info.setWrapS(10497).setWrapT(10497) // REPEAT — Source UVs assume wrapping
      matCache.set(rel, m)
      return m
    }
    const tint = mat.layerTint ?? mat.tint
    // Charcoal-albedo crates/containers get the pack-time shadow lift.
    const liftBlack = !mat.alphaTest && /crate|shipping|container|chest/i.test(rel ?? name)
    const key = mat.texPath + '|' + (mat.layerTint ? tint.join(',') : '') + '|' + (mat.alphaTest ? 'mask' : mat.decal ? 'decal' : 'op') + (liftBlack ? '|lift' : '')
    let tex = texCache.get(key)
    if (!tex) {
      const buf = await webpFromPng(mat.texPath, mat.layerTint ? tint : null, !!mat.alphaTest, { liftBlack, decal: !!mat.decal })
      tex = doc.createTexture(name).setImage(new Uint8Array(buf)).setMimeType('image/webp')
      texCache.set(key, tex)
    }
    m.setBaseColorTexture(tex)
    const info = m.getBaseColorTextureInfo()
    info.setWrapS(10497).setWrapT(10497) // REPEAT — Source UVs assume wrapping
    const isWhiteTint = !tint || (tint[0] === 1 && tint[1] === 1 && tint[2] === 1)
    if (!isWhiteTint) {
      const bytes = tint.map(c => Math.max(0, Math.min(255, Math.round(c * 255))))
      m.setBaseColorFactor([srgbToLinear(bytes[0]), srgbToLinear(bytes[1]), srgbToLinear(bytes[2]), 1])
    }
    if (mat.decal) m.setAlphaMode('BLEND')
    else if (mat.alphaTest) m.setAlphaMode('MASK').setAlphaCutoff(mat.alphaCutoff ?? 0.5)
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
    let fsMats = tbl[dmxName]
    if (!fsMats) {
      // entity hammer_mesh chunk: its vmat list comes from the decompiled
      // entity model (scripts/map-materials/<map>.hammer.json)
      const h = HAMMER_MATS[map]?.[mesh.getName()]
      if (h && h.length) fsMats = h
    }
    if (!fsMats) { bakeStats.novmats += mesh.listPrimitives().length; continue }
    const uniq = []
    for (const m of fsMats) if (m && !uniq.includes(m)) uniq.push(m)
    const prims = mesh.listPrimitives()
    for (let i = 0; i < prims.length; i++) {
      const rel = uniq[Math.min(i, uniq.length - 1)]
      if (rel && isNodraw(rel)) { NODRAW_PRIMS.push(prims[i]); continue }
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

// Determinant of a glTF column-major 4x4 (upper-left 3x3): < 0 means the
// placement mirrors, which flips triangle winding once baked into vertices.
function matrixDeterminant(m) {
  return m[0] * (m[5] * m[10] - m[6] * m[9])
    - m[4] * (m[1] * m[10] - m[2] * m[9])
    + m[8] * (m[1] * m[6] - m[2] * m[5])
}

// Reverse the index winding of every primitive (i1 <-> i2) so mirrored
// geometry stays front-facing. Primitives without indices get an explicit
// reversed index buffer; every vertex attribute is left untouched.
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

// Bounds centre of a mesh's POSITION accessors (union over primitives), in
// the mesh's own vertex space.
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

// True when a node's placement matrix is ALREADY baked into its vertices.
// The export does that for some entity/hammer_mesh chunks but still leaves the
// world matrix on the node; applying it again doubles the offset — de_mirage's
// Triple Box (unnamed_2_60417_2281.metalwall031a) sat at [-1592,-190,882]
// instead of [-796,-95,441], and plywood02/metalhull003a/woodfloor005a drifted
// across A-site and Ramp. Test: a mesh whose vertex-centre coincides with the
// node translation (and is far from the world origin) is already placed.
function alreadyWorldPositioned(center, m) {
  if (!center) return false
  const cl = Math.hypot(center[0], center[1], center[2])
  if (cl < 250) return false
  const d = Math.hypot(center[0] - m[12], center[1] - m[13], center[2] - m[14])
  return d < Math.max(64, cl * 0.02)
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
  // Per-PRIMITIVE nodraw removal first: an entity chunk can mix a real crate
  // with a materials/tools/blocklight volume (de_ancient's toolsblocklight),
  // so "every vmat is nodraw" on the whole mesh missed half of them.
  if (NODRAW_PRIMS.length) {
    const kill = new Set(NODRAW_PRIMS)
    for (const mesh of [...root.listMeshes()]) {
      for (const prim of [...mesh.listPrimitives()]) {
        if (!kill.has(prim)) continue
        mesh.removePrimitive(prim)
        prim.dispose()
      }
      if (!mesh.listPrimitives().length) mesh.dispose()
    }
    console.log(`[nodraw] ${map}: removed ${NODRAW_PRIMS.length} tools/blocklight primitives`)
    NODRAW_PRIMS.length = 0
  }
  for (const mesh of [...root.listMeshes()]) {
    const rawName = mesh.getName()
    const dmxName = rawName.includes('_meshset') ? rawName : rawName.replace(/\.?meshset/, '_meshset')
    // Entity hammer_mesh chunks are REAL prop geometry (crate stacks etc.)
    // world-positioned by the export — keep them; their materials come from
    // the per-entity decompile table in bakeMaterials. Only drop the chunk
    // when every vmat it uses is a nodraw-class material.
    // Retake-mode practice markers (retake_asite_*/retake_bsite_*) are proxied
    // with tools/wrongway_timer and never exist in a competitive replay.
    if (/(^|\.)retake_|_retake_/.test(rawName)) { mesh.dispose(); continue }
    const hammerMats = HAMMER_MATS[map]?.[rawName]
    if (hammerMats && hammerMats.every(isNodraw)) { mesh.dispose(); continue }
    const fsMats = FACESET_MATS?.[map]?.[dmxName]
    if (!fsMats) continue
    const uniq = []
    for (const m of fsMats) if (m && !uniq.includes(m)) uniq.push(m)
    if (!uniq.length || uniq.every(isNodraw)) mesh.dispose()
  }

  // Bake every node transform into the vertices (incl. normals), then place
  // the geometry in viewer space so the runtime needs no transform at all.
  await doc.transform(flatten())
  // flatten() composes parent transforms into each node's matrix but does NOT
  // bake them into vertex data (gltf-transform 4.x). The aggregated world
  // meshes ship pre-transformed with identity nodes, but entity/hammer_mesh
  // nodes carry a world placement matrix — transformMesh below only touches
  // vertices, so without this bake those prims render collapsed near the
  // viewer origin (join() then merges them under other meshes' identity
  // nodes). Bake any remaining node transform into the vertices first.
  const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const isIdentity = (m) => m.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-6)
  const baked = new Set()
  const doubleBaked = new Set()
  for (const node of root.listNodes()) {
    const mesh = node.getMesh()
    if (!mesh) continue
    const matrix = node.getMatrix()
    if (isIdentity(matrix)) continue
    if (baked.has(mesh)) {
      console.log(`[pack] WARNING: ${mesh.getName()} shared across transformed nodes; keeping first placement`)
      continue
    }
    baked.add(mesh)
    // Mirrored node placements (negative determinant — flipped prop copies,
    // mirrored hammer_mesh chunks) invert the triangle winding once baked
    // into the vertices, so the geometry renders inside-out under
    // THREE.FrontSide and props look see-through from outside but solid from
    // within. Reverse every triangle's index order BEFORE applying the
    // matrix; transformMesh's normal matrix already flips the normals.
    if (alreadyWorldPositioned(meshBoundsCenter(mesh), matrix)) {
      // vertices already in world space: drop the node matrix without baking
      // it again, or the chunk lands at 2x its placement
      doubleBaked.add(mesh.getName().split('.')[0])
      node.setMatrix(IDENTITY)
      continue
    }
    if (matrixDeterminant(matrix) < 0) flipWinding(doc, mesh)
    // clearNodeTransform() ALREADY bakes the node matrix into the mesh
    // (gltf-transform 4.x: "if (mesh && !eq(localMatrix, IDENTITY))
    // transformMesh(mesh, localMatrix)"). Calling transformMesh(mesh, matrix)
    // first therefore applied every entity placement TWICE — that is why
    // de_mirage's Triple Box (unnamed_2_60417_2281.metalwall031a) sat at
    // [-1592,-190,882] instead of [-796,-95,441], and why plywood02,
    // metalhull003a and woodfloor005a hovered over A-site and Ramp. One bake
    // only.
    clearNodeTransform(node)
  }
  if (doubleBaked.size) console.log(`[pack] ${map}: ${doubleBaked.size} node(s) already world-positioned (double-transform guard): ${[...doubleBaked].slice(0, 6).join(', ')}`)
  for (const mesh of root.listMeshes()) transformMesh(mesh, M)
  trimCanopyTriangles(doc, map)

  // Keep position + uv + normal + COLOR_0; drop everything else.
  // COLOR_0 is the export's per-vertex paint (dirt/tint darkening) and the
  // runtime bake multiplies it into the vertex light, so the game's painted
  // weathering survives. Source2's foliage/underbrush shaders, however, store
  // SHADER DATA in the same attribute — de_ancient's tree cards are (R, 0, R,
  // A=R): wind/alpha data with a ZERO green channel — and multiplying that
  // into albedo renders every card magenta/black.
  // The decision is therefore made PER PRIMITIVE. The previous whole-map
  // probe stripped COLOR_0 from every wall and floor as soon as it met one
  // foliage card, which is what left Ancient's walls flat pale and Inferno's
  // surfaces unweathered.
  {
    const buffer = root.listBuffers()[0] ?? doc.createBuffer()
    let kept = 0, stripped = 0, white = 0
    const el = new Float32Array(4)
    for (const mesh of root.listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        const pos = prim.getAttribute('POSITION')
        const n = pos ? pos.getCount() : 0
        const c = prim.getAttribute('COLOR_0')
        if (c && n) {
          // Sample up to 4096 spread-out vertices: real paint has non-zero,
          // correlated RGB with a live green channel; Source 2 shader data
          // (foliage/underbrush) is (R, 0, R, A=R) — a DEAD green channel.
          // A plain alpha<1 test alone must NOT strip: Source paint stores
          // unpainted vertices as (0,0,0,0) — inferno's gutters are ~8%
          // alpha=0 with rgb=0 — and stripping on alpha threw away their
          // real dirt darkening, leaving the kits sheet-white.
          const step = Math.max(1, Math.floor(n / 4096))
          let zeroGreen = 0, gMax = 0, rMax = 0, bMax = 0, count = 0
          for (let i = 0; i < n; i += step) {
            c.getElement(i, el)
            count++
            if (el[1] < 0.02) zeroGreen++
            if (el[1] > gMax) gMax = el[1]
            if (el[0] > rMax) rMax = el[0]
            if (el[2] > bMax) bMax = el[2]
          }
          const shaderData = count > 0 && zeroGreen / count > 0.5 && (rMax > 0.05 || bMax > 0.05)
          if (shaderData) {
            // cutout/decal shader data: drop it rather than tint the albedo
            prim.setAttribute('COLOR_0', null)
            stripped++
          } else {
            // getElement(i, target) decodes one element (normalized-u8 included)
            // into target — 0..1 sRGB floats either way; convert to linear.
            // Unpainted vertices (alpha=0, rgb=0) mean NO paint: write white,
            // never black (a zero vertex would multiply the albedo black).
            const arr = new Float32Array(n * 3)
            for (let i = 0; i < n; i++) {
              c.getElement(i, el)
              const unpainted = el[3] < 0.05 && (el[0] + el[1] + el[2]) < 0.05
              arr[i * 3] = unpainted ? 1 : srgbToLinear(Math.max(0, Math.min(255, Math.round(el[0] * 255))))
              arr[i * 3 + 1] = unpainted ? 1 : srgbToLinear(Math.max(0, Math.min(255, Math.round(el[1] * 255))))
              arr[i * 3 + 2] = unpainted ? 1 : srgbToLinear(Math.max(0, Math.min(255, Math.round(el[2] * 255))))
            }
            prim.setAttribute('COLOR_0', doc.createAccessor().setArray(arr).setType('VEC3').setBuffer(buffer))
            kept++
          }
        } else if (n) {
          // no vertex paint: white (a zero-filled attribute would multiply the
          // whole mesh black at runtime)
          prim.setAttribute('COLOR_0', doc.createAccessor().setArray(new Float32Array(n * 3).fill(1)).setType('VEC3').setBuffer(buffer))
          white++
        }
        for (const name of ['TEXCOORD_1', 'TEXCOORD_2', '_TEXCOORD_4', 'TANGENT', 'JOINTS_0', 'WEIGHTS_0']) {
          prim.setAttribute(name, null)
        }
      }
    }
    console.log(`[color0] ${map}: painted=${kept} shader-data-stripped=${stripped} white=${white}`)
  }

  doc.createExtension(EXTTextureWebP)

  const debugRoof = process.env.DEBUG_ROOF === '1'
  const roofAudit = (tag) => {
    if (!debugRoof) return
    const counts = {}
    for (const mesh of root.listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        const n = prim.getMaterial()?.getName() ?? '(none)'
        if (n.startsWith('roofkit01')) counts[n] = (counts[n] ?? 0) + 1
      }
    }
    console.log(`[roof-audit ${tag}]`, JSON.stringify(counts))
  }
  roofAudit('pre-meshopt')

  const blenderMode = process.env.BLENDER_CHECK === '1'
  await doc.transform(weld({ tolerance: 0.0001 }))
  roofAudit('post-weld')

  // Meshopt simplification of the dense decorative meshes. The VRF world
  // export ships every faceset as its own high-poly mesh (de_inferno 8.3M
  // tris, de_ancient 9.0M vs de_mirage 1.2M), which no GPU rasterises at
  // 60 fps with baked vertex light. Cut the large non-cutout meshes to ~1/3
  // of their triangles with a tight error bound so silhouettes and walkable
  // geometry survive; alpha-tested foliage cards and small props are left
  // untouched (they are cheap and simplification eats their leaf outlines).
  if (!blenderMode && !process.env.NO_SIMPLIFY) {
    await MeshoptSimplifier.ready
    let triBefore = 0, triAfter = 0, simplified = 0, tooWide = 0, decorPrims = 0, decorTriBefore = 0, decorTriAfter = 0
    for (const mesh of root.listMeshes()) {
      for (const prim of [...mesh.listPrimitives()]) {
        const idx = prim.getIndices()
        if (!idx) continue
        const tris = idx.getCount() / 3
        triBefore += tris
        const mname = prim.getMaterial()?.getName() ?? ''
        // Decorative clutter takes the loose budget; walls/floors/plaster keep
        // the absolute 2-inch ceiling (they are what tore holes last time).
        const decor = DECOR_RE.test(mname)
        // Absolute, world-space error budget: never more than
        // SIMPLIFY_ABS_ERROR inches of movement regardless of the mesh size,
        // and never more than SIMPLIFY_ERROR relatively. Structural meshes
        // (walls, floors, doorways) are therefore effectively lossless while
        // still dropping redundant coplanar triangles.
        const pos = prim.getAttribute('POSITION')
        let radius = Infinity
        if (pos) {
          const mn = pos.getMin([]), mx = pos.getMax([])
          radius = 0.5 * Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2])
        }
        if (tris < SIMPLIFY_MIN_TRIS || prim.getMaterial()?.getAlphaMode() === 'MASK') {
          triAfter += tris
          continue
        }
        let err, ratio
        if (decor) {
          err = Math.min(DECOR_ERROR, DECOR_ABS_ERROR / Math.max(1, radius))
          ratio = DECOR_RATIO
        } else {
          err = Math.min(SIMPLIFY_ERROR, SIMPLIFY_ABS_ERROR / Math.max(1, radius))
          ratio = SIMPLIFY_RATIO
        }
        if (err < 2e-5 || (!decor && err < 1e-4)) { if (!decor) tooWide++; triAfter += tris; continue }
        const before = tris
        simplifyPrimitive(prim, { simplifier: MeshoptSimplifier, ratio, error: err, lockBorder: true })
        const after = prim.getIndices()
        const afterTris = after ? after.getCount() / 3 : 0
        triAfter += afterTris
        simplified++
        if (decor) { decorPrims++; decorTriBefore += before; decorTriAfter += afterTris }
      }
    }
    console.log(`[simplify] ${map}: ${simplified} prims (${decorPrims} decorative, budget-exhausted: ${tooWide}), ${(triBefore / 1e6).toFixed(2)}M -> ${(triAfter / 1e6).toFixed(2)}M tris (decor ${(decorTriBefore / 1e6).toFixed(2)}M -> ${(decorTriAfter / 1e6).toFixed(2)}M)`)
  }
  await doc.transform(join({ keepNamed: false })) // prims sharing a material merge -> one draw call per material
  roofAudit('post-join')
  await doc.transform(
    dedup(),
    prune({ keepAttributes: false, keepLeaves: false }),
  )
  roofAudit('post-dedup-prune')

  // --- Collision proxy -----------------------------------------------------
  // The viewer builds ONE MeshBVH for audio / label / tracer occlusion from
  // the packed triangles. de_inferno's opaque set is 3.9M tris, which meant
  // ~200 MB of BVH allocated right after the viewmodel warmup — the app died
  // loading Inferno. Bake a decimated, world-space copy of the STRUCTURAL
  // geometry (walls, floors, buildings, crates, terrain; decorative clutter
  // excluded) with a 3-INCH absolute error budget, and the runtime BVH stays
  // at a few hundred thousand triangles without any visible gap in
  // occlusion. The app detaches this node and never renders it.
  let proxyLog = 'skipped'
  if (!process.env.NO_COLLISION_PROXY && !process.env.NO_SIMPLIFY) {
    await MeshoptSimplifier.ready
    // Decorative props and, above all, FINE OPAQUE CLUTTER: pipes, wires and
    // chain-link fences are thousands of disconnected thin cylinders whose
    // surface vertices touch no boundary, so no simplifier can collapse them
    // (nuke: metal_pipe_001 alone is 296k tris, wires 278k, chainlink 99k).
    // None of them is a surface the player walks or shoots on.
    const COLLISION_DENY = /(vespa|trike|bicycle|chair|table|lamp|gutter|cable|wire|curb|bollard|statue|planter|barrel|bag_|_bag|scaffold|door_detail|roofkit|parasol|basket|pot_|vase|cart_|wheel|lantern|awning|cloth|hanging|spindle|debris|bottle|paper|poster|sign_|_sign|leaf|_bush|fern|grass|flower|cress|ivy|vine|cypress|willow|foliage|tree|_trim|pipe|chainlink|chain_link|fence_|_fence|railing|banister|ladder|rung|fluorescent|light_color|strip_light|vent|grate|fan_|propeller|antenna|railing|beam_detail)/i
    const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    const parts = []
    let vTotal = 0, iTotal = 0
    for (const mesh of root.listMeshes()) {
      if (mesh.getName() === 'map-collision-proxy') continue
      const node = mesh.listParents().find(p => p.propertyType === 'Node')
      const world = node?.getWorldMatrix() ?? IDENT
      for (const prim of mesh.listPrimitives()) {
        const mat = prim.getMaterial()
        if (!mat || mat.getAlphaMode() !== 'OPAQUE' || COLLISION_DENY.test(mat.getName())) continue
        const p = prim.getAttribute('POSITION'), ind = prim.getIndices()
        if (!p || !ind) continue
        parts.push({ pos: p.getArray(), n: p.getCount(), idx: ind.getArray(), m: ind.getCount(), e: world })
        vTotal += p.getCount(); iTotal += ind.getCount()
      }
    }
    // Merge ONLY surfaces whose vertices coincide (same welded component):
    // two bricks that merely touch must stay separate geometry, or a weld
    // would fold the 3D brick fronts into one flat sheet. Component-local
    // merging also means every merged surface keeps its own boundary, which
    // is what makes the border semi-lock below meaningful.
    const MERGE_EPS = 0.01
    /** Connected components of a prim's index buffer, welded across
     *  components by exact position. Returns the welded arrays plus every
     *  component as a triangle run, so each glued brick can be simplified on
     *  its own: inside one component everything is a boundary vertex and no
     *  simplifier can collapse it (a 3D brick is a closed surface), so per
     *  prim 'LockBorder' gave back 95% of the input (ancient brick walls:
     *  3.35M -> 3.11M). */
    const weldPrim = ({ pos, n, idx, m, e }) => {
      const parent = new Int32Array(n)
      for (let i = 0; i < n; i++) parent[i] = i
      const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] } return x }
      for (let i = 0; i < m; i += 3) {
        const a = find(idx[i]), b = find(idx[i + 1]), c = find(idx[i + 2])
        if (b !== a) parent[b] = a
        const c2 = find(idx[i + 2])
        if (c2 !== a) parent[c2] = a
      }
      const out = new Float32Array(n * 3)
      for (let i = 0; i < n; i++) {
        const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
        out[i * 3] = x * e[0] + y * e[4] + z * e[8] + e[12]
        out[i * 3 + 1] = x * e[1] + y * e[5] + z * e[9] + e[13]
        out[i * 3 + 2] = x * e[2] + y * e[6] + z * e[10] + e[14]
      }
      // Bucket triangles by component root, keeping a component's triangles
      // contiguous so a slice is a valid (standalone) index buffer.
      const triCount = m / 3
      const count = new Map()
      for (let t = 0; t < triCount; t++) {
        const r = find(idx[t * 3])
        count.set(r, (count.get(r) ?? 0) + 1)
      }
      const start = new Map()
      let acc = 0
      for (const [r, c] of count) { start.set(r, acc); acc += c }
      const cursor = new Map(start)
      const sorted = new Uint32Array(m)
      for (let t = 0; t < triCount; t++) {
        const r = find(idx[t * 3])
        const at = (cursor.get(r) ?? 0) * 3
        sorted[at] = idx[t * 3]; sorted[at + 1] = idx[t * 3 + 1]; sorted[at + 2] = idx[t * 3 + 2]
        cursor.set(r, (cursor.get(r) ?? 0) + 1)
      }
      const runs = [...start.entries()].map(([r, s]) => ({ s: s * 3, e: (s + count.get(r)) * 3 }))
      return { pos: out, idx: sorted, n, runs }
    }
    const wparts = parts.map(weldPrim)
    let wv = 0, wi = 0
    for (const p of wparts) { wv += p.n; wi += p.idx.length }
    /** Simplify ONE glued component (brick, plank, window pane…) down to a
     *  handful of triangles: it is a closed opaque solid, so replacing it by
     *  its convex-ish hull cannot open a hole and cannot move a boundary the
     *  neighbouring bricks rely on. Small components are kept whole. */
    let compsDec = 0, compsKept = 0
    const simpPrim = ({ pos, idx, runs }) => {
      const out = []
      for (const { s, e } of runs) {
        const tris = (e - s) / 3
        if (tris > 24) {
          const o = MeshoptSimplifier.simplify(idx.subarray(s, e), pos, 3, Math.floor(tris * 0.02) * 3, 0.05, ['ErrorAbsolute', 'LockBorder'])[0]
          if (o.length >= 4 * 3) { out.push(o); compsDec++; continue }
        }
        out.push(idx.subarray(s, e)); compsKept++
      }
      const total = out.reduce((a, b) => a + b.length, 0)
      const merged = new Uint32Array(total)
      let at = 0
      for (const o of out) { merged.set(o, at); at += o.length }
      return { pos, idx: merged }
    }
    const sparts = wparts.map(simpPrim)
    if (wi >= 3000) {
      const positions = new Float32Array(wv * 3)
      const indices = new Uint32Array(wi)
      let vo = 0, io = 0
      for (const { pos, idx } of sparts) {
        positions.set(pos, vo * 3)
        for (let i = 0; i < idx.length; i++) indices[io + i] = idx[i] + vo
        vo += pos.length / 3; io += idx.length
      }
      // Border-surface pass: everything is already welded by component, so
      // 'LockBorder' keeps each wall cell's shared edges intact and the
      // absolute budget bounds the flat surfaces.
      const targetIdx = Math.min(io, 1_398_000) // 466k tris (multiple of 3)
      // 'Prune': 'LockBorder' cannot collapse anything at all here (every
      // welded surface edge is a border edge), so the collapsed components
      // have to be dropped explicitly.
      const [simIdx, simErr] = MeshoptSimplifier.simplify(indices, positions, 3, targetIdx, 1.0, ['ErrorAbsolute', 'Prune'])
      const remap = new Int32Array(wv).fill(-1)
      let newV = 0
      for (let i = 0; i < simIdx.length; i++) if (remap[simIdx[i]] < 0) remap[simIdx[i]] = newV++
      const compact = new Float32Array(newV * 3)
      for (let i = 0; i < wv; i++) {
        const j = remap[i]
        if (j < 0) continue
        compact[j * 3] = positions[i * 3]
        compact[j * 3 + 1] = positions[i * 3 + 1]
        compact[j * 3 + 2] = positions[i * 3 + 2]
      }
      const outIdx = new Uint32Array(simIdx.length)
      for (let i = 0; i < simIdx.length; i++) outIdx[i] = remap[simIdx[i]]
      // GLB allows exactly one buffer: append to the document's own.
      const buf = root.listBuffers()[0] ?? doc.createBuffer()
      const posAcc = doc.createAccessor('collision-pos').setType('VEC3').setArray(compact).setBuffer(buf)
      const idxAcc = doc.createAccessor('collision-idx').setType('SCALAR').setArray(outIdx).setBuffer(buf)
      const pmat = doc.createMaterial('collision-proxy').setBaseColorFactor([0.5, 0.5, 0.5, 1]).setDoubleSided(true)
      const pprim = doc.createPrimitive().setAttribute('POSITION', posAcc).setIndices(idxAcc).setMaterial(pmat)
      const pmesh = doc.createMesh('map-collision-proxy').addPrimitive(pprim)
      const pnode = doc.createNode('map-collision-proxy').setMesh(pmesh)
      const scene = root.listScenes()[0]
      if (scene) scene.addChild(pnode)
      proxyLog = `${(iTotal / 3 / 1e6).toFixed(2)}M -> ${(simIdx.length / 3 / 1e6).toFixed(2)}M tris (${compsDec} glued solids decimated, ${compsKept} kept whole, err ${(simErr * 100).toFixed(2)})`
    }
  }
  console.log(`[collision] ${map}: ${proxyLog}`)
  await doc.transform(
    // BLENDER_CHECK=1: skip meshopt so Blender's glTF importer (which cannot
    // decode EXT_meshopt_compression) can open the file. Same geometry,
    // textures and baked coordinates as the shipped GLB, just bigger.
    ...(blenderMode ? [] : [meshopt({ encoder: MeshoptEncoder, level: 'medium' })]),
  )

  const outPath = blenderMode ? process.env.BLENDER_CHECK_OUT || out : out
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  await io.write(outPath, doc)
  if (blenderMode) console.log(`[pack] wrote Blender-friendly copy to ${outPath}`)

  const texCount = root.listTextures().length
  const matCount = root.listMaterials().length
  if (FACESET_MATS) console.log(`[bake] ${map}: solid=${bakeStats.solid} textured=${bakeStats.textured} missing=${bakeStats.missing} no-vmat-prims=${bakeStats.novmats} textures=${texCount} materials=${matCount} blend-two-layer=${bakeStats.blend}`)
  if (bakeStats.missingList?.length) console.log('[bake-missing]', [...new Set(bakeStats.missingList)].length, 'unique;', bakeStats.missingList.slice(0, 8))
  bakeStats = { solid: 0, textured: 0, missing: 0, novmats: 0, blend: 0 }

  // Report the packed bounds in viewer space for the scale-check log.
  const scene = root.listScenes()[0]
  const bbox = getBounds(scene)
  console.log(`[pack] ${map} -> ${(fs.statSync(out).size / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
  console.log(`[pack]   viewer-space bounds min [${bbox.min.map(v => v.toFixed(0)).join(',')}] max [${bbox.max.map(v => v.toFixed(0)).join(',')}]`)
}
console.log('[pack] done')
