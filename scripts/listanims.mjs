import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
for (const f of process.argv.slice(2)) {
  const doc = await io.read(f)
  const anims = doc.getRoot().listAnimations().map(a => `${a.getName()}(${a.listChannels().length}ch)`)
  console.log(f.split('/').pop()+':', anims.join(', ') || '(none)')
}
