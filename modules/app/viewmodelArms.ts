/**
 * Shared first-person ARMS.
 *
 * One GLB (assets/models/arms.glb) carries BOTH arm sets (T + CT) and the
 * full animated skeleton; every weapon GLB carries only its own meshes and
 * clips, and re-binds onto this skeleton at load. This cuts ~65% of the
 * texture/geometry duplication — the old per-weapon GLBs each embedded
 * their own copy of both arm sets and their textures (~10-20 MB per
 * weapon, decoded to several times that in RAM).
 */
import * as THREE from 'three'
import { vmLog } from './vmLog'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'

/** Scene layer the viewmodel meshes live on (the world stays on layer 0) —
 *  defined here because the arms loader is the first to need it and the
 *  viewmodel module already imports from this one (avoids an import cycle). */
export const VIEWMODEL_LAYER = 1

/** KTX2 (basis universal) textures keep the GPU-side compression, cutting
 *  texture RAM ~4x vs decoded webp. One loader per app, created lazily —
 *  detectSupport needs the renderer. */
let ktx2Loader: KTX2Loader | null = null
export function initKTX2(renderer: THREE.WebGLRenderer) {
  if (!ktx2Loader) {
    ktx2Loader = new KTX2Loader()
      .setTranscoderPath('/') // the loader appends basis_transcoder.{js,wasm}
      .detectSupport(renderer)
  }
}

/** One configured GLTFLoader: meshopt + KTX2 (if initialized). */
export function makeGltfLoader(): GLTFLoader {
  const loader = new GLTFLoader()
  // Compressed viewmodels (meshopt + ktx2/webp) need the decoders.
  loader.setMeshoptDecoder(MeshoptDecoder)
  if (ktx2Loader) loader.setKTX2Loader(ktx2Loader)
  return loader
}

export type ArmsModel = {
  /** Attached to the POV camera once; never disposed for the app lifetime. */
  root: THREE.Group
  /** The animated rig (the arms SkinnedMeshes' skeleton). */
  skeleton: THREE.Skeleton
  /** Bone nodes by name — weapon GLBs re-bind onto these. */
  bonesByName: Map<string, THREE.Bone>
}

let armsPromise: Promise<ArmsModel | null> | null = null

/** Downloaded GLB bytes, keyed by file name. The startup preload only
 *  FETCHES files into this cache — instantiating a viewmodel (decoding
 *  textures, building skinned meshes) costs ~100x the file size in RAM,
 *  and doing that for all 35 at once crashes the tab. Construction stays
 *  lazy in ensure(); parsing from cached bytes is fast (no network). */
export const glbBytes = new Map<string, ArrayBuffer>()

/** Load (once) and return the shared arms model. */
export function loadArmsModel(): Promise<ArmsModel | null> {
  if (armsPromise) return armsPromise
  const p: Promise<ArmsModel | null> = (async () => {
    try {
      const loader = makeGltfLoader()
      const gltf = await loader.loadAsync('/models/arms.glb')
      const root = gltf.scene as THREE.Group
      let sk: THREE.Skeleton | null = null
      root.traverse(o => {
        const m = o as THREE.SkinnedMesh
        if ((m as unknown as { isSkinnedMesh?: boolean }).isSkinnedMesh && m.skeleton && !sk) sk = m.skeleton
      })
      // The callback assignment above is invisible to TS's control flow —
      // re-read through a plainly-typed alias.
      const found = sk as THREE.Skeleton | null
      if (!found) {
        console.warn('arms.glb: no skinned mesh / skeleton found')
        return null
      }
      // Map EVERY named node: the arms doc carries the full template
      // skeleton (arms bones AND weapon-chain bones like weapon/slide/
      // magazine), while the arms skin references only its own 56. The
      // weapon GLBs re-bind onto weapon-skin joints too, so they need the
      // complete set.
      const bonesByName = new Map<string, THREE.Bone>()
      root.traverse(o => { if (o.name) bonesByName.set(o.name, o as THREE.Bone) })
      // Capture the IK chain's authored pose BEFORE any mixer runs — the
      // app re-mounts (dev) reuse this module-level model, so a later
      // re-capture would freeze in a posed state.
      captureIKChainRest(root)
      // Viewmodels ride the POV camera: never frustum-cull (a skinned
      // bounding sphere computed from a transient pose could otherwise
      // hide the whole arms model). They also live on the dedicated
      // viewmodel render layer (dual-pass rendering).
      root.traverse(o => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).frustumCulled = false
        o.layers.set(VIEWMODEL_LAYER)
      })
      root.layers.set(VIEWMODEL_LAYER)
      convertViewmodelMaterials(root)
      return { root, skeleton: found, bonesByName }
    } catch (e) {
      console.warn('arms model failed to load', e)
      return null
    }
  })()
  armsPromise = p
  return p
}

