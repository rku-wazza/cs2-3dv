// World object model loaders + player pose samplers.
import * as THREE from 'three'
import type { Round, PlayerState, PlayerMotion, MotionFrame } from '../schema'
import { initKTX2, makeGltfLoader } from '../viewmodelArms'
import { latestAtOrBefore } from './util'
import { shortestAngleDeg } from './camera'
import type { SceneApi } from './engine'

export function motionFrameAt(round: Round | undefined, t: number): MotionFrame | undefined {
  const frames=round?.motion??[];if(!frames.length)return undefined
  let lo=0,hi=frames.length;while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid].t<=t)lo=mid+1;else hi=mid}
  return frames[Math.max(0,lo-1)]
}

// Real grenade models for the flying projectile. Each throw kind swaps the
// old marker sphere for the actual weapon body extracted from the same GLB
// the first-person viewmodel uses (bind-pose geometry + texture). Loads are
// kicked off lazily by the frame loop (never awaited there); until a model
// is ready the colored sphere stays as the fallback marker.
const projectileModelFiles: Record<string,string> = { he:'hegrenade', smoke:'smokegrenade', flash:'flashbang', fire:'molotov', decoy:'decoy' }
export const projectileModelLoads = new Map<string, Promise<void>>()
// Loaded templates live at module scope; each ensure* call (the frame loop
// calls them every frame) attaches a cheap clone to the LIVE api. React
// StrictMode double-mounts the scene in dev — a load that wrote straight
// into a captured api left the second mount with fallback boxes forever.
const projectileTemplates = new Map<string, THREE.Mesh>()
let c4Template: THREE.Group | null = null
let c4GlowTemplate: THREE.Sprite | null = null
let c4ModelLoad: Promise<void> | null = null
let c4GlowLoad: Promise<void> | null = null
let defuserTemplate: THREE.Mesh | null = null
let defuserModelLoad: Promise<THREE.Mesh | null> | null = null
export function ensureProjectileModel(api: SceneApi, kind: string) {
  const ready = projectileTemplates.get(kind)
  if (ready && !api.projectileModels.has(kind)) {
    // Match the old marker ball's on-screen presence (bounding radius 6).
    const mesh = ready.clone()
    mesh.visible = false
    api.scene.add(mesh)
    api.projectileModels.set(kind, mesh)
    return
  }
  if (ready || projectileModelLoads.has(kind)) return
  const file = projectileModelFiles[kind]; if (!file) return
  const load = (async () => {
    try {
      const gltf = await makeGltfLoader().loadAsync(`/models/${file}.glb`)
      let body: THREE.Mesh | undefined
      gltf.scene.traverse(o => { if (!body && (o as THREE.Mesh).isMesh && /body/i.test(o.name) && !/arms|glove|sleeve/i.test(o.name)) body = o as THREE.Mesh })
      if (!body) return
      const geo = body.geometry
      if (!geo.boundingSphere) geo.computeBoundingSphere()
      const mesh = new THREE.Mesh(geo, body.material as THREE.Material)
      mesh.scale.setScalar(6 / (geo.boundingSphere?.radius || 1))
      mesh.frustumCulled = false
      mesh.visible = false
      projectileTemplates.set(kind, mesh)
    } catch { /* keep the sphere marker for this kind */ }
  })()
  projectileModelLoads.set(kind, load)
}

export function ensureBombModel(api: SceneApi) {
  if (c4Template && !api.bombMesh.userData.model) {
    const group = c4Template.clone()
    api.bombMesh.add(group)
    api.bombMesh.userData.model = group
  }
  if (c4GlowTemplate && !api.bombGlow) {
    api.bombGlow = c4GlowTemplate.clone()
    api.bombMesh.add(api.bombGlow)
  }
  if (c4Template && api.bombGlow) return
  if (!c4ModelLoad) {
    c4ModelLoad = (async () => {
    try {
      const gltf = await makeGltfLoader().loadAsync('/models/c4.glb')
      // Non-arms C4 meshes only: body + screen (skip viewmodel arms/glove).
      const parts: THREE.Mesh[] = []
      gltf.scene.traverse(o => {
        const mesh = o as THREE.Mesh
        if (mesh.isMesh && /body|screen/i.test(mesh.name) && !/arms|glove|sleeve/i.test(mesh.name)) parts.push(mesh)
      })
      if (!parts.length) return
      const group = new THREE.Group()
      for (const part of parts) {
        const geo = part.geometry
        if (!geo.boundingSphere) geo.computeBoundingSphere()
        const mat = part.material as THREE.MeshStandardMaterial
        group.add(new THREE.Mesh(geo, mat))
      }
      // The GLB is the viewmodel prop but already lies flat in model space —
      // the bomb's long axis is Z, its thin axis is Y, and the screen faces
      // +Y (screen mesh Y is constant at the top face). No rotation needed:
      // model space maps straight onto world space, screen up. Just normalize
      // the footprint to the game's ~20u-wide bomb.
      const box = new THREE.Box3().setFromObject(group)
      const size = new THREE.Vector3(); box.getSize(size)
      const maxDim = Math.max(size.x, size.y, size.z) || 1
      group.scale.setScalar(20 / maxDim)
      c4Template = group
    } catch { /* keep the box fallback */ }
  })()
  }
  if (!c4GlowLoad) {
    c4GlowLoad = (async () => {
      try {
        const tex = await new THREE.TextureLoader().loadAsync('/models/c4_led_cookie.png')
        tex.colorSpace = THREE.SRGBColorSpace
        // The LED itself: the cookie sprite at the old sphere's footprint
        // (~3.5u), additive so it glows over the bomb body.
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
          map: tex, color: '#ff2a1a', transparent: true, opacity: 0,
          blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true,
        }))
        sprite.scale.setScalar(3.5)
        sprite.visible = false
        c4GlowTemplate = sprite
      } catch { /* no LED visual without the texture */ }
    })()
  }
}

