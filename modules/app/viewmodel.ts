// First-person weapon viewmodels: each packs a weapon GLB (see
// scripts/weapon-to-glb.py), parents it to the POV camera, and drives its
// shipped animations from demo events (shots, reloads, silencer state).
//
// TO ADD A WEAPON VIEWMODEL, see the "ADDING A WEAPON VIEWMODEL" section in
// Docs/PROJECT_FILE_GUIDE.txt — in short: run the converter, then add ONE entry
// to WEAPON_VIEWMODELS below.
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import type { Round, ShotEvent } from './schema'

// Meters (the models' native space) to CS units. The player capsule stands
// ~58 units for a ~1.83 m person, so 1 m ≈ 31.6 units. Placement is tuned
// by eye against the recorded-aim framing (gun low-right, barrel forward).
// Exported so the dev test page (/vmtest.html) tunes the same numbers that
// ship in the app.
// The packed FP viewmodels carry the WHOLE rig (arms + weapon) authored
// relative to the player's eye: rig origin = eye, rig forward = +z (which
// the Y=PI rotation maps onto the camera's -z). Units are meters, so the
// scale is the plain m->CS-units factor (~31.6).
export const VIEWMODEL_TRANSFORM = {
  scale: 31.6,
  position: new THREE.Vector3(0, 0, 0),
  rotation: new THREE.Euler(0, Math.PI, 0),
}
const { SCALE, POSITION, ROTATION } = { SCALE: VIEWMODEL_TRANSFORM.scale, POSITION: VIEWMODEL_TRANSFORM.position, ROTATION: VIEWMODEL_TRANSFORM.rotation }

// ---- hand IK (the game's own layer) ---------------------------------------
// CS2's viewmodel animgraph (animation/graphs/viewmodel/viewmodel.vnmgraph,
// nodes 'RightHandIK'/'LeftHandIK') animates the weapon and then re-solves
// each arm with two-bone IK so hand_R/hand_L land on the wpnHand_R/wpnHand_L
// grip markers, which ride the weapon chain. The decompiled clips carry the
// FK arm keys as a base only — without this IK the arms ignore the weapon's
// motion during reloads/draws (gun swings up, arms stay planted).

/** Overwrite obj's local quaternion so its WORLD rotation becomes qWorld. */
function setWorldQuat(obj: THREE.Object3D, qWorld: THREE.Quaternion) {
  const pq = new THREE.Quaternion()
  obj.parent!.getWorldQuaternion(pq)
  obj.quaternion.copy(pq.invert().multiply(qWorld))
}

