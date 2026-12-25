// Extract the REAL CS2 FX assets from pak01_dir.vpk via Source2Viewer-CLI:
//   - muzzle flash sprites (materials/effects/muzzleflash1-4, combinemuzzle1-2)
//   - bullet tracer streaks (materials/particle/effects/bullet_tracer_*)
//   - surface-matched bullet-hole decals (materials/decals/<surface>/bullethole_*)
//   - scripts/weapons.vdata (m_nTracerFrequency per weapon)
// Nothing here is procedurally drawn — every texture is the game's own.
//
// Usage: node dev/scripts/extract-fx.mjs   → assets/fx/{muzzle,tracer,bulletholes}/
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import sharp from 'sharp'

const CLI = '/home/r3try/source2viewer-cli/Source2Viewer-CLI'
const VPK = '/home/r3try/Data/BACKUP/cs2_files/pak01_dir.vpk'
const OUT = path.resolve('assets/fx')
const TMP = '/tmp/fx-extract'

// CS2's bullet-hole decal kits, per materials/decals/<surface>/ family.
// Naming differs per family (bullethole_* on concrete/metal, shot* on
// wood/glass, <name>_bullet* on brick/plaster/cardboard, plain names on
// dirt/asphalt) — one regex per family, all real game assets.
const DECAL_FAMILIES = [
  { surf: 'concrete', re: /^bullethole_.*_color_/i },
  { surf: 'metal', re: /^bullethole_.*_color_/i },
  { surf: 'glass', re: /^shot\d+_color_/i },
  { surf: 'wood', re: /^(shot\d+|wood_\d+_decal)_color_/i },
  { surf: 'brick', re: /^brick\d+(_red)?_bullet_color_/i },
  { surf: 'plaster', re: /^plaster\d+_bullet_color_/i },
  { surf: 'cardboard', re: /^cardboard_\d+_bullet_color_/i },
  { surf: 'dirt', re: /^dirt(_dark)?\d*_color_/i },
  { surf: 'asphalt', re: /^asphalt\d_color_/i },
  { surf: 'snow', re: /^snow\d*_color_/i },
]

const MUZZLE_VMATS = [
  'materials/effects/muzzleflash1.vmat_c',
  'materials/effects/muzzleflash2.vmat_c',
  'materials/effects/muzzleflash3.vmat_c',
  'materials/effects/muzzleflash4.vmat_c',
  'materials/effects/combinemuzzle1.vmat_c',
  'materials/effects/combinemuzzle2.vmat_c',
]
const TRACERS = [
  'materials/particle/effects/bullet_tracer_seq.vtex_c',
  'materials/particle/effects/bullet_tracer_tintable.vtex_c',
]

