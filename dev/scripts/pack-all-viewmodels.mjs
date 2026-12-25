/** Batch-pack first-person viewmodels for every weapon the app supports.
 *  Each output REPLACES the weapon-only GLB the app already references
 *  (same filename), so viewmodel.ts needs no file changes. */
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'

const ROOT = '/home/r3try/Data/BACKUP/cs2_files_export'
const MODELS = path.join(ROOT, 'weapons', 'models')
const ANIMS = path.join(ROOT, 'animation', 'anims', 'viewmodel')
const OUT = '/home/r3try/Data/BACKUP/cs2-dv/assets/models'
const TMP = '/tmp/vm-pack'

// weapon model dir -> FP clip dir (relative to ANIMS)
const CLIP_DIR = {
  ak47: 'rifle/rifle_ak',
  aug: 'rifle/rifle_aug',
  awp: 'rifle/rifle_awp',
  bizon: 'rifle/rifle_bizon',
  cz75a: 'pistol/pistol_cz75a',
  deagle: 'pistol/pistol_deagle',
  elite: 'pistol/pistol_elite',
  famas: 'rifle/rifle_famas',
  fiveseven: 'pistol/pistol_fiveseven',
  g3sg1: 'rifle/rifle_g3sg1',
  galilar: 'rifle/rifle_galilar',
  glock18: 'pistol/pistol_glock18',
  hkp2000: 'pistol/pistol_hkp2000',
  m249: 'rifle/rifle_m249',
  m4a1_silencer: 'rifle/_default_rifle',
  m4a4: 'rifle/rifle_m4a4',
  mac10: 'rifle/rifle_mac10',
  mag7: 'rifle/rifle_mag7',
  mp5sd: 'rifle/rifle_mp5sd',
  mp7: 'rifle/rifle_mp7',
  mp9: 'rifle/rifle_mp9',
  negev: 'rifle/rifle_negev',
  nova: 'rifle/rifle_nova',
  p250: 'pistol/pistol_p250',
  p90: 'rifle/rifle_p90',
  revolver: 'pistol/pistol_revolver',
  sawedoff: 'rifle/rifle_sawedoff',
  scar20: 'rifle/rifle_scar20',
  sg556: 'rifle/rifle_sg556',
  ssg08: 'rifle/rifle_ssg08',
  taser: 'pistol/pistol_taser',
  tec9: 'pistol/pistol_tec9',
  ump45: 'rifle/rifle_ump45',
  usp_silencer: 'pistol/_default_pistol',
  xm1014: 'rifle/rifle_xm1014',
}

// Knives: model dirs live one level deeper (weapons/models/knife/<knife>)
// and the FP clip dirs mirror them 1:1. Output names drop the knife/
// prefix, matching the runtime WEAPON_VIEWMODELS file names.
const KNIVES = [
  'knife_bayonet', 'knife_bowie', 'knife_butterfly', 'knife_canis', 'knife_cord',
  'knife_css', 'knife_default_ct', 'knife_default_t', 'knife_falchion', 'knife_flip',
  'knife_gut', 'knife_karambit', 'knife_kukri', 'knife_m9', 'knife_navaja',
  'knife_outdoor', 'knife_push', 'knife_skeleton', 'knife_stiletto', 'knife_tactical',
  'knife_talon', 'knife_ursus',
]

fs.mkdirSync(TMP, { recursive: true })
const only = process.argv[2] // optional single weapon to (re)pack

// Shared arms file (once): both arm sets + the full skeleton, no weapon,
// no clips. Every weapon GLB re-binds onto it at runtime — one copy of the
// ~65% duplicated arms data instead of 35.
{
  const raw = path.join(TMP, 'arms_raw.glb')
  const outGlb = path.join(OUT, 'arms.glb')
  const want = !only || only === '__arms'
  const fresh = !fs.existsSync(outGlb)
  if (want && (fresh || only === '__arms')) {
    const modelDir = path.join(MODELS, 'ak47') // skeleton template source; arms are weapon-independent
    const clipsDir = path.join(ANIMS, CLIP_DIR.ak47)
    try {
      execFileSync(process.execPath, ['--max-old-space-size=8192', 'dev/scripts/pack-viewmodel.mjs', modelDir, clipsDir, raw],
        { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, VM_PACK_MODE: 'arms' } })
      execFileSync(process.execPath, ['node_modules/.pnpm/@gltf-transform+cli@4.5.1_@types+node@26.6.6/node_modules/@gltf-transform/cli/bin/cli.js', 'webp', raw, outGlb], { stdio: ['ignore', 'pipe', 'inherit'] })
      fs.rmSync(raw, { force: true })
      console.log(`OK arms -> ${outGlb} (${(fs.statSync(outGlb).size / 1e6).toFixed(1)} MB)`)
    } catch (e) {
      console.log(`FAIL arms: ${e.message?.split('\n')[0]}`)
    }
  } else if (want) {
    console.log('arms.glb already packed (pass __arms to force)')
  }
}