// The IK writes into chain bones; the mixer only RESETS bones its running
// clips key. For bones no clip keys, our own IK output persists into the
// next frame's FK input — the solve then feeds back into itself and lands
// on two alternating solutions: the visible hand shiver. Restore the
// authored pose on un-keyed chain bones before every solve.
const IK_CHAIN_BONES = ['arm_upper_R', 'arm_lower_R', 'hand_R', 'arm_upper_L', 'arm_lower_L', 'hand_L']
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
function solveTwoBoneIK(upper: THREE.Object3D, lower: THREE.Object3D, eff: THREE.Object3D, target: THREE.Vector3) {
  const S = upper.getWorldPosition(new THREE.Vector3())
  const E0 = lower.getWorldPosition(new THREE.Vector3())
  const H0 = eff.getWorldPosition(new THREE.Vector3())
  const upperLen = E0.distanceTo(S)
  const lowerLen = H0.distanceTo(E0)
  if (upperLen < 1e-6 || lowerLen < 1e-6) return
  // Already at the grip: leave the FK pose alone. Forcing the last
  // sub-centimetre step straightens the elbow to full extension (the idle
  // grip target sits exactly at the arm's reach), where the elbow pole
  // degenerates and the solve flickers between two solutions — the hand
  // shiver. The IK only earns its keep when the gun has genuinely moved
  // away from the arms (reload, draw).
  if (H0.distanceTo(target) < 0.02 * (upperLen + lowerLen)) return
  const dirST = target.clone().sub(S)
  const D = THREE.MathUtils.clamp(dirST.length(), Math.abs(upperLen - lowerLen) + 1e-4, upperLen + lowerLen - 1e-4)
  dirST.normalize()
  // Pole: keep the elbow bending the same way as the FK pose.
  const elbowDir = E0.clone().sub(S)
  const pole = elbowDir.clone().addScaledVector(dirST, -elbowDir.dot(dirST))
  if (pole.lengthSq() < 1e-8) pole.crossVectors(dirST, new THREE.Vector3(0, 1, 0))
  if (pole.lengthSq() < 1e-8) pole.set(1, 0, 0)
  pole.normalize()
  const cosBeta = THREE.MathUtils.clamp(
    (upperLen * upperLen + D * D - lowerLen * lowerLen) / (2 * upperLen * D), -1, 1)
  const beta = Math.acos(cosBeta)
  const E1 = S.clone()
    .addScaledVector(dirST, upperLen * Math.cos(beta))
    .addScaledVector(pole, upperLen * Math.sin(beta))
  // Upper: world rotation that swings the elbow E0 -> E1.
  const qUdelta = new THREE.Quaternion().setFromUnitVectors(
    E0.clone().sub(S).normalize(), E1.clone().sub(S).normalize())
  const qUworld = qUdelta.clone().multiply(upper.getWorldQuaternion(new THREE.Quaternion()))
  // Where elbow/hand sit after the upper swing alone.
  const E0r = E0.clone().sub(S).applyQuaternion(qUdelta).add(S)
  const H0r = H0.clone().sub(E0).applyQuaternion(qUdelta).add(E0r)
  // Lower: additional world rotation that lands the hand on the target.
  const qLdelta = new THREE.Quaternion().setFromUnitVectors(
    H0r.clone().sub(E0r).normalize(), target.clone().sub(E0r).normalize())
  const oldLowerWorld = lower.getWorldQuaternion(new THREE.Quaternion())
  const qLworld = qLdelta.multiply(qUdelta.clone().multiply(oldLowerWorld))
  setWorldQuat(upper, qUworld)
  setWorldQuat(lower, qLworld)
}

/** The game's RightHandIK/LeftHandIK layer, applied after the mixer pose.
 *  `leftIK` mirrors the graph's WPN_DISABLE_LEFT_HAND_IK event (the game
 *  frees the left hand from the grip while the clip handles the mag). */
export function applyHandIK(root: THREE.Object3D, leftIK = true, mixer?: THREE.AnimationMixer) {
  const animated = new Set<string>()
  if (mixer) {
    for (const a of (mixer as unknown as { _actions: { isRunning(): boolean; getClip(): { tracks: { name: string }[] } }[] })._actions) {
      if (a?.isRunning()) for (const tr of a.getClip().tracks) animated.add(tr.name.split('.')[0])
    }
  }
  for (const n of IK_CHAIN_BONES) {
    const b = root.getObjectByName(n)
    const q0 = ikChainRest.get(n)
    if (b && q0 && mixer && !animated.has(n)) b.quaternion.copy(q0)
  }
  const upR = root.getObjectByName('arm_upper_R')
  const loR = root.getObjectByName('arm_lower_R')
  const haR = root.getObjectByName('hand_R')
  const tgR = root.getObjectByName('wpnHand_R')
  if (upR && loR && haR && tgR) solveTwoBoneIK(upR, loR, haR, tgR.getWorldPosition(new THREE.Vector3()))
  if (leftIK) {
    const upL = root.getObjectByName('arm_upper_L')
    const loL = root.getObjectByName('arm_lower_L')
    const haL = root.getObjectByName('hand_L')
    const tgL = root.getObjectByName('wpnHand_L')
    if (upL && loL && haL && tgL) solveTwoBoneIK(upL, loL, haL, tgL.getWorldPosition(new THREE.Vector3()))
  }
}

// Live transform: VIEWMODEL_TRANSFORM is the shipped default; the in-app
// WEAPON POV sliders write into this holder so tuning survives model loads.
export const viewmodelRuntime = {
  scale: SCALE,
  position: POSITION.clone(),
  rotation: ROTATION.clone(),
}

