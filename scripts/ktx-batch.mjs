import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import sharp from 'sharp'
import { execSync } from 'child_process'
import fs from 'fs'
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
const files = fs.readdirSync('assets/models').filter(f=>f.endsWith('.glb'))
for (const f of files) {
  const p = 'assets/models/'+f
  let doc
  try { doc = await io.read(p) } catch (e) { console.log('READFAIL', f, e.message.slice(0,80)); continue }
  let changed = false
  for (const t of doc.getRoot().listTextures()) {
    if (t.getMimeType() === 'image/webp') {
      const png = await sharp(t.getImage()).png().toBuffer()
      t.setImage(png).setMimeType('image/png'); changed = true
    }
  }
  const tmp = '/tmp/ktx_'+f
  if (changed) await io.write(tmp, doc); else fs.copyFileSync(p, tmp)
  execSync(`npx --yes @gltf-transform/cli etc1s ${tmp} ${p} --quality 96`, {stdio:'pipe'})
  // verify structure
  const b = fs.readFileSync(p); const len = b.readUInt32LE(12)
  const j = JSON.parse(b.slice(20,20+len).toString())
  console.log(f, 'anims:'+(j.animations||[]).length, 'meshes:'+(j.meshes||[]).length, 'skins:'+(j.skins||[]).length, 'images:'+(j.images||[]).length, Math.round(b.length/1024)+'KB')
}