for (const [weapon, clipDir] of Object.entries(CLIP_DIR)) {
  if (only === '__knives') break // knife-only pass: guns are already packed
  if (only && weapon !== only) continue
  const modelDir = path.join(MODELS, weapon)
  const clipsDir = path.join(ANIMS, clipDir)
  if (!fs.existsSync(modelDir) || !fs.existsSync(clipsDir)) {
    console.log(`SKIP ${weapon} (missing ${!fs.existsSync(modelDir) ? 'model' : 'clips'})`)
    continue
  }
  const raw = path.join(TMP, weapon + '_raw.glb')
  const outGlb = path.join(OUT, weapon + '.glb')
  try {
    execFileSync(process.execPath, ['--max-old-space-size=8192', 'dev/scripts/pack-viewmodel.mjs', modelDir, clipsDir, raw],
      { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, VM_PACK_MODE: 'weapon' } })
    execFileSync(process.execPath, ['node_modules/.pnpm/@gltf-transform+cli@4.5.1_@types+node@26.6.6/node_modules/@gltf-transform/cli/bin/cli.js', 'webp', raw, outGlb], { stdio: ['ignore', 'pipe', 'inherit'] })
    const mb = (fs.statSync(outGlb).size / 1e6).toFixed(1)
    fs.rmSync(raw, { force: true })
    console.log(`OK ${weapon} -> ${outGlb} (${mb} MB)`)
  } catch (e) {
    console.log(`FAIL ${weapon}: ${e.message?.split('\n')[0]}`)
  }
}

// Grenades/C4/Zeus: model dirs (MODELS-relative) -> FP clip dirs (ANIMS-relative).
// Labels: the parser maps these classes to 'HE'/'Smoke'/'Flash'/'Molotov'/
// 'Decoy'/'C4'/'Zeus x27'. The decoy has no own clip dir — the generic
// grenade graph covers it. Output names match the runtime config files.
const GRENADES = [
  ['grenade/hegrenade', 'grenade/grenade_hegrenade', 'hegrenade'],
  ['grenade/flashbang', 'grenade/grenade_flashbang', 'flashbang'],
  ['grenade/smokegrenade', 'grenade/grenade_smokegrenade', 'smokegrenade'],
  ['grenade/molotov', 'grenade/grenade_molotov', 'molotov'],
  ['grenade/incendiary', 'grenade/grenade_incendiary', 'incendiary'],
  ['grenade/decoy', 'grenade/_default_grenade', 'decoy'],
  ['c4', 'equipment/c4', 'c4'],
  ['taser', 'pistol/pistol_taser', 'taser'],
]

// FP clip dirs that do not mirror the model dir name.
const KNIFE_CLIP_OVERRIDE = { knife_default_ct: 'knife/_default_knife' }
// Grenade/equipment pass: same pipeline as guns (model + FP clips), but the
// model dir may be nested (grenade/<g>) and the output name is explicit.
for (const [modelRel, clipRel, outName] of GRENADES) {
  if (only && only !== '__grenades' && modelRel !== only && outName !== only) continue
  const modelDir = path.join(MODELS, modelRel)
  const clipsDir = path.join(ANIMS, clipRel)
  if (!fs.existsSync(modelDir) || !fs.existsSync(clipsDir)) {
    console.log(`SKIP ${outName} (missing ${!fs.existsSync(modelDir) ? 'model' : 'clips'})`)
    continue
  }
  const raw = path.join(TMP, outName + '_raw.glb')
  const outGlb = path.join(OUT, outName + '.glb')
  try {
    execFileSync(process.execPath, ['--max-old-space-size=8192', 'dev/scripts/pack-viewmodel.mjs', modelDir, clipsDir, raw],
      { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, VM_PACK_MODE: 'weapon' } })
    execFileSync(process.execPath, ['node_modules/.pnpm/@gltf-transform+cli@4.5.1_@types+node@26.6.6/node_modules/@gltf-transform/cli/bin/cli.js', 'webp', raw, outGlb], { stdio: ['ignore', 'pipe', 'inherit'] })
    const mb = (fs.statSync(outGlb).size / 1e6).toFixed(1)
    fs.rmSync(raw, { force: true })
    console.log(`OK ${outName} -> ${outGlb} (${mb} MB)`)
  } catch (e) {
    console.log(`FAIL ${outName}: ${e.message?.split('\n')[0]}`)
  }
}

for (const knife of KNIVES) {
  const weapon = 'knife/' + knife // model dir, one level deeper
  if (only && only !== '__knives' && weapon !== only && knife !== only) continue
  const modelDir = path.join(MODELS, weapon)
  const clipsDir = path.join(ANIMS, KNIFE_CLIP_OVERRIDE[knife] ?? weapon)
  if (!fs.existsSync(modelDir) || !fs.existsSync(clipsDir)) {
    console.log(`SKIP ${knife} (missing ${!fs.existsSync(modelDir) ? 'model' : 'clips'})`)
    continue
  }
  const raw = path.join(TMP, knife + '_raw.glb')
  const outGlb = path.join(OUT, knife + '.glb')
  try {
    execFileSync(process.execPath, ['--max-old-space-size=8192', 'dev/scripts/pack-viewmodel.mjs', modelDir, clipsDir, raw],
      { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, VM_PACK_MODE: 'weapon' } })
    execFileSync(process.execPath, ['node_modules/.pnpm/@gltf-transform+cli@4.5.1_@types+node@26.6.6/node_modules/@gltf-transform/cli/bin/cli.js', 'webp', raw, outGlb], { stdio: ['ignore', 'pipe', 'inherit'] })
    const mb = (fs.statSync(outGlb).size / 1e6).toFixed(1)
    fs.rmSync(raw, { force: true })
    console.log(`OK ${knife} -> ${outGlb} (${mb} MB)`)
  } catch (e) {
    console.log(`FAIL ${knife}: ${e.message?.split('\n')[0]}`)
  }
}
