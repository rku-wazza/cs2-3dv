// Extract all model-bearing non-static prop entities from the decompiled
// map entity dumps (/tmp/hammer-entities/maps/<map>/entities/*) and plan
// the VRF model exports.
//
// VRF's world GLB export bakes brush geometry + static props, but entity
// props (prop_dynamic*, prop_physics*, prop_door_rotating, func_breakable)
// are not part of the map file's static prop lump — they are missing from
// every packed map GLB. This script lists them so they can be exported
// from the VPKs and placed by modules/app/scene/mapProps.ts.
//
// Usage: node dev/scripts/extract-props.mjs [outDir]
// Writes <outDir>/<map>.json and prints a summary.
import fs from 'node:fs'
import path from 'node:path'

const HAMMER_ROOT = '/tmp/hammer-entities/maps'
const MAPS = ['de_ancient', 'de_anubis', 'de_cache', 'de_dust2', 'de_inferno', 'de_mirage', 'de_nuke']
const outDir = process.argv[2] || '/tmp/prop-plan'
fs.mkdirSync(outDir, { recursive: true })

// entity classes that carry a model and are NOT baked into the world GLB
const WANTED = new Set([
  'prop_dynamic', 'prop_dynamic_override', 'prop_physics', 'prop_physics_multiplayer',
  'prop_door_rotating', 'prop_breakable', 'func_breakable', 'prop_multiplayer_breakable',
])

const blocks = (txt) => txt.split('====')
const field = (block, name) => {
  // Whitespace-robust match so e.g. a lookup for 'angles' can't grab
  // 'anglesX'/'anglescale' and vice versa.
  const re = new RegExp('^' + name + '\\s')
  for (const line of block.split('\n')) {
    const t = line.trim()
    if (!re.test(t)) continue
    let v = t.slice(name.length).trim()
    if (v.startsWith('[')) { const end = v.indexOf(']'); if (end < 0) return null; v = v.slice(1, end) }
    else if (v.startsWith('"')) { const end = v.indexOf('"', 1); if (end < 0) return null; v = v.slice(1, end) }
    return v.trim() || null
  }
  return null
}
const vec3 = (block, name) => {
  const v = field(block, name)
  if (!v) return null
  const parts = v.split(/[\s,]+/).map(Number)
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return null
  return parts
}
const modelName = (block) => {
  const m = block.match(/(?:^|\n)\s*model\s+resource_name\s*:\s*"?([\w/.-]+)"?/)
  return m ? m[1] : null
}

const summary = {}
for (const map of MAPS) {
  const dir = path.join(HAMMER_ROOT, map, 'entities')
  if (!fs.existsSync(dir)) { summary[map] = 'MISSING ENTITIES'; continue }
  const seen = new Set()
  const ents = []
  const models = new Map() // resource_name -> { pak01: bool }
  for (const f of fs.readdirSync(dir)) {
    if (!/\.(vents|dmx|txt)$/.test(f)) continue
    const txt = fs.readFileSync(path.join(dir, f), 'utf8')
    for (const block of blocks(txt)) {
      const cn = field(block, 'classname')
      if (!cn || !WANTED.has(cn)) continue
      const model = modelName(block)
      if (!model) continue
      const origin = vec3(block, 'origin')
      const angles = vec3(block, 'angles') || [0, 0, 0]
      const scales = vec3(block, 'scales')
      // Entity scale; only carried when non-uniform or off 1 — it's 1 for
      // almost every placement, so the table stays lean.
      const unit = !scales || (scales[0] === 1 && scales[1] === 1 && scales[2] === 1)
      const key = `${model}|${origin}|${angles}|${unit ? '' : scales}`
      if (seen.has(key)) continue
      if (!origin) continue
      seen.add(key)
      const ent = { model, origin, angles, classname: cn }
      if (!unit) ent.scale = scales
      ents.push(ent)
      if (!models.has(model)) models.set(model, { pak01: model.startsWith('models/') })
    }
  }
  fs.writeFileSync(path.join(outDir, `${map}.json`), JSON.stringify({ map, ents }, null, 1))
  summary[map] = `${ents.length} ents, ${models.size} models (${[...models.values()].filter(v => v.pak01).length} pak01)`
}
for (const [k, v] of Object.entries(summary)) console.log(k, v)