/** Show the arm set matching the followed player's side ('ct_' nodes vs
 *  'weapon_arms' meshes). Called from WeaponViewmodel.setTeam — which used
 *  to fire this EVERY FRAME (a fresh .then + full root traverse + regex per
 *  call); team only changes on player switches, so the last applied side is
 *  tracked and identical calls are no-ops. */
let appliedArmsTeam: 'CT' | 'T' | undefined = undefined
/** The side the shared arms skeleton currently displays. A viewmodel that
 *  was hidden through a team switch syncs its per-instance teamSide but
 *  never fires setTeam — so its own side can agree with teamSide while the
 *  SHARED arms state moved on via another viewmodel. The visible gate must
 *  therefore also check this module-level truth. */
export function appliedArmsTeamSide(): 'CT' | 'T' | undefined { return appliedArmsTeam }
export function setArmsTeam(side: 'CT' | 'T' | undefined) {
  if (!armsPromise || side === appliedArmsTeam) return
  appliedArmsTeam = side
  void armsPromise.then(arms => {
    if (!arms) return
    const ct = side === 'CT'
    arms.root.traverse(o => {
      const name = o.name || ''
      if (/^ct_/.test(name)) o.visible = ct
      else if (/weapon_arms/.test(name) && (o as THREE.Mesh).isMesh) o.visible = !ct
    })
  })
}

// Viewmodel materials: GLTFLoader hands us MeshStandardMaterial (PBR: env
// fresnel + roughness/metalness products per fragment over ~29k skinned tris
// every frame). The world draws baked MeshBasic / Lambert; matching that on
// the viewmodel removes the PBR cost with near-identical shading.
export function convertViewmodelMaterials(root: THREE.Object3D) {
  root.traverse(o => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh) return
    const convert = (src: THREE.MeshStandardMaterial): THREE.MeshLambertMaterial => new THREE.MeshLambertMaterial({
      color: src.color.clone(), map: src.map ?? null, normalMap: src.normalMap ?? null,
      emissive: src.emissive?.clone() ?? new THREE.Color(0), emissiveMap: src.emissiveMap ?? null,
      transparent: src.transparent, opacity: src.opacity, alphaTest: src.alphaTest, side: src.side,
      depthWrite: src.depthWrite,
    })
    if (Array.isArray(mesh.material)) {
      if (!mesh.material.some(m => (m as THREE.MeshStandardMaterial).isMeshStandardMaterial)) return
      mesh.material = mesh.material.map(m => (m as THREE.MeshStandardMaterial).isMeshStandardMaterial ? convert(m as THREE.MeshStandardMaterial) : m)
    } else {
      const src = mesh.material as THREE.MeshStandardMaterial
      if (!src?.isMeshStandardMaterial) return
      mesh.material = convert(src)
      src.dispose()
    }
  })
}