export function ensureDefuserModel(api: SceneApi) {
  if (defuserTemplate && !api.kitTemplate) {
    api.kitTemplate = defuserTemplate
    // Paused frames don't tick updateSceneFrame; force a redraw so kits
    // already spawned as fallback pouches upgrade on the next frame.
    api.invalidate()
    return
  }
  if (defuserTemplate || api.kitTemplate) return
  if (!defuserModelLoad) {
    defuserModelLoad = (async () => {
      try {
        const gltf = await makeGltfLoader().loadAsync('/models/defuser.glb')
        gltf.scene.updateMatrixWorld(true)
        let mesh: THREE.Mesh | undefined
        gltf.scene.traverse(o => { if (!mesh && (o as THREE.Mesh).isMesh && !/hand|arm|sleeve|glove/i.test(o.name)) mesh = o as THREE.Mesh })
        if (!mesh) return null
        const geo = (mesh as THREE.Mesh).geometry.clone()
        geo.applyMatrix4((mesh as THREE.Mesh).matrixWorld)
        geo.computeBoundingSphere()
        const template = new THREE.Mesh(geo, (mesh as THREE.Mesh).material as THREE.Material)
        // Normalize to the game's kit footprint (~14u long pouch).
        template.scale.setScalar(14 / ((geo.boundingSphere?.radius ?? 1) * 2))
        defuserTemplate = template
        return template
      } catch {
        // Transient failure: drop the promise so the next call can retry.
        defuserModelLoad = null
        return null
      }
    })()
  }
  void defuserModelLoad.then(template => {
    if (template && !api.kitTemplate) {
      api.kitTemplate = defuserTemplate ?? template
      // Paused frames don't tick updateSceneFrame; force a redraw so kits
      // already spawned as fallback pouches upgrade on the next frame.
      api.invalidate()
    }
  })
}

export function makeDefuseKitMesh(template: THREE.Mesh | undefined): THREE.Group {
  const group = new THREE.Group()
  if (template) {
    // Independent instance: clone the geometry reference + material (shared
    // buffers, cheap) so each ground item transforms independently.
    const copy = new THREE.Mesh(template.geometry, template.material)
    copy.scale.copy(template.scale)
    group.add(copy)
    return group
  }
  const olive = new THREE.MeshLambertMaterial({ color: '#5d6b43' })
  const dark = new THREE.MeshLambertMaterial({ color: '#2e3524' })
  const panel = new THREE.MeshLambertMaterial({ color: '#2fae9b' })
  const body = new THREE.Mesh(new THREE.BoxGeometry(16, 8, 11), olive)
  body.position.y = 4
  const lid = new THREE.Mesh(new THREE.BoxGeometry(16, 3, 11), dark)
  lid.position.y = 9.5
  const strap = new THREE.Mesh(new THREE.BoxGeometry(17, 2, 2), dark)
  strap.position.set(0, 6, 4.5)
  const badge = new THREE.Mesh(new THREE.BoxGeometry(6, 2, 1), panel)
  badge.position.set(0, 4, 5.8)
  const wire = new THREE.Mesh(new THREE.TorusGeometry(2.4, 0.5, 6, 12), dark)
  wire.rotation.x = Math.PI / 2
  wire.position.set(-3, 11, 0)
  group.add(body, lid, strap, badge, wire)
  group.userData.isFallback = true
  return group
}

export function samplePlayers(round: Round | undefined, t: number): PlayerState[] {
  const frames=round?.frames??[];if(!frames.length)return[]
  let lo=0,hi=frames.length;while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid].t<=t)lo=mid+1;else hi=mid}
  const states=frames[Math.max(0,lo-1)].players.map(state=>({...state,ammo:state.ammo==null?undefined:Math.max(0,Math.trunc(state.ammo)),reserve:state.reserve==null?undefined:Math.max(0,Math.trunc(state.reserve))}))
  const motion=round?.motion
  if(!motion?.length)return states
  lo=0;hi=motion.length;while(lo<hi){const mid=(lo+hi)>>>1;if(motion[mid].t<=t)lo=mid+1;else hi=mid}
  const poses=motion[Math.max(0,lo-1)].players
  if(!poses.length)return states
  const byId=new Map(poses.map(p=>[p.steamId,p]))
  // scoped rides the 64 Hz pose so the POV scope overlay switches exactly
  // with the pawn's m_bIsScoped, not just at the coarser frame rate.
  return states.map(state=>{const pose=byId.get(state.steamId);return pose?{...state,x:pose.x,y:pose.y,z:pose.z,yaw:pose.yaw,pitch:pose.pitch,alive:pose.alive,duck:pose.duck,scoped:pose.scoped??state.scoped}:state})
}