/**
 * One entry per supported viewmodel.
 * - label: the exact weapon label the demo/app uses (same text as the audio
 *   tables in demoAudio.ts, e.g. 'USP-S', 'AK-47').
 * - file: the GLB produced by scripts/weapon-to-glb.py (in assets/models/).
 * - unsilencedRaw: raw item name of the LOUD variant, only for guns with a
 *   detachable silencer (USP-S 'weapon_usp', M4A1-S 'weapon_m4a1'). Shots
 *   whose item contains 'silencer' play the silenced clip and show the
 *   silencer bone; shots equal to unsilencedRaw play the loud clip and hide
 *   the bone. Leave undefined for weapons without a silencer.
 * - silencerBone: node name to toggle for the silencer (default 'silencer';
 *   the export uses that name for both USP-S and M4A1-S).
 * - anims: names of the shipped clips (defaults match every export so far).
 */
export interface WeaponViewmodelConfig {
  label: string
  file: string
  unsilencedRaw?: string
  silencerBone?: string
  anims?: { shootSilenced?: string; shootUnsilenced?: string; reload?: string }
}

export const WEAPON_VIEWMODELS: Record<string, WeaponViewmodelConfig> = {
  // Labels = the parser's display names (weapons.rs) — they must match
  // demoAudio.ts exactly. Files are the compressed (meshopt+webp) GLBs in
  // assets/models/ (~0.4-1.1 MB each; raw exports were ~8-12 MB).
  'USP-S': { label: 'USP-S', file: 'usp_silencer.glb', unsilencedRaw: 'weapon_usp' },
  'AK-47': { label: 'AK-47', file: 'ak47.glb' },
  'AUG': { label: 'AUG', file: 'aug.glb' },
  'AWP': { label: 'AWP', file: 'awp.glb' },
  'PP-Bizon': { label: 'PP-Bizon', file: 'bizon.glb' },
  'CZ75-Auto': { label: 'CZ75-Auto', file: 'cz75a.glb' },
  'Deagle': { label: 'Deagle', file: 'deagle.glb' },
  'Dual Berettas': { label: 'Dual Berettas', file: 'elite.glb' },
  'FAMAS': { label: 'FAMAS', file: 'famas.glb' },
  'Five-SeveN': { label: 'Five-SeveN', file: 'fiveseven.glb' },
  'G3SG1': { label: 'G3SG1', file: 'g3sg1.glb' },
  'Galil AR': { label: 'Galil AR', file: 'galilar.glb' },
  'Glock-18': { label: 'Glock-18', file: 'glock18.glb' },
  'P2000': { label: 'P2000', file: 'hkp2000.glb' },
  'M249': { label: 'M249', file: 'm249.glb' },
  'M4A1-S': { label: 'M4A1-S', file: 'm4a1_silencer.glb', unsilencedRaw: 'weapon_m4a1' },
  'M4A4': { label: 'M4A4', file: 'm4a4.glb' },
  'MAC-10': { label: 'MAC-10', file: 'mac10.glb' },
  'MAG-7': { label: 'MAG-7', file: 'mag7.glb' },
  'MP5-SD': { label: 'MP5-SD', file: 'mp5sd.glb' },
  'MP7': { label: 'MP7', file: 'mp7.glb' },
  'MP9': { label: 'MP9', file: 'mp9.glb' },
  'Negev': { label: 'Negev', file: 'negev.glb' },
  'Nova': { label: 'Nova', file: 'nova.glb' },
  'P250': { label: 'P250', file: 'p250.glb' },
  'P90': { label: 'P90', file: 'p90.glb' },
  'R8 Revolver': { label: 'R8 Revolver', file: 'revolver.glb' },
  'Sawed-Off': { label: 'Sawed-Off', file: 'sawedoff.glb' },
  'SCAR-20': { label: 'SCAR-20', file: 'scar20.glb' },
  'SG 553': { label: 'SG 553', file: 'sg556.glb' },
  'SSG 08': { label: 'SSG 08', file: 'ssg08.glb' },
  'Tec-9': { label: 'Tec-9', file: 'tec9.glb' },
  'UMP-45': { label: 'UMP-45', file: 'ump45.glb' },
  'XM1014': { label: 'XM1014', file: 'xm1014.glb' },
  'Zeus x27': { label: 'Zeus x27', file: 'taser.glb' },
}
// Knives deliberately absent: the parser reports every knife as 'Faca'
// (no item-definition-index distinction yet), so per-knife viewmodels
// need parser work first.