/**
 * Re-target a weapon GLB onto the shared arms skeleton:
 *
 * 1. Weapon-hierarchy nodes hanging under a BONE in the weapon doc (the
 *    gun root under 'wpn') are re-parented to the matching arms bone —
 *    local transforms are preserved, so the authored weapon-mount offset
 *    stays put.
 * 2. The weapon doc's own skeleton nodes (duplicates of the arms bones)
 *    are removed — otherwise three.js's name-based mixer would bind clips
 *    to whichever copy is found first and half the rig would never move.
 * 3. Every SkinnedMesh re-binds onto the arms skeleton (same bone names,
 *    identical inverse-bind matrices — both packs compute them from the
 *    same skeleton rest pose).
 *
 * After this every clip track (arm bones AND weapon nodes) resolves under
 * the arms root, so ONE mixer rooted at arms.root drives the whole rig.
 */
// Per-instance bind id: two loaded weapons share node names (molotov and
// elite both carry 'weapon_hand_l'/'weapon_hand_r', every pistol has
// 'slide'/'hammer'/'magazine'), and ONE shared AnimationMixer rooted at the
// arms resolves clip tracks with a depth-first node search — PropertyBinding
// would bind the SECOND weapon's tracks to the FIRST weapon's same-named
// nodes, leaving them frozen at rest pose (molotov bottle behind the
// camera, Zippo floating huge, dead slides/pins/rings/blades/ammoboxes).
// Renaming with a per-instance prefix makes that search unambiguous.
let nextWeaponBindId = 1
export function bindWeaponToArms(weaponScene: THREE.Object3D, arms: ArmsModel, animations?: THREE.AnimationClip[]): THREE.Mesh[] {
  const isBone = (name: string) => arms.bonesByName.has(name)
  // 0. Unique-ify every NON-BONE named node of this weapon instance before
  //    anything re-parents onto the shared skeleton. Bones keep their names
  //    (they re-bind by name via bonesByName); meshes keep theirs (the
  //    ghost-guard and body-mesh scans match on them). GLTFLoader already
  //    de-duplicated in-document name clashes (molotov's second 'molotov'
  //    node arrives as 'molotov_1'), so both get cleanly prefixed.
  const bindId = nextWeaponBindId++
  const renamed = new Map<string, string>()
  weaponScene.traverse(o => {
    if (o === weaponScene || !o.name || isBone(o.name) || (o as THREE.Mesh).isMesh) return
    if (o.name.startsWith(`vm${bindId}_`)) return // re-bind idempotency
    const newName = `vm${bindId}_${o.name}`
    renamed.set(o.name, newName)
    o.name = newName
  })
  // The mixer's clips were captured against the ORIGINAL names — rewrite
  // their track targets so clipAction resolves against the renamed nodes.
  if (renamed.size > 0 && animations?.length) {
    for (const clip of animations) {
      for (const track of clip.tracks) {
        const dot = track.name.lastIndexOf('.')
        if (dot <= 0) continue
        const newName = renamed.get(track.name.slice(0, dot))
        if (newName) track.name = `${newName}${track.name.slice(dot)}`
      }
    }
  }
  // 1. Re-bind every skinned mesh onto the shared skeleton FIRST — the
  //    strip below re-parents mesh holders out of this subtree, and a
  //    traverse after it would miss them.
  weaponScene.traverse(o => {
    const m = o as THREE.SkinnedMesh
    if (!(m as unknown as { isSkinnedMesh?: boolean }).isSkinnedMesh || !m.skeleton) return
    const old = m.skeleton
    const bones = old.bones.map(b => arms.bonesByName.get(b.name) ?? b)
    m.bind(new THREE.Skeleton(bones, old.boneInverses), m.bindMatrix)
  })
  // 2. Remove the weapon doc's skeleton nodes (duplicates of the arms
  //    bones). Skinned meshes ignore node transforms (their world
  //    position comes entirely from the bones), so placement is
  //    unaffected. Surviving children (mesh holders) re-attach to the
  //    nearest surviving ancestor.
  const dead = new Set<THREE.Object3D>()
  // Never treat the weapon's own SCENE ROOT as a bone: both GLBs come from
  // the same export rig, so the arms scene and the AK-47 weapon scene share
  // the name 'idle_ak'. bonesByName maps every named node — including the
  // arms scene root — so isBone('idle_ak') matched and the strip re-attached
  // the AK's whole mesh node under the ARMS scene root (always visible,
  // outside the hidden viewmodel group): the un-killable ghost AK-47.
  weaponScene.traverse(o => { if (o !== weaponScene && isBone(o.name)) dead.add(o) })
  // The weapon meshes end up parented under the SHARED arms skeleton (their
  // holder nodes survive the strip but re-attach under the mapped bone).
  // They must be tracked so the owning viewmodel can hide them when the
  // weapon is not the active one — a group-hidden viewmodel does NOT hide
  // meshes that live in the shared tree, and the last-loaded gun otherwise
  // stays visible frozen mid-pose (the "ghost AK-47 while spectating a
  // MAC-10" bug).
  const sharedHolders: THREE.Mesh[] = []
  for (const o of [...dead]) {
    // Per-gun bones that exist in the weapon doc but not in the arms doc
    // (e.g. the USP-S 'hammer') survive the strip — re-attach them under
    // their mapped counterpart in the arms tree so the single mixer root
    // still reaches them (and their local transform carries over 1:1,
    // both docs mirror the same skeleton).
    const mapped = arms.bonesByName.get(o.name)
    for (const c of [...o.children]) {
      if (dead.has(c)) continue
      let a = o.parent
      while (a && dead.has(a)) a = a.parent
      ;(mapped ?? a ?? weaponScene).add(c)
      if ((c as THREE.Mesh).isMesh) sharedHolders.push(c as THREE.Mesh)
    }
  }
  for (const o of dead) o.parent?.remove(o)
  ;(weaponScene as unknown as { userData: { vmSharedHolders?: THREE.Mesh[] } }).userData.vmSharedHolders = sharedHolders
  return sharedHolders
}

