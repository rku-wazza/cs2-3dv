import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { MeshoptDecoder } from 'meshoptimizer'
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder })
await MeshoptDecoder.ready
const doc = await io.read(process.argv[2])
const S = 39.3701
const pats = process.argv.slice(3).map(p => new RegExp(p,'i'))
const root = doc.getRoot()
const nodes = root.listNodes()
for (const node of nodes) {
  const name = node.getName()
  if (!pats.some(p => p.test(name))) continue
  const mesh = node.getMesh()
  if (!mesh) continue
  node.getWorldMatrix()
  const t = node.getWorldTranslation()
  let min=[1e9,1e9,1e9], max=[-1e9,-1e9,-1e9]
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION'); if (!pos) continue
    for (let i=0;i<pos.getCount();i++){ const v=pos.getElement(i,[0,0,0]); for(let k=0;k<3;k++){ if(v[k]<min[k])min[k]=v[k]; if(v[k]>max[k])max[k]=v[k] } }
  }
  // apply world translation (scale ~1 for hammer chunks), then metres -> game
  const g0=[(min[2]+t[2])*S,(min[0]+t[0])*S,(min[1]+t[1])*S]
  const g1=[(max[2]+t[2])*S,(max[0]+t[0])*S,(max[1]+t[1])*S]
  console.log(name.slice(0,44), 'game x', g0[0].toFixed(0),'..',g1[0].toFixed(0), ' y', g0[1].toFixed(0),'..',g1[1].toFixed(0), ' z', g0[2].toFixed(0),'..',g1[2].toFixed(0))
}
