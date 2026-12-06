import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
const doc = await io.read(process.argv[2])
const S = 39.3701
// target regions in game units: [minX,maxX,minY,maxY]
const regions = [
  { name: 'VENT  (-1502,-1017)', x: [-1652,-1352], y: [-1167,-867] },
  { name: 'MARKET(-1866, -497)', x: [-2016,-1716], y: [-647, -347] },
]
const root = doc.getRoot()
for (const node of root.listNodes()) {
  const mesh = node.getMesh()
  if (!mesh) continue
  const t = node.getWorldTranslation()
  let min=[1e9,1e9,1e9], max=[-1e9,-1e9,-1e9]
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION'); if (!pos) continue
    for (let i=0;i<pos.getCount();i++){ const v=pos.getElement(i,[0,0,0]); for(let k=0;k<3;k++){ if(v[k]<min[k])min[k]=v[k]; if(v[k]>max[k])max[k]=v[k] } }
  }
  const g0=[(min[2]+t[2])*S,(min[0]+t[0])*S,(min[1]+t[1])*S]
  const g1=[(max[2]+t[2])*S,(max[0]+t[0])*S,(max[1]+t[1])*S]
  for (const r of regions) {
    if (g1[0]>=r.x[0] && g0[0]<=r.x[1] && g1[1]>=r.y[0] && g0[1]<=r.y[1]) {
      console.log(r.name, '|', node.getName(), '| x', g0[0].toFixed(0),'..',g1[0].toFixed(0), 'y', g0[1].toFixed(0),'..',g1[1].toFixed(0), 'z', g0[2].toFixed(0),'..',g1[2].toFixed(0))
    }
  }
}