// ---- the game's IK layer (shared by the arms root and legacy full GLBs) ----

// Scratch objects for the IK solves: module-level and reused, so a frame's
// IK work allocates zero objects (these run for both arms every rendered
// frame).
const ikPQ = new THREE.Quaternion()
const ikV = Array.from({ length: 16 }, () => new THREE.Vector3())
const ikQ = Array.from({ length: 10 }, () => new THREE.Quaternion())
const ikUp = new THREE.Vector3(0, 1, 0)
// The IK chain bones are fixed rig nodes — resolve them ONCE per rig root and
// reuse the references. getObjectByName walks the whole subtree per call, so
// nine of those per frame per viewmodel were real traversal cost.
const ikBoneCache = new WeakMap<THREE.Object3D, Map<string, THREE.Object3D | null>>()
function ikBone(root: THREE.Object3D, name: string): THREE.Object3D | null {
  let byName = ikBoneCache.get(root)
  if (!byName) { byName = new Map(); ikBoneCache.set(root, byName) }
  let b = byName.get(name)
  if (b === undefined) { b = root.getObjectByName(name) ?? null; byName.set(name, b) }
  return b
}
// Track names are stable across frames; cache "track.path" -> bone prefix so
// the animated-set build doesn't split() (array + strings) every frame.
const ikTrackPrefix = new Map<string, string>()
function trackBonePrefix(name: string) {
  let prefix = ikTrackPrefix.get(name)
  if (prefix === undefined) {
    prefix = name.split('.')[0]
    ikTrackPrefix.set(name, prefix)
  }
  return prefix
}

function setWorldQuat(obj: THREE.Object3D, qWorld: THREE.Quaternion) {
  obj.parent!.getWorldQuaternion(ikPQ)
  obj.quaternion.copy(ikPQ.invert().multiply(qWorld))
}

