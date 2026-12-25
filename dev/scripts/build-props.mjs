// Full prop pipeline: for every supported map, export the missing entity
// prop models (prop_dynamic*/prop_physics*/prop_door_rotating/func_breakable
// — anything not baked into VRF's world GLB) from the map VPK and pak01,
// copy them into assets/maps/props/<map>/ (structure preserved, GLB
// references are relative), and generate modules/app/scene/mapPropsData.ts
// with per-entity placements from the decompiled entity dumps.
//
// Prereqs: dev/scripts/extract-props.mjs has written /tmp/prop-plan/<map>.json
// and the per-map decompiles live in /tmp/hammer-entities/maps/<map>.
//
// Usage: node dev/scripts/build-props.mjs [map ...]
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const CLI = '/home/r3try/source2viewer-cli/Source2Viewer-CLI'
const VPK_DIR = '/home/r3try/Data/BACKUP/cs2_files'
const PLAN_DIR = '/tmp/prop-plan'
const EXP_DIR = '/tmp/prop-export'
const ASSETS = path.resolve('assets/maps/props')
const ALL_MAPS = ['de_ancient', 'de_anubis', 'de_cache', 'de_dust2', 'de_inferno', 'de_mirage', 'de_nuke']

// No per-model yaw corrections: the GLB export's fixed axis basis
// (glb = (src_y, src_z, src_x), see mapProps.ts GLB_TO_VIEWER_BASIS) is
// universal across Source2Viewer-CLI exports and is applied exactly once
// in mapProps.ts, so the entity QAngle applies game-true with no tuning.

// --table-only: skip the VPK re-export/asset copy and just regenerate the
// placements table from the plans (existing assets are reused as-is).
const tableOnly = process.argv.includes('--table-only')
const maps = process.argv.slice(2).filter(a => !a.startsWith('--')).length
  ? process.argv.slice(2).filter(a => !a.startsWith('--'))
  : ALL_MAPS

// Per-map merge: read the GENERATED table file and keep every map key this
// run does not touch. Without this, running the script for one map (e.g.
// `node build-props.mjs de_inferno`) wiped the other six maps' entries —
// the table only ever carried the CLI subset (three whole prop kits lost).
const DATA_PATH = 'modules/app/scene/mapPropsData.ts'
function readExistingTable() {
  try {
    const text = fs.readFileSync(DATA_PATH, 'utf8')
    const at = text.indexOf('= ', text.indexOf('MAP_PROP_TABLE'))
    const json = text.slice(at + 2).trim().replace(/;?\s*$/, '')
    return JSON.parse(json)
  } catch (e) {
    console.log('[table] no existing MAP_PROP_TABLE readable — starting empty (' + e.message + ')')
    return {}
  }
}
const existing = readExistingTable()
const table = {}
// any map this run does not regenerate keeps its previous placements
for (const k of Object.keys(existing)) {
  if (!maps.includes(k)) table[k] = existing[k]
}

// Entities that exist in the hammer file but are NOT placed in competitive
// mode — the decompile can't tell game modes apart, so these retake-mode
// clutter props (construction fences, traffic cones, wheelbarrow, pallet,
// concrete-bag piles) would render in every match. Doors that competitive
// keeps OPEN are removed too (the map GLB already ships the empty doorway).
// Kept as a model-path denylist applied to every map: identical kits repeat
// across maps and the rule generalizes.
const RETAKE_ONLY_MODELS = [
  'de_overpass/construction/traffic_cone_1',
  // dir/file pairs: the vmdl lives in a folder of the same name, so the
  // suffix must include the final filename (endsWith on the bare folder
  // path never matches 'folder/folder.vmdl')
  'cs_italy/italy_barricade/italy_barricade',
  'de_overpass/junk/wheelbarrow01a/wheelbarrow01a',
  'de_inferno/wood_pallet_01/inferno_pallet_wood_01',
  'generic/concrete_bag_kit_01/concrete_bag_01_a',
  'generic/concrete_bag_kit_01/concrete_bag_01_b',
  'generic/concrete_bag_kit_01/concrete_bag_01_stack_a',
]
// Competitive keeps these doorways open; the closed leaf is retake-only.
const OPEN_DOOR_MODELS = [
  'generic/doors/door_kit_01/door_simple_56_112_01',
]
const isRemovedModel = (model) => {
  const base = model.replace(/\.glb$/, '').replace(/\.vmdl$/, '')
  if (RETAKE_ONLY_MODELS.some(p => base.endsWith(p))) return 'retake-only'
  if (OPEN_DOOR_MODELS.some(p => base.endsWith(p))) return 'open-in-competitive'
  return null
}