const listPak = () => execFileSync(CLI, ['-i', VPK, '--vpk_list'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\n').map(l => l.replace(/ CRC:.*$/, '').trim()).filter(Boolean)

const filesIn = (dir, test) => {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).map(f => path.join(dir, f))
    .filter(f => fs.statSync(f).isFile() && test(path.basename(f)))
}

async function main() {
  const files = listPak()
  const want = [...MUZZLE_VMATS, ...TRACERS, 'scripts/weapons.vdata_c']
  // muzzle flash sprite textures referenced by the vmats (Color slots)
  for (const f of files) {
    if (/^materials\/effects\/(muzzleflash\d|combinemuzzle\d)[a-z]*_color_tga_[0-9a-f]+\.vtex_c$/.test(f)) want.push(f)
  }
  // every bullet-hole color texture + vmat per decal family
  for (const f of files) {
    if (!/^materials\/decals\/([^/]+)\//.test(f)) continue
    const surf = f.match(/^materials\/decals\/([^/]+)\//)[1]
    const fam = DECAL_FAMILIES.find(d => d.surf === surf)
    if (!fam) continue
    const base = f.replace(/^materials\/decals\/[\w]+\//, '')
    if (fam.re.test(base) && /\.vtex_c$/.test(f)) want.push(f)
    if (/^materials\/decals\/[^/]+\/[\w]+\.vmat_c$/.test(f) && !/_overlay/.test(f)) want.push(f)
  }

  fs.rmSync(TMP, { recursive: true, force: true })
  fs.mkdirSync(TMP, { recursive: true })
  console.log(`[fx] extracting ${want.length} files from pak01...`)
  const BATCH = 40
  for (let i = 0; i < want.length; i += BATCH) {
    execFileSync(CLI, ['-i', VPK, '-f', want.slice(i, i + BATCH).join(','), '-d', '-o', TMP,
      '--texture_decode_flags', 'auto'], { stdio: ['ignore', 'pipe', 'pipe'] })
  }

  // ---- assemble assets/fx ------------------------------------------------
  fs.rmSync(OUT, { recursive: true, force: true })
  const put = (rel, buf) => {
    const dst = path.join(OUT, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.writeFileSync(dst, buf)
    return rel
  }

  // muzzle flashes: resize to <=256, keep straight alpha (PNG)
  const muzzle = []
  for (const p of filesIn(path.join(TMP, 'materials/effects'), f => /_color_tga_[0-9a-f]+\.png$/i.test(f))) {
    const name = path.basename(p).replace(/_color_tga_[0-9a-f]+\.png$/i, '')
    const buf = await sharp(p).resize(256, 256, { fit: 'inside' }).png().toBuffer()
    muzzle.push(put(`muzzle/${name}.png`, buf))
  }

  // tracers: keep as-is (thin alpha streak)
  const tracerOut = []
  for (const p of filesIn(path.join(TMP, 'materials/particle/effects'), f => /^bullet_tracer_/i.test(f) && f.toLowerCase().endsWith('.png'))) {
    tracerOut.push(put(`tracer/${path.basename(p)}`, fs.readFileSync(p)))
  }

  // bullet holes per surface family: color albedo <=256px PNG. Decompile
  // names end `..._<slot>_<psd|tga|tif>_<hash>.png` — strip the slot+hash.
  const holes = {}
  for (const fam of DECAL_FAMILIES) {
    const dir = path.join(TMP, 'materials/decals', fam.surf)
    if (!fs.existsSync(dir)) continue
    holes[fam.surf] = []
    for (const p of filesIn(dir, f => fam.re.test(f) && f.toLowerCase().endsWith('.png'))) {
      const buf = await sharp(p).resize(256, 256, { fit: 'inside' }).png().toBuffer()
      const name = path.basename(p).replace(/_(?:psd|tga|tif)_[0-9a-f]+\.png$/i, '')
      holes[fam.surf].push(`bulletholes/${fam.surf}/${name}.png`)
      put(`bulletholes/${fam.surf}/${name}.png`, buf)
    }
  }

  // weapons.vdata → TracerFrequency per weapon
  let freq = {}
  const vd = path.join(TMP, 'scripts/weapons.vdata')
  if (fs.existsSync(vd)) {
    freq = parseTracerFreq(fs.readFileSync(vd, 'utf8'))
    put('tracerFrequency.json', JSON.stringify(freq, null, 1) + '\n')
  }

  // manifest: which bullet-hole textures exist per surface family
  put('bulletholes/index.json', JSON.stringify(holes, null, 1) + '\n')

  const total = [...muzzle, ...tracerOut, ...Object.values(holes).flat()]
  console.log(`[fx] wrote ${total.length} textures to assets/fx`)
  console.log(`[fx] muzzle: ${muzzle.length}  tracer: ${tracerOut.length}  bulletholes: ${
    Object.entries(holes).map(([s, a]) => `${s}=${a.length}`).join(' ')}`)
  console.log(`[fx] tracerFrequency: ${Object.keys(freq).length} weapons`)
}

// weapons.vdata blocks are one-tab indented:
//   \tweapon_ak47 = \n\t{\n\t\t...m_nTracerFrequency = N...\n\t}
// Frequency semantics (Source items file): every Nth bullet renders a tracer
// (1 = every shot, 3 = every third); 0 = none for that weapon.
function parseTracerFreq(text) {
  const out = {}
  const lines = text.split('\n')
  let cur = null
  for (const line of lines) {
    const h = line.match(/^\tweapon_([\w]+) = *$/)
    if (h) { cur = h[1]; continue }
    if (cur) {
      // scalar `= 3` or per-render-path array `= [ 1, 1 ]` (same value both)
      const f = line.match(/^\t\tm_nTracerFrequency = \[?\s*(\d+)/)
      if (f) { out[cur] = +f[1]; cur = null }
    }
  }
  return out
}

main().catch(e => { console.error('[fx] failed:', e); process.exit(1) })