// The IK writes into chain bones; the mixer only RESETS bones its running
// clips key. For bones no clip keys, our own IK output persists into the
// next frame's FK input — the solve then feeds back into itself and lands
// on two alternating solutions: the visible hand shiver. Restore the
// authored pose on un-keyed chain bones before every solve.
// The REAL rig hierarchy is armUpperShoulder_* -> arm_lower_* -> hand_*;
// 'arm_upper_*' is a leaf node hanging off armUpperStraighten_0_* under
// arm_lower_* — rotating it moves nothing, so driving it as the upper bone
// left the hand chained to the wrong branch (visible on chained shots:
// the weapon separates from the fists while the leaf spins uselessly).
const IK_CHAIN_BONES = ['armUpperShoulder_R', 'arm_lower_R', 'hand_R', 'armUpperShoulder_L', 'arm_lower_L', 'hand_L']
const ikChainRest = new Map<string, THREE.Quaternion>()
export function captureIKChainRest(root: THREE.Object3D) {
  for (const n of IK_CHAIN_BONES) {
    const b = root.getObjectByName(n)
    if (b) ikChainRest.set(n, b.quaternion.clone())
  }
}

/** Two-bone IK: rotate `upper` and `lower` so `eff` (the wrist) reaches
 *  `target` (world space). Elbow bend side follows the FK pose (pole = the
 *  FK elbow direction, matching the graph's blendMode 'Effector'). */
/** Track the IK branch state per arm so the log only records CHANGES
 *  (solved / at-grip / target-unreachable), not per-frame spam. */
const ikBranchState: Record<string, string> = {}
function logIkBranch(arm: string, state: string, detail: string) {
  if (ikBranchState[arm] === state) return
  ikBranchState[arm] = state
  vmLog('ik', `${arm} ${state} ${detail}`)
}

// Dedupe variant taking a lazy detail builder: the caller skips building the
// detail string (toArray/map/join allocate) when the branch state is unchanged.
function logIkBranchLazy(arm: string, state: string, detail: () => string) {
  if (ikBranchState[arm] === state) return
  logIkBranch(arm, state, detail())
}

