import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
for (const f of process.argv.slice(2)) {
  const doc = await io.read(f)
  for (const mesh of doc.getRoot().listMeshes()) {
    let min=[1e9,1e9,1e9], max=[-1e9,-1e9,-1e9]
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION'); if (!pos) continue
      for (let i=0;i<pos.getCount();i++){ const v=pos.getElement(i,[0,0,0]); for(let k=0;k<3;k++){ if(v[k]<min[k])min[k]=v[k]; if(v[k]>max[k])max[k]=v[k] } }
    }
    console.log(f.split('/').pop(), mesh.getName().slice(0,40), 'ext', min.map(v=>v.toFixed(2)), '->', max.map(v=>v.toFixed(2)))
  }
}