type VmEvent = { t: number; kind: 'shot' | 'reload'; silenced?: boolean; raw?: string }

export class WeaponViewmodel {
  group = new THREE.Group()
  private mixer: THREE.AnimationMixer
  private actions: Record<string, THREE.AnimationAction> = {}
  private silencer: THREE.Object3D | null = null
  private root: THREE.Object3D
  private queue: VmEvent[] = []
  private queueIdx = 0
  private lastT = -1

  private constructor(private config: WeaponViewmodelConfig, gltfScene: THREE.Object3D, animations: THREE.AnimationClip[]) {
    this.root = gltfScene
    this.group.add(gltfScene)
    this.group.scale.setScalar(viewmodelRuntime.scale)
    this.group.position.copy(viewmodelRuntime.position)
    this.group.rotation.copy(viewmodelRuntime.rotation)
    this.group.visible = false
    this.mixer = new THREE.AnimationMixer(gltfScene)
    for (const clip of animations) {
      // One-shot clips: three.js defaults to LoopRepeat, which made the
      // shoot animation cycle forever (slide moving with no shots) and
      // drowned out the reload.
      const action = this.mixer.clipAction(clip)
      action.setLoop(THREE.LoopOnce, 1)
      // Hold the final pose when the clip ends so the next action can
      // crossfade FROM it instead of snapping back to the rest pose.
      action.clampWhenFinished = true
      this.actions[clip.name] = action
    }
    // The graph's Idle transition (m_flDurationSeconds = 0.2): when a
    // one-shot clip (reload/shoot/draw) finishes, crossfade back into idle
    // over 0.2 s instead of freezing on the held final pose.
    this.mixer.addEventListener('finished', (e: { action?: THREE.AnimationAction }) => {
      const done = e.action?.getClip().name
      if (done && done !== 'idle') this.play('idle')
    })
    gltfScene.traverse(o => { if (o.name === (config.silencerBone ?? 'silencer')) this.silencer = o })
    // Capture the IK chain's authored pose before any mixer.update (see
    // applyHandIK).
    captureIKChainRest(gltfScene)
    // Full FP rigs ship an idle clip (hands breathe); play it so the
    // viewmodel isn't a frozen pose between shots.
    this.actions['idle']?.reset().play()
  }

  static async load(config: WeaponViewmodelConfig): Promise<WeaponViewmodel | null> {
    try {
      const loader = new GLTFLoader()
      // Compressed viewmodels (meshopt + webp via gltf-transform) need the
      // meshopt decoder registered on every load.
      loader.setMeshoptDecoder(MeshoptDecoder)
      const gltf = await loader.loadAsync(`/models/${config.file}`)
      return new WeaponViewmodel(config, gltf.scene, gltf.animations)
    } catch (e) {
      console.warn(`viewmodel: ${config.label} model failed to load`, e)
      return null
    }
  }

  /** Attach to the POV camera (camera must be part of the scene graph). */
  attach(camera: THREE.Camera) {
    if (this.group.parent !== camera) camera.add(this.group)
  }

  /** Re-apply the live transform (in-app WEAPON POV sliders). */
  applyTransform() {
    this.group.scale.setScalar(viewmodelRuntime.scale)
    this.group.position.copy(viewmodelRuntime.position)
    this.group.rotation.copy(viewmodelRuntime.rotation)
  }

  /** Feed the followed player's shots/reloads (sorted by t). */
  setEvents(events: VmEvent[]) {
    this.queue = events
    this.queueIdx = 0
    this.lastT = -1
  }