function solveTwoBoneIK(upper: THREE.Object3D, lower: THREE.Object3D, eff: THREE.Object3D, target: THREE.Vector3) {
  // All temporaries live in the module scratch pools — zero allocation.
  // ikV: S=0 E0=1 H0=2 (targets from applyHandIK pass 3/4); work 5..14.
  // ikQ: qUdelta=0 qUpperWorld=1 qLdelta=2 qLowerWorldPrev=3 qUworld=4 qTmp=5.
  const S = upper.getWorldPosition(ikV[0])
  const E0 = lower.getWorldPosition(ikV[1])
  const H0 = eff.getWorldPosition(ikV[2])
  const upperLen = E0.distanceTo(S)
  const lowerLen = H0.distanceTo(E0)
  const arm = upper.name.endsWith('_L') ? 'IK-L' : 'IK-R'
  if (upperLen < 1e-6 || lowerLen < 1e-6) { logIkBranch(arm, 'DEGENERATE', 'zero-length chain') ; return }
  // Already at the grip: leave the FK pose alone. The dead zone must stay a
  // NUMERICAL margin only — at 0.02*span (≈0.41 rig units) it swallowed the
  // clips' own recoil separation (deagle shoot @0.033s leaves the hand
  // 0.357 short of the recoiled grip with the elbow straight: need 19.69 vs
  // reach 20.39, solvable) and the weapon visibly separated from the fists
  // on every chained shot. The idle-shiver feedback loop this used to guard
  // no longer exists (un-keyed chain bones are restored to the authored pose
  // before every solve), so 0.2% of the arm span keeps only float safety.
  const gap = H0.distanceTo(target)
  const deadZone = 0.002 * (upperLen + lowerLen)
  if (gap < deadZone) {
    logIkBranchLazy(arm, 'AT-GRIP', () => `(gap ${gap.toFixed(3)} < dead-zone ${deadZone.toFixed(3)})`)
    return
  }
  logIkBranchLazy(arm, 'SOLVE', () => `gap ${gap.toFixed(3)} -> pulling hand onto grip @ ${target.toArray().map(v => +v.toFixed(2)).join(',')}`)
  const dirST = ikV[5].subVectors(target, S)
  const D = THREE.MathUtils.clamp(dirST.length(), Math.abs(upperLen - lowerLen) + 1e-4, upperLen + lowerLen - 1e-4)
  dirST.normalize()
  // Pole: keep the elbow bending the same way as the FK pose.
  const elbowDir = ikV[6].subVectors(E0, S)
  const pole = ikV[7].copy(elbowDir).addScaledVector(dirST, -elbowDir.dot(dirST))
  if (pole.lengthSq() < 1e-8) pole.crossVectors(dirST, ikUp)
  if (pole.lengthSq() < 1e-8) pole.set(1, 0, 0)
  pole.normalize()
  const cosBeta = THREE.MathUtils.clamp(
    (upperLen * upperLen + D * D - lowerLen * lowerLen) / (2 * upperLen * D), -1, 1)
  const beta = Math.acos(cosBeta)
  const E1 = ikV[8].copy(S)
    .addScaledVector(dirST, upperLen * Math.cos(beta))
    .addScaledVector(pole, upperLen * Math.sin(beta))
  // Upper: world rotation that swings the elbow E0 -> E1. (elbowDir is free
  // to overwrite once the pole is derived from it.)
  const e0dir = elbowDir.normalize()
  const e1dir = ikV[9].subVectors(E1, S).normalize()
  const qUdelta = ikQ[0].setFromUnitVectors(e0dir, e1dir)
  const qUworld = ikQ[4].copy(qUdelta).multiply(upper.getWorldQuaternion(ikQ[1]))
  // Where elbow/hand sit after the upper swing alone.
  const E0r = ikV[11].subVectors(E0, S).applyQuaternion(qUdelta).add(S)
  const H0r = ikV[12].subVectors(H0, E0).applyQuaternion(qUdelta).add(E0r)
  // Lower: additional world rotation that lands the hand on the target.
  // Degenerate guards BEFORE the solve writes anything: setFromUnitVectors
  // with a near-zero input produces an arbitrary/NaN rotation that leaves
  // the hand distorted (seen when the elbow straightens — arm_lower identity
  // — and the grip sits on the hand: deagle shoot @0.033s). The FK pose is
  // left untouched instead; the next frame's solve re-runs.
  const h0rVec = ikV[13].subVectors(H0r, E0r)
  const tVec = ikV[14].subVectors(target, E0r)
  if (h0rVec.lengthSq() < 1e-12) { logIkBranch(arm, 'DEGENERATE', 'zero lower vector (mid-joint on hand)'); return }
  if (tVec.lengthSq() < 1e-12) { logIkBranch(arm, 'DEGENERATE', 'target coincides with mid-joint'); return }
  const qLdelta = ikQ[2].setFromUnitVectors(h0rVec.normalize(), tVec.normalize())
  const oldLowerWorld = lower.getWorldQuaternion(ikQ[3])
  const qLworld = qLdelta.multiply(ikQ[5].copy(qUdelta).multiply(oldLowerWorld))
  setWorldQuat(upper, qUworld)
  setWorldQuat(lower, qLworld)
}

/** The game's RightHandIK/LeftHandIK layer, applied after the mixer pose.
 *  `leftIK` mirrors the graph's WPN_DISABLE_LEFT_HAND_IK event (the game
 *  frees the left hand from the grip while the clip handles the mag). */
