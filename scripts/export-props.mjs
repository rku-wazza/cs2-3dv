// Build VRF export filter lists for the prop plan produced by
// scripts/extract-props.mjs: unique pak01 model paths per map + dam twins
// for breakables. Prints the -f argument value for Source2Viewer-CLI.
import fs from 'node:fs'
const planDir = process.argv[2] || '/tmp/prop-plan'
const map = process.argv[3]
const plan = JSON.parse(fs.readFileSync(`${planDir}/${map}.json`, 'utf8'))
const models = [...new Set(plan.ents.map(e => e.model))]
const pak01 = models.filter(m => m.startsWith('models/'))
// find the pak01 stems to append dam twins for: strip .vmdl
const stems = pak01.map(m => m.replace(/\.vmdl$/, ''))
const out = [...pak01]
for (const s of stems) out.push(`${s}*.vmdl`)
console.log([...new Set(out)].join(','))