for (const map of maps) {
  const plan = JSON.parse(fs.readFileSync(path.join(PLAN_DIR, `${map}.json`), 'utf8'))
  const pak01 = [...new Set(plan.ents.map(e => e.model).filter(m => m.startsWith('models/')))]
  const embedded = [...new Set(plan.ents.map(e => e.model).filter(m => !m.startsWith('models/')))]
  const outDir = path.join(EXP_DIR, map)
  if (!tableOnly) {
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const exportBatch = (vpk, models) => {
    if (!models.length) return
    execFileSync(CLI, ['-i', vpk, '-f', models.join(','), '--gltf_export_format', 'glb',
      '--gltf_export_materials', '-o', outDir], { stdio: ['ignore', 'pipe', 'pipe'] })
  }
  exportBatch(path.join(VPK_DIR, 'pak01_dir.vpk'), pak01)
  exportBatch(path.join(VPK_DIR, `${map}.vpk`), embedded)

  // copy into assets, skipping *_physics.glb (collision hulls)
  const assetDir = path.join(ASSETS, map)
  fs.mkdirSync(assetDir, { recursive: true })
  let copied = 0
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const src = path.join(dir, f.name)
      if (f.isDirectory()) { walk(src); continue }
      if (f.name.endsWith('_physics.glb')) continue
      if (!/\.(glb|png|ktx2)$/.test(f.name)) continue
      const rel = path.relative(outDir, src)
      const dst = path.join(assetDir, rel)
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
      copied++
    }
  }
  walk(outDir)
  }

  // glb url for a resource_name: the copied relative path, minus the
  // leading "models/" segment; map-embedded keep maps/<map>/entities/...
  const urlFor = (model) => {
    const rel = model.replace(/\.vmdl$/, '.glb')
    return rel
  }
  let removed = 0
  table[map] = plan.ents.filter(e => {
    const why = isRemovedModel(e.model)
    if (why) { removed++; return false }
    return true
  }).map(e => {
    const out = {
      model: urlFor(e.model),
      game: e.origin,
      angles: e.angles,
      classname: e.classname,
    }
    if (e.scale) out.scale = e.scale
    return out
  })
  console.log(map, `${plan.ents.length} ents → ${table[map].length} placed (${removed} retake-only/open-door removed)`, tableOnly ? 'table only' : `${copied} files copied`)
}

// generate the TS table
const ts = `// GENERATED by dev/scripts/build-props.mjs — do not edit by hand.
// Entity prop placements (prop_dynamic*/prop_physics*/prop_door_rotating/
// func_breakable) missing from the packed world GLBs, extracted from the
// map VPKs' decompiled entity dumps. Placements are in game units; angles
// are Source QAngle (pitch, yaw, roll) in degrees; scale (when present,
// omitted when [1,1,1]) is the entity's scales field.
//
// model paths are relative to /maps/props/<map>/ at runtime.
export const MAP_PROP_TABLE: Record<string, {
  model: string
  game: [number, number, number]
  angles: [number, number, number]
  scale?: [number, number, number]
  classname: string
}[]> = ${JSON.stringify(table, null, 1)}
`
fs.mkdirSync('modules/app/scene', { recursive: true })
fs.writeFileSync('modules/app/scene/mapPropsData.ts', ts)
console.log('wrote modules/app/scene/mapPropsData.ts')
