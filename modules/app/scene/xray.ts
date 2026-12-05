// X-ray silhouette pass: per-scene rig rendering player coverage into an
// offscreen target, then a dilated outline composite over the world pass.
import * as THREE from 'three'

const XRAY_CT_COLOR = '#5cb2ff'
const XRAY_T_COLOR = '#f5a638'
// Silhouette-pass shaders: the silhouette meshes render ONLY into the
// offscreen target (coverage + team tag in r); the composite paints the
// outline band over the world pass.
const silhouetteVert = `
  void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`
function makeXraySilhouetteMaterial(side: 'CT' | 'T') {
  return new THREE.ShaderMaterial({
    vertexShader: silhouetteVert,
    fragmentShader: `void main() { gl_FragColor = vec4(${side === 'T' ? '0.25' : '0.75'}, 0.0, 0.0, 1.0); }`,
    depthTest: true,
    depthWrite: true,
  })
}
// The whole silhouette rig is PER-SCENE (created in initScene, disposed on
// unmount): module-level GPU singletons break under React.StrictMode, whose
// double mount/dispose would leave the second scene rendering into a target
// whose GPU objects the first unmount already destroyed.
export type SilhouetteRig = {
  scene: THREE.Scene
  materials: Record<'CT' | 'T', THREE.ShaderMaterial>
  target: THREE.WebGLRenderTarget
  compositeMaterial: THREE.ShaderMaterial
  compositeScene: THREE.Scene
  meshes: Map<string, THREE.Group>
}
// Offscreen target the silhouette meshes render into; 1x1 until the first
// X-ray frame sizes it to the drawing buffer.
export function makeSilhouetteRig(): SilhouetteRig {
  const scene = new THREE.Scene()
  const materials: Record<'CT' | 'T', THREE.ShaderMaterial> = {
    CT: makeXraySilhouetteMaterial('CT'),
    T: makeXraySilhouetteMaterial('T'),
  }
  const target = new THREE.WebGLRenderTarget(1, 1, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: true,
  })
  // Composite: a pixel paints the outline iff it is OUTSIDE every silhouette
  // but sits within the dilate radius of one — a clean ~4 texel band hugging
  // the silhouette; interiors stay 100% untouched (zero Z-fighting, no fill).
  const compositeMaterial = new THREE.ShaderMaterial({
    uniforms: {
      tSilhouette: { value: target.texture },
      uTexel: { value: new THREE.Vector2(1, 1) },
      uColorCT: { value: new THREE.Color(XRAY_CT_COLOR) },
      uColorT: { value: new THREE.Color(XRAY_T_COLOR) },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tSilhouette;
      uniform vec2 uTexel;
      uniform vec3 uColorCT;
      uniform vec3 uColorT;
      varying vec2 vUv;
      void main() {
        vec4 c = texture2D(tSilhouette, vUv);
        if (c.a >= 0.5) discard; // interior: the player mesh itself draws there
        bool inner = false, outer = false;
        float tag = 0.0;
        for (int i = 0; i < 12; i++) {
          float ang = float(i) * 0.5235988; // 2pi/12
          vec2 dir = vec2(cos(ang), sin(ang));
          vec4 s1 = texture2D(tSilhouette, vUv + dir * 2.0 * uTexel);
          vec4 s2 = texture2D(tSilhouette, vUv + dir * 4.5 * uTexel);
          if (s1.a >= 0.5) { inner = true; tag = max(tag, s1.r); }
          if (s2.a >= 0.5) { outer = true; tag = max(tag, s2.r); }
        }
        if (!inner && !outer) discard;
        vec3 col = tag >= 0.5 ? uColorCT : uColorT;
        float glow = inner ? 1.0 : 0.45; // soft 2-ring falloff
        gl_FragColor = vec4(col, 0.85 * glow);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  })
  const compositeScene = new THREE.Scene()
  // frustumCulled=false: the quad is positioned at the world origin and its
  // vertex shader ignores the camera anyway — with culling on, the outline
  // vanished whenever the camera didn't look toward the origin.
  compositeScene.add(Object.assign(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), compositeMaterial), { frustumCulled: false }))
  // Per-player silhouette mirror: for each visible player mesh we keep clones
  // of its silhouette-covered meshes in the offscreen scene. Keyed by steamId.
  return { scene, materials, target, compositeMaterial, compositeScene, meshes: new Map() }
}
export function disposeSilhouetteRig(rig: SilhouetteRig) {
  for (const group of rig.meshes.values()) rig.scene.remove(group)
  rig.meshes.clear()
  rig.target.dispose()
  rig.compositeMaterial.dispose()
  rig.materials.CT.dispose()
  rig.materials.T.dispose()
}
export function createSilhouetteMeshes(id: string, side: 'CT' | 'T', mesh: THREE.Mesh, rig: SilhouetteRig) {
  removeSilhouetteMeshes(id, rig)
  const group = new THREE.Group()
  const mat = rig.materials[side]
  const body = new THREE.Mesh(mesh.geometry, mat); group.add(body)
  for (const child of mesh.children) {
    if (!(child instanceof THREE.Mesh)) continue
    const m = new THREE.Mesh(child.geometry, mat)
    m.position.copy(child.position); m.quaternion.copy(child.quaternion); m.scale.copy(child.scale)
    group.add(m)
  }
  rig.scene.add(group)
  rig.meshes.set(id, group)
}
export function removeSilhouetteMeshes(id: string, rig: SilhouetteRig) {
  const sil = rig.meshes.get(id)
  if (!sil) return
  rig.scene.remove(sil)
  rig.meshes.delete(id)
}