/** The game's LeftHandIK re-enable BLENDS the hand onto the grip over 0.2 s
 *  (viewmodel.vnmgraph: LeftHandIK m_flBlendTimeSeconds = 0.2; RightHandIK
 *  snaps, blendTime 0.0). This ramps the solved pose in from the FK pose. */
const IK_BLEND_SECONDS = 0.2
const ikBlend = { L: 1 }
let ikLeftPrev: boolean | null = null

// Reused `animated` set: cleared per call instead of reallocating a Set for
// every frame's IK pass.
const ikAnimated = new Set<string>()
export function applyHandIK(root: THREE.Object3D, leftIK = true, mixer?: THREE.AnimationMixer, dt = 1 / 60) {
  const animated = ikAnimated
  animated.clear()
  if (mixer) {
    for (const a of (mixer as unknown as { _actions: { isRunning(): boolean; getClip(): { tracks: { name: string }[] } }[] })._actions) {
      if (a?.isRunning()) for (const tr of a.getClip().tracks) animated.add(trackBonePrefix(tr.name))
    }
  }
  for (const n of IK_CHAIN_BONES) {
    const b = ikBone(root, n)
    const q0 = ikChainRest.get(n)
    if (b && q0 && mixer && !animated.has(n)) b.quaternion.copy(q0)
  }
  const upR = ikBone(root, 'armUpperShoulder_R')
  const loR = ikBone(root, 'arm_lower_R')
  const haR = ikBone(root, 'hand_R')
  const tgR = ikBone(root, 'wpnHand_R')
  const pR = upR
  if (pR) logIkBranch('IK-R', pR ? 'ENABLED' : 'MISSING', '')
  if (upR && loR && haR && tgR) solveTwoBoneIK(upR, loR, haR, tgR.getWorldPosition(ikV[3]))
  else logIkBranch('IK-R', 'SKIP', 'missing chain bones')
  const leftState = leftIK ? 'ENABLED' : 'DISABLED'
  logIkBranch('IK-L', leftState, leftIK ? '' : '(reload frees the left hand)')
  if (leftIK !== ikLeftPrev) {
    if (ikLeftPrev === false && leftIK) {
      ikBlend.L = 0
      logIkBranch('IK-L', 'BLEND-IN', 'left IK re-enabled: blending hand onto grip over 0.2s (game LeftHandIK blendTime)')
    }
    ikLeftPrev = leftIK
  }
  if (leftIK) {
    const upL = ikBone(root, 'armUpperShoulder_L')
    const loL = ikBone(root, 'arm_lower_L')
    const haL = ikBone(root, 'hand_L')
    const tgL = ikBone(root, 'wpnHand_L')
    if (upL && loL && haL && tgL) {
      // Capture the FK pose before the solve so the blend can slerp between
      // the animated arm and the fully-solved arm while ramping in. Quats in
      // the module scratch pool (only during the 0.2 s blend-in).
      const blending = ikBlend.L < 1
      if (blending) {
        ikQ[7].copy(upL.quaternion)
        ikQ[8].copy(loL.quaternion)
        ikQ[9].copy(haL.quaternion)
      }
      solveTwoBoneIK(upL, loL, haL, tgL.getWorldPosition(ikV[4]))
      if (blending) {
        const w = ikBlend.L
        upL.quaternion.slerpQuaternions(ikQ[7], upL.quaternion, w)
        loL.quaternion.slerpQuaternions(ikQ[8], loL.quaternion, w)
        haL.quaternion.slerpQuaternions(ikQ[9], haL.quaternion, w)
      }
      if (ikBlend.L < 1) {
        ikBlend.L = Math.min(1, ikBlend.L + dt / IK_BLEND_SECONDS)
        if (ikBlend.L >= 1) logIkBranch('IK-L', 'BLEND-DONE', 'left hand fully on grip')
      }
    } else logIkBranch('IK-L', 'SKIP', 'missing chain bones')
  }
}