export function samplePlayersInto(round: Round | undefined, t: number, out: PlayerState[], poses: Map<string, PlayerMotion>): PlayerState[] {
  const frames=round?.frames??[]
  if(!frames.length){out.length=0;return out}
  let lo=0,hi=frames.length;while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid].t<=t)lo=mid+1;else hi=mid}
  const states=frames[Math.max(0,lo-1)].players
  poses.clear()
  const motion=round?.motion
  let f1players: PlayerMotion[]|undefined, f0t=0, f1t=0
  if(motion?.length){
    lo=0;hi=motion.length;while(lo<hi){const mid=(lo+hi)>>>1;if(motion[mid].t<=t)lo=mid+1;else hi=mid}
    const f0=motion[Math.max(0,lo-1)]
    f0t=f0.t
    for(const p of f0.players)poses.set(p.steamId,p)
    if(lo<motion.length){const f1=motion[lo];f1players=f1.players;f1t=f1.t}
  }
  const n=states.length
  while(out.length<n)out.push({steamId:'',x:0,y:0,z:0,yaw:0,health:0,alive:false,side:'CT',weapon:'',money:0,equipValue:0,armor:0})
  out.length=n
  for(let i=0;i<n;i++){
    const src=states[i],dst=out[i]
    dst.steamId=src.steamId;dst.x=src.x;dst.y=src.y;dst.z=src.z;dst.yaw=src.yaw
    dst.pitch=src.pitch;dst.duck=src.duck
    dst.health=src.health;dst.alive=src.alive;dst.side=src.side;dst.weapon=src.weapon
    dst.ammo=src.ammo==null?undefined:Math.max(0,Math.trunc(src.ammo))
    dst.reserve=src.reserve==null?undefined:Math.max(0,Math.trunc(src.reserve))
    dst.primary=src.primary;dst.money=src.money;dst.equipValue=src.equipValue;dst.armor=src.armor
    dst.helmet=src.helmet;dst.defuser=src.defuser;dst.grenades=src.grenades
    const pose=poses.get(src.steamId)
    if(pose){
      let x=pose.x,y=pose.y,z=pose.z,yaw=pose.yaw,pitch=pose.pitch,duck=pose.duck
      const vp=dst.viewPunch??(dst.viewPunch=[0,0,0])
      if(pose.viewPunch){vp[0]=pose.viewPunch[0];vp[1]=pose.viewPunch[1];vp[2]=pose.viewPunch[2]}else{vp[0]=0;vp[1]=0;vp[2]=0}
      // Sub-tick interpolation: when the NEXT motion frame brackets t closely
      // (and the alive state matches), lerp the pose — 64 Hz-smooth camera and
      // motion metrics instead of stepped samples. Zero allocations: writes
      // into the pre-allocated dst.viewPunch tuple.
      if(f1players&&f1t>f0t&&f1t-f0t<=0.15){
        for(const p1 of f1players){
          if(p1.steamId!==src.steamId||p1.alive!==pose.alive)continue
          const f=(t-f0t)/(f1t-f0t)
          x+=(p1.x-x)*f;y+=(p1.y-y)*f;z+=(p1.z-z)*f
          yaw+=shortestAngleDeg(p1.yaw-yaw)*f
          pitch+=((p1.pitch??pitch)-pitch)*f
          const d0=duck??0,dd=(p1.duck??0)-d0;duck=d0+dd*f>0.01?d0+dd*f:undefined
          if(p1.viewPunch){vp[0]+=(p1.viewPunch[0]-vp[0])*f;vp[1]+=(p1.viewPunch[1]-vp[1])*f;vp[2]+=(p1.viewPunch[2]-vp[2])*f}
          else{vp[0]-=vp[0]*f;vp[1]-=vp[1]*f;vp[2]-=vp[2]*f}
          break
        }
      }
      dst.x=x;dst.y=y;dst.z=z;dst.yaw=yaw;dst.pitch=pitch;dst.alive=pose.alive;dst.duck=duck;dst.scoped=pose.scoped??src.scoped;dst.air=pose.air
    }
    else dst.scoped=src.scoped
  }
  return out
}

/** Unmount cleanup: drop the pending defuser-kit load so the next scene
 *  starts fresh (the pending promise writes into the OLD api). */
export function resetKitModelLoad() { defuserModelLoad = null }