  /** Per-frame drive: fires events crossing t, then advances animations. */
  update(t: number, dt: number, visible: boolean, side: 'CT' | 'T' | undefined) {
    if (!visible) {
      if (this.group.visible) {
        this.group.visible = false
        for (const a of Object.values(this.actions)) a.stop()
      }
      return
    }
    this.group.visible = true
    this.setTeam(side)
    if (t < this.lastT) this.queueIdx = 0 // seeked backwards / round change
    while (this.queueIdx < this.queue.length && this.queue[this.queueIdx].t <= t) {
      const ev = this.queue[this.queueIdx++]
      if (ev.kind === 'shot') {
        const anims = this.config.anims ?? {}
        const name = ev.silenced ? (anims.shootSilenced ?? 'shoot') : (anims.shootUnsilenced ?? 'shoot_unsilenced')
        this.play(name)

        if (this.silencer) this.silencer.visible = !!ev.silenced
      } else if (ev.kind === 'reload') {
        const a = this.actions[this.config.anims?.reload ?? 'reload']
        this.play(this.config.anims?.reload ?? 'reload')
      }
    }
    this.mixer.update(dt)
    // The game's own layer: IK-solve the arms onto the weapon grips
    // (viewmodel.vnmgraph RightHandIK/LeftHandIK). Left IK is disabled while
    // the reload clip plays so the left hand can do the mag work (the game
    // fires WPN_DISABLE_LEFT_HAND_IK when the mag ejects).
    const reloadName = this.config.anims?.reload ?? 'reload'
    const reloading = this.actions[reloadName]?.isRunning() ?? false
    applyHandIK(this.root, !reloading, this.mixer)
    this.lastT = t
  }

  /** Play the draw/deploy clip: the game replays Deploy whenever the
   *  player equips the weapon (spawn, quickswitch). The animgraph's Deploy
   *  state transitions in with 0 s — instant. */
  drawOnce() {
    if (this.actions['draw']) this.play('draw')
    else this.play('idle') // no draw clip in this model: at least un-freeze
  }

  /** Show the arm set matching the followed player's side: the pack ships
   *  both the T arms (bare arm + fingerless gloves, 'weapon_arms') and the
   *  CT arms (SAS bare arm + hardknuckle gloves + sleeve, prefixed 'ct_').
   *  Weapon meshes stay visible either way. */
  setTeam(side: 'CT' | 'T' | undefined) {
    const ct = side === 'CT'
    this.group.traverse(o => {
      const name = o.name || ''
      if (/^ct_/.test(name)) o.visible = ct
      else if (/weapon_arms/.test(name) && (o as THREE.Mesh).isMesh) o.visible = !ct
    })
  }

  private play(name: string) {
    const a = this.actions[name]
    if (!a) return
    // Transition durations straight from the game's animgraphs
    // (viewmodel_gun.vnmgraph+*.vnmgraph, CNmGraphDocGlobalTransitionNode
    // m_flDurationSeconds + m_blendWeightEasing "Linear"): into Reload
    // 0.2 s, back into Idle 0.2 s, into Attack 0.2 s, into Actions
    // (silencer/inspect) 0.1 s, Inspect 0.3 s, Deploy 0.0 (instant).
    const TRANSITION_IN: Record<string, number> = {
      reload: 0.2, reload_silent: 0.2,
      idle: 0.2, shoot: 0.2, shoot1: 0.2, shoot2: 0.2, shoot3: 0.2,
      inspect: 0.3, draw: 0,
    }
    const dur = TRANSITION_IN[name] ?? 0.2
    for (const other of Object.values(this.actions)) if (other !== a && other.isRunning()) other.fadeOut(dur)
    a.reset()
    if (dur > 0) a.fadeIn(dur)
    a.play()
  }

  dispose(camera: THREE.Camera) {
    camera.remove(this.group)
    this.group.traverse(o => {
      const mesh = o as THREE.SkinnedMesh
      if (mesh.isSkinnedMesh || (mesh as THREE.Mesh).isMesh) {
        mesh.geometry?.dispose()
        const m = mesh.material as THREE.Material | THREE.Material[]
        if (Array.isArray(m)) m.forEach(x => x.dispose())
        else m?.dispose()
      }
    })
  }
}

/**
 * Owns one loaded viewmodel per weapon label, shows exactly the one the
 * followed player is holding, and rebuilds its event queue whenever the
 * round/followed player/weapon changes. App.tsx calls update() once per
 * frame — everything else is internal.
 */
