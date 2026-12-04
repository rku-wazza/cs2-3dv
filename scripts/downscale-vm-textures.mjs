/**
 * Downscale oversized viewmodel GLB textures and GPU-compress them to KTX2
 * (ETC1S), matching arms.glb. The weapon GLBs shipped with 4096x4096
 * textures — 67 MB DECODED VRAM each (4096*4096*4), ~200-400 MB per gun —
 * for a viewmodel that fills at most a third of a 1366x768 screen.
 *
 *   node --max-old-space-size=4096 scripts/downscale-vm-textures.mjs [weapon ...]
 *
 * Targets: baseColor/emissive -> 1024, normal -> 1024, ORM/metallicRoughness
 * -> 512. Textures already at or under target are kept. Each GLB is rewritten
 * in place (assets/models/*.glb — regenerable from cs2_files_export via
 * pack-all-viewmodels.mjs, so no backup is kept).
 */
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import fs from 'fs'
import path from 'path'
import sharp from 'sharp'

// NOTE: ETC1S/KTX2 re-encode (matching arms.glb) needs the external `ktx`
// CLI (KTX-Software) which gltf-transform shells out to — not installed on
// this box. Until it is, textures are re-encoded as WebP (same decode path
// the runtime already uses): decoded VRAM is what matters and 1024/512
// hits the ~10 MB/gun target regardless of container.

const DIR = 'assets/models'
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)

// ---- basis transcoder: decode KTX2 -> RGBA (same wasm the runtime uses) ---
import { createRequire } from 'module'
const nodeRequire = createRequire(import.meta.url)
// The UMD bundle needs a CJS-like scope (it branch-checks module/exports).
const transcoderSrc = fs.readFileSync('assets/basis_transcoder.js', 'utf8')
const cjs = { exports: {} }
new Function('module', 'exports', 'require', '__dirname', '__filename', transcoderSrc)(cjs, cjs.exports, nodeRequire, 'assets', 'assets/basis_transcoder.js')
const BASIS = cjs.exports
const basisModule = { wasmBinary: fs.readFileSync('assets/basis_transcoder.wasm') }
BASIS(basisModule)
await new Promise(r => { basisModule.onRuntimeInitialized = r })
basisModule.initializeBasis()
const CTF_RGBA32 = 13 // TranscoderFormat.RGBA32

function ktx2ToSharp(data) {
  const file = new basisModule.KTX2File(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  if (!file.isValid()) { file.close(); throw new Error('invalid ktx2') }
  if (!file.startTranscoding()) { file.close(); throw new Error('startTranscoding failed') }
  const size = file.getImageTranscodedSizeInBytes(0, 0, 0, CTF_RGBA32)
  const dst = new Uint8Array(size)
  if (!file.transcodeImage(dst, 0, 0, 0, CTF_RGBA32, 0, -1, -1)) { file.close(); throw new Error('transcodeImage failed') }
  const w = file.getWidth(), h = file.getHeight()
  file.close()
  return sharp(dst, { raw: { width: w, height: h, channels: 4 } })
}

// ---- texture usage classification ----------------------------------------
function classifyTextures(doc) {
  const role = new Map() // texture -> set of roles
  const add = (tex, r) => { if (tex) { if (!role.has(tex)) role.set(tex, new Set()); role.get(tex).add(r) } }
  for (const mat of doc.getRoot().listMaterials()) {
    add(mat.getBaseColorTexture(), 'color')
    add(mat.getNormalTexture(), 'normal')
    add(mat.getMetallicRoughnessTexture(), 'orm')
    add(mat.getOcclusionTexture(), 'orm')
    add(mat.getEmissiveTexture(), 'color')
  }
  return role
}

const TARGET = { color: 1024, normal: 1024, orm: 512 }
const vram = (tex) => { const d = tex.getSize(); return d[0] * d[1] * 4 }

const files = process.argv.slice(2).length
  ? process.argv.slice(2).map(f => f.endsWith('.glb') ? f : f + '.glb')
  : fs.readdirSync(DIR).filter(f => f.endsWith('.glb'))

let totalBefore = 0, totalAfter = 0
for (const f of files) {
  if (f === 'arms.glb') { console.log('SKIP arms.glb (kept as-is, max 2048)'); continue }
  const p = path.join(DIR, f)
  let doc
  try { doc = await io.read(p) } catch (e) { console.log(`FAIL ${f}: ${e.message.slice(0, 80)}`); continue }

  const role = classifyTextures(doc)
  const before = doc.getRoot().listTextures()
  const vramBefore = before.reduce((s, t) => s + vram(t), 0)

  let changed = 0
  for (const tex of doc.getRoot().listTextures()) {
    const roles = [...(role.get(tex) || ['color'])]
    const target = Math.max(...roles.map(r => TARGET[r] ?? 1024))
    const [w, h] = tex.getSize()
    if (w <= target && h <= target) continue
    try {
      const mime = tex.getMimeType()
      let img
      if (mime === 'image/ktx2') img = ktx2ToSharp(tex.getImage())
      else if (mime === 'image/webp' || mime === 'image/png' || mime === 'image/jpeg') img = sharp(tex.getImage())
      else { console.log(`  ${f}: unknown mime ${mime}, skipped`); continue }
      const out = await img.resize(target, target, { fit: 'inside', kernel: 'lanczos3' }).webp({ quality: 90 }).toBuffer()
      tex.setImage(out).setMimeType('image/webp')
      changed++
    } catch (e) {
      console.log(`  ${f}: texture ${w}x${h} [${roles}] FAILED: ${e.message.slice(0, 70)}`)
    }
  }
  if (!changed) { console.log(`KEEP ${f} (nothing over target)`); continue }

  await io.write(p, doc)

  const after = (await io.read(p)).getRoot().listTextures()
  const vramAfter = after.reduce((s, t) => s + vram(t), 0)
  totalBefore += vramBefore; totalAfter += vramAfter
  console.log(`OK ${f}: decoded VRAM ${(vramBefore / 1e6).toFixed(0)}MB -> ${(vramAfter / 1e6).toFixed(1)}MB (${changed} textures), file ${(fs.statSync(p).size / 1e6).toFixed(1)}MB`)
}
console.log(`TOTAL decoded VRAM: ${(totalBefore / 1e6).toFixed(0)}MB -> ${(totalAfter / 1e6).toFixed(1)}MB`)