export class ViewmodelManager {
  private loaded = new Map<string, Promise<WeaponViewmodel | null>>()
  private camera: THREE.Camera | null = null
  private lastKey = ''
  private lastWeapon: string | null = null
  private preloading = false

  /* ensure() runs from update() on first use of a weapon; preloadAll()
   * below warms the SAME cache at startup so playback never stalls. */

  private ensure(config: WeaponViewmodelConfig): Promise<WeaponViewmodel | null> {
    let p = this.loaded.get(config.label)
    if (!p) {
      p = WeaponViewmodel.load(config).then(vm => {
        if (vm && this.camera) vm.attach(this.camera)
        return vm
      })
      this.loaded.set(config.label, p)
    }
    return p
  }

  /** Eagerly load every registered weapon behind the startup loading
   * screen (each GLB now carries both arm sets, ~10-20 MB). Loads a few in
   * parallel and reports (done, total). Runs once per app launch; the
   * per-weapon cache is shared with ensure(), so demo playback hits only
   * cache hits afterwards. */
  async preloadAll(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (this.preloading) return
    this.preloading = true
    const configs = Object.values(WEAPON_VIEWMODELS)
    const total = configs.length
    let done = 0
    let next = 0
    const CONCURRENCY = 4
    const worker = async () => {
      while (next < configs.length) {
        const config = configs[next++]!
        try { await this.ensure(config) } catch { /* load() logs its own errors */ }
        done++
        onProgress?.(done, total)
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))
  }

  /** Collect the followed player's events for this weapon from the round. */
  private static events(round: Round | undefined, followId: string, config: WeaponViewmodelConfig): VmEvent[] {
    if (!round || !followId) return []
    const out: VmEvent[] = []
    for (const e of round.events) {
      const steamId = (e as { steamId?: string }).steamId
      if (steamId !== followId) continue
      if (e.type === 'shot') {
        const shot = e as ShotEvent
        if (shot.weapon !== config.label) continue
        // Raw item name distinguishes silenced ('..._silencer') from the
        // loud variant ('weapon_usp' etc.). Defaults to silenced — every
        // CS2 pistol/rifle spawns with its silencer attached.
        const silenced = config.unsilencedRaw ? (shot.item ? shot.item.includes('silencer') : true) : true
        out.push({ t: shot.t, kind: 'shot', silenced })
      } else if (e.type === 'reload' && e.weapon === config.label) {
        out.push({ t: e.t, kind: 'reload' })
      }
    }
    out.sort((a, b) => a.t - b.t)
    return out
  }

  async update(t: number, dt: number, opts: { mode: string; weapon: string | undefined; alive: boolean; round: Round | undefined; followId: string; side?: 'CT' | 'T' }) {
    const config = opts.mode === 'pov' && opts.alive && opts.weapon ? WEAPON_VIEWMODELS[opts.weapon] : undefined
    // Hide every other viewmodel first.
    for (const [label, p] of this.loaded) {
      if (label === config?.label) continue
      const vm = await p
      vm?.update(t, dt, false, opts.side)
    }
    if (!config) return
    const vm = await this.ensure(config)
    if (!vm) return
    // Rebuild the queue when the round / followed player / weapon changes.
    const key = `${opts.round?.number ?? -1}|${opts.followId}|${config.label}`
    if (key !== this.lastKey) {
      this.lastKey = key
      vm.setEvents(ViewmodelManager.events(opts.round, opts.followId, config))
      // The game re-deploys (draw animation) on spawn and every weapon
      // switch — the viewmodel currently just pops in at the idle pose.
      vm.drawOnce()
    }
    vm.update(t, dt, true, opts.side)
  }

  attach(camera: THREE.Camera) {
    this.camera = camera
  }

  /** Push the live transform to every loaded viewmodel. */
  applyTransform() {
    for (const p of this.loaded.values()) void p.then(vm => vm?.applyTransform())
  }

  dispose(camera: THREE.Camera) {
    for (const p of this.loaded.values()) void p.then(vm => vm?.dispose(camera))
    this.loaded.clear()
  }
}
