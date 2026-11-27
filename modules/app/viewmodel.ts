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
import { loadArmsModel, bindWeaponToArms, setArmsTeam, applyHandIK, captureIKChainRest, glbBytes, makeGltfLoader, VIEWMODEL_LAYER, type ArmsModel } from './viewmodelArms'
export { applyHandIK, captureIKChainRest }
import type { GrenadeKind, Round, ShotEvent } from './schema'
import { vmLog, vmLogStart, installVmLogGlobals } from './vmLog'

installVmLogGlobals()

// Meters (the models' native space) to CS units. The player capsule stands
// ~58 units for a ~1.83 m person, so 1 m ≈ 31.6 units. Placement is tuned
// by eye against the recorded-aim framing (gun low-right, barrel forward).
// Exported so the dev harnesses (/vmcycle.html) tune the same numbers that
// ship in the app.
// The packed FP viewmodels carry the WHOLE rig (arms + weapon) authored
// relative to the player's eye: rig origin = eye, rig forward = +z (which
// the Y=PI rotation maps onto the camera's -z). Units are meters, so the
// scale is the plain m->CS-units factor (~31.6).
export const VIEWMODEL_TRANSFORM = {
  // Dual-pass system (App renders the viewmodel with its own camera):
  // the rig scale is the plain meters->CS-units factor and the position is
  // the calibrated camera-space offset (x right, y down), matched against
  // the game reference screenshots (USP + HE + AK47 harness comparisons).
  scale: 35.1,
  position: new THREE.Vector3(2.0, -2.4, 0),
  rotation: new THREE.Euler(0, Math.PI, 0),
}
/** Vertical FOV of the dedicated viewmodel camera (the second render pass). */
export const VIEWMODEL_CAMERA_FOV = 54
/** Scene layer the viewmodel meshes live on (the world stays on layer 0). */
export { VIEWMODEL_LAYER }
const { SCALE, POSITION, ROTATION } = { SCALE: VIEWMODEL_TRANSFORM.scale, POSITION: VIEWMODEL_TRANSFORM.position, ROTATION: VIEWMODEL_TRANSFORM.rotation }
const swayVec = new THREE.Vector3()
// Per-weapon whole-rig offset (the active weapon's config.posShiftZ) — set
// on every update() and consumed wherever viewmodelRuntime.position is
// copied onto a rig root.
const rigShift = new THREE.Vector3()

// ---- hand IK (the game's own layer) ---------------------------------------
// CS2's viewmodel animgraph (animation/graphs/viewmodel/viewmodel.vnmgraph,
// nodes 'RightHandIK'/'LeftHandIK') animates the weapon and then re-solves
// each arm with two-bone IK so hand_R/hand_L land on the wpnHand_R/wpnHand_L
// grip markers, which ride the weapon chain. The decompiled clips carry the
// FK arm keys as a base only — without this IK the arms ignore the weapon's
// motion during reloads/draws (gun swings up, arms stay planted).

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
  /** Per-side model variant. The parser reports both default knives as
   *  "Faca" (item defs 42/59); the T model is the file above and the CT
   *  model swaps in when the followed player is CT. */
  sideFiles?: { CT?: string }
  /** Whole-rig forward shift in CS units (negative = away from the eye).
   *  Some weapon rigs (Zeus taser) are authored with their model at the rig
   *  origin, straddling the camera; this pushes arms + weapon away together
   *  so the hands stay on the model. */
  posShiftZ?: number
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
  // The taser's own clip rig holds its model at the origin (straddling the
  // eye) — push the whole rig back so the box sits in front of the hands.
  'Zeus x27': { label: 'Zeus x27', file: 'taser.glb', posShiftZ: -4 },

  // Grenades / equipment (the parser's labels: 'HE', 'Smoke', 'Flash',
  // 'Molotov', 'Decoy', 'C4'). Clips: per-grenade draw / held idle /
  // lookat01-02 inspects (+ C4's plant clip baked under its own name).
  // The CT incendiary is a different model — swapped by side like the
  // knives' default_t/default_ct pair.
  'HE': { label: 'HE', file: 'hegrenade.glb' },
  'Smoke': { label: 'Smoke', file: 'smokegrenade.glb' },
  'Flash': { label: 'Flash', file: 'flashbang.glb' },
  'Molotov': { label: 'Molotov', file: 'molotov.glb', sideFiles: { CT: 'incendiary.glb' } },
  'Decoy': { label: 'Decoy', file: 'decoy.glb' },
  'C4': { label: 'C4', file: 'c4.glb' },

  // Knives (assets/models/knife_*.glb — the CS2 export's per-knife FP rigs,
  // same shared-arms rebind as the guns). Every knife packs draw / held
  // idle / inventory_inspect; there are no reload or fire clips (knives
  // have neither, and demos record no knife-swing event).
  'Faca': { label: 'Faca', file: 'knife_default_t.glb', sideFiles: { CT: 'knife_default_ct.glb' } },
  'Bayonet Knife': { label: 'Bayonet Knife', file: 'knife_bayonet.glb' },
  'Bowie Knife': { label: 'Bowie Knife', file: 'knife_bowie.glb' },
  'Butterfly Knife': { label: 'Butterfly Knife', file: 'knife_butterfly.glb' },
  'Classic Knife': { label: 'Classic Knife', file: 'knife_css.glb' },
  'Falchion Knife': { label: 'Falchion Knife', file: 'knife_falchion.glb' },
  'Flip Knife': { label: 'Flip Knife', file: 'knife_flip.glb' },
  'Gut Knife': { label: 'Gut Knife', file: 'knife_gut.glb' },
  'Huntsman Knife': { label: 'Huntsman Knife', file: 'knife_tactical.glb' },
  'Karambit': { label: 'Karambit', file: 'knife_karambit.glb' },
  'Kukri Knife': { label: 'Kukri Knife', file: 'knife_kukri.glb' },
  'M9 Bayonet': { label: 'M9 Bayonet', file: 'knife_m9.glb' },
  'Navaja Knife': { label: 'Navaja Knife', file: 'knife_navaja.glb' },
  'Nomad Knife': { label: 'Nomad Knife', file: 'knife_canis.glb' },
  'Paracord Knife': { label: 'Paracord Knife', file: 'knife_cord.glb' },
  'Shadow Daggers': { label: 'Shadow Daggers', file: 'knife_push.glb' },
  'Skeleton Knife': { label: 'Skeleton Knife', file: 'knife_skeleton.glb' },
  'Stiletto Knife': { label: 'Stiletto Knife', file: 'knife_stiletto.glb' },
  'Survival Knife': { label: 'Survival Knife', file: 'knife_outdoor.glb' },
  'Talon Knife': { label: 'Talon Knife', file: 'knife_talon.glb' },
  'Ursus Knife': { label: 'Ursus Knife', file: 'knife_ursus.glb' },
}

/** Every knife label (the parser's per-knife names) — used by the demo
 *  audio to fall back to the knife equip sounds. */
export const KNIFE_LABELS = Object.values(WEAPON_VIEWMODELS)
  .filter(c => c.file.startsWith('knife_'))
  .map(c => c.label)


/** Grenade viewmodel label -> GrenadePath.kind. */
const GRENADE_PATH_KIND: Record<string, GrenadeKind> = { HE: 'he', Smoke: 'smoke', Flash: 'flash', Molotov: 'fire', Decoy: 'decoy' }
/** Start the throw swing this long before the release so the clip's
 *  hand-open (roughly mid-clip; the clip is 0.767 s) lands on t0. */
const THROW_LEAD = 0.4

type VmEvent = { t: number; kind: 'shot' | 'reload' | 'inspect' | 'plant' | 'planted' | 'throw'; silenced?: boolean; raw?: string
  /** For 'throw': the actual release time (path.points[0].t). The event fires
   *  THROW_LEAD earlier so the swing lands its hand-open on the release. */
  releaseT?: number }

export class WeaponViewmodel {
  group = new THREE.Group()
  private mixer: THREE.AnimationMixer
  private actions: Record<string, THREE.AnimationAction> = {}
  private silencer: THREE.Object3D | null = null
  private root: THREE.Object3D
  private ikRoot: THREE.Object3D
  private arms: ArmsModel | null
  private queue: VmEvent[] = []
  private queueIdx = 0
  private lastT = -1
  private lastReloadFlag = false
  /** The weapon's own body mesh(es) (grenades: 'weapon_<kind>.body'). */
  private bodyMeshes: THREE.Mesh[] = []
  /** Release time of the throw currently in progress (null = none). */
  private throwReleaseT: number | null = null
  /** Weapon meshes that live in the shared arms tree after the rebind —
   *  hidden/shown with the viewmodel (group visibility does NOT cover them). */
  private sharedHolders: THREE.Mesh[] = []

  private constructor(private config: WeaponViewmodelConfig, gltfScene: THREE.Object3D, animations: THREE.AnimationClip[], arms: ArmsModel | null) {
    this.root = gltfScene
    this.group.add(gltfScene)
    // Viewmodels are always in front of the camera: never frustum-cull them.
    // SkinnedMesh bounding spheres get computed from a transient skinned pose
    // and cached, which could otherwise cull the mesh for good (invisible
    // grenade after a few weapon switches).
    this.group.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).frustumCulled = false
      o.layers.set(VIEWMODEL_LAYER)
    })
    this.group.layers.set(VIEWMODEL_LAYER)
    // The grenade body (split-file GLBs carry exactly one weapon mesh,
    // 'weapon_<kind>.body'). Hidden at the throw's release — the game hands
    // the grenade over to the world model there; the arms keep going
    // through the follow-through with an empty hand.
    this.group.traverse((o) => {
      const m = o as THREE.Mesh
      if (m.isMesh && !/arms|glove|sleeve/i.test(m.name)) this.bodyMeshes.push(m)
    })
    this.group.scale.setScalar(viewmodelRuntime.scale)
    this.group.position.copy(viewmodelRuntime.position).add(rigShift.set(0, 0, this.config.posShiftZ ?? 0))
    this.group.rotation.copy(viewmodelRuntime.rotation)
    this.group.visible = false
    if (arms) {
      this.arms = arms
      // Split-file scheme: this GLB carries only the weapon meshes + clips;
      // re-bind them onto the shared arms skeleton. ONE mixer rooted at the
      // arms root then drives arm bones AND weapon nodes (every clip track
      // resolves under it after the weapon's duplicate bones are stripped).
      this.sharedHolders = bindWeaponToArms(gltfScene, arms)
      for (const h of this.sharedHolders) h.frustumCulled = false
      this.mixer = new THREE.AnimationMixer(arms.root)
      this.ikRoot = arms.root
      // The arms root carries the runtime transform too (it is the rig the
      // hands ride); keep it in sync with this group's.
      arms.root.scale.copy(this.group.scale)
      arms.root.position.copy(this.group.position)
      arms.root.rotation.copy(this.group.rotation)
    } else {
      this.arms = null
      // Legacy fallback (full GLBs with their own skeleton).
      this.mixer = new THREE.AnimationMixer(gltfScene)
      this.ikRoot = gltfScene
    }
    for (const clip of animations) {
      // One-shot clips: three.js defaults to LoopRepeat, which made the
      // shoot animation cycle forever (slide moving with no shots) and
      // drowned out the reload.
      const action = this.mixer.clipAction(clip)
      if (clip.name === 'idle') {
        // Idle is a HELD pose, not a one-shot: it must stay "running" forever.
        // As LoopOnce it finished immediately, paused itself (clampWhenFinished)
        // and reported isRunning()=false every frame — the IK layer then saw no
        // running clip, reset the arm chain to the rest pose EVERY frame and the
        // hands never stayed on the grips (run.log: AT-GRIP at boot, then gaps
        // growing 0.2 -> 4.0 with "idle was NOT running" every frame).
        action.setLoop(THREE.LoopRepeat, Infinity)
      } else {
        // One-shot clips: three.js defaults to LoopRepeat, which made the
        // shoot animation cycle forever (slide moving with no shots) and
        // drowned out the reload.
        action.setLoop(THREE.LoopOnce, 1)
        // Hold the final pose when the clip ends so the next action can
        // crossfade FROM it instead of snapping back to the rest pose.
        action.clampWhenFinished = true
      }
      this.actions[clip.name] = action
    }
    // The graph's Idle transition (m_flDurationSeconds = 0.2): when a
    // one-shot clip (reload/shoot/draw) finishes, crossfade back into idle
    // over 0.2 s instead of freezing on the held final pose.
    this.mixer.addEventListener('finished', (e: { action?: THREE.AnimationAction }) => {
      const done = e.action?.getClip().name
      if (done && done !== 'idle') {
        vmLog('finish', `${this.config.label}: ${done} -> crossfade back to Idle`)
        // Transition back into the held Idle with the graph's blend time
        // (Reload→Idle 0.2, Attack→Idle 0.2, Inspect→Idle 0.3, others 0.2).
        // With exclusive states the idle faded OUT when this clip took over,
        // so it re-enters here.
        const back = done.startsWith('reload') ? 0.2
          : done.startsWith('shoot') ? 0.2
          : done.includes('inspect') ? 0.3 : 0.2
        e.action!.fadeOut(back)
        const idleA = this.actions['idle']
        if (idleA) {
          idleA.reset()
          if (back > 0) idleA.fadeIn(back)
          idleA.play()
        }
      }
    })
    gltfScene.traverse(o => { if (o.name === (config.silencerBone ?? 'silencer')) this.silencer = o })
    if (!arms) {
      // Legacy: capture the IK chain's authored pose before any mixer.update.
      captureIKChainRest(gltfScene)
    }
    // Full FP rigs ship an idle clip (hands breathe); play it so the
    // viewmodel isn't a frozen pose between shots.
    this.actions['idle']?.reset().play()
  }

  static async load(config: WeaponViewmodelConfig, arms: ArmsModel | null): Promise<WeaponViewmodel | null> {
    try {
      const loader = makeGltfLoader()
      const cached = glbBytes.get(config.file)
      const gltf = cached
        ? await new Promise<{ scene: THREE.Object3D; animations: THREE.AnimationClip[] }>((res, rej) =>
            loader.parse(cached, '', g => res(g as never), rej))
        : await loader.loadAsync(`/models/${config.file}`)
      return new WeaponViewmodel(config, gltf.scene, gltf.animations, arms)
    } catch (e) {
      vmLog('load-fail', `${config.label}: ${(e as Error)?.message ?? e}`)
      console.warn(`viewmodel: ${config.label} model failed to load`, e)
      return null
    }
  }

  /** Weapon meshes tracked in the shared arms skeleton (ghost-guard input). */
  get holderMeshes(): THREE.Mesh[] { return this.sharedHolders }
  get label(): string { return this.config.label }

  /** Attach to the POV camera (camera must be part of the scene graph). */
  attach(camera: THREE.Camera) {
    if (this.group.parent !== camera) camera.add(this.group)
  }

  /** Re-apply the live transform (in-app WEAPON POV sliders). */
  applyTransform() {
    this.group.scale.setScalar(viewmodelRuntime.scale)
    this.group.position.copy(viewmodelRuntime.position).add(rigShift.set(0, 0, this.config.posShiftZ ?? 0))
    this.group.rotation.copy(viewmodelRuntime.rotation)
  }

  /** Feed the followed player's shots/reloads (sorted by t). */
  setEvents(events: VmEvent[], nowT = -Infinity) {
    this.queue = events
    // Start AFTER the current time: rebuilding the queue used to restart from
    // round start and replay historical events — switching knife->USP fired
    // the stale reload the player had done BEFORE the switch over the fresh
    // deploy ("why is it reloading again, he already has 12/1").
    this.queueIdx = events.findIndex(e => e.t > nowT)
    if (this.queueIdx < 0) this.queueIdx = events.length
    this.lastT = -1
  }

  /** Per-frame drive: fires events crossing t, then advances animations. */
  update(t: number, dt: number, visible: boolean, side: 'CT' | 'T' | undefined) {
    if (!visible) {
      if (this.group.visible) {
        this.group.visible = false
        for (const a of Object.values(this.actions)) a.stop()
        for (const h of this.sharedHolders) h.visible = false
        this.throwReleaseT = null
        vmLog('hide', `${this.config.label}: hidden, all actions stopped`)
      }
      return
    }
    if (!this.group.visible) {
      vmLog('show', `${this.config.label}: shown again`)
      for (const h of this.sharedHolders) h.visible = true
      for (const m of this.bodyMeshes) m.visible = true
      this.throwReleaseT = null
    }
    this.group.visible = true
    this.setTeam(side)
    // The held Idle is the base layer. Hiding the viewmodel (weapon switch,
    // round change) stops every action — bring the idle back before
    // anything else plays, or the hands are left without a home pose.
    const idleA = this.actions['idle']
    const oneShotRunning = Object.entries(this.actions).some(([k, a]) => k !== 'idle' && a.isRunning())
    if (idleA && !idleA.isRunning() && !oneShotRunning) { idleA.reset().play(); vmLog('idle', `${this.config.label}: held idle was NOT running — restored`) }
    // FP steadiness layer: the graph's Idle is a held pose; the game layers
    // a subtle procedural breathing/sway on top of it. Tiny additive offset
    // (~millimetres at viewmodel scale), demo-time driven so it freezes
    // with the demo.
    const amp = viewmodelRuntime.scale * 0.0035
    const ph = t * 1.05
    swayVec.set(Math.sin(ph) * amp, Math.sin(ph * 0.53 + 1.7) * amp * 0.6, Math.sin(ph * 0.23 + 0.4) * amp * 0.3)
    rigShift.set(0, 0, this.config.posShiftZ ?? 0)
    this.group.position.copy(viewmodelRuntime.position).add(rigShift).add(swayVec)
    this.group.scale.setScalar(viewmodelRuntime.scale)
    this.group.rotation.copy(viewmodelRuntime.rotation)
    if (this.arms) {
      this.arms.root.position.copy(viewmodelRuntime.position).add(rigShift).add(swayVec)
      this.arms.root.scale.setScalar(viewmodelRuntime.scale)
      this.arms.root.rotation.copy(viewmodelRuntime.rotation)
    }
    if (t < this.lastT) this.queueIdx = this.queue.findIndex(e => e.t > t) // seeked backwards: play events from here forward
    while (this.queueIdx < this.queue.length && this.queue[this.queueIdx].t <= t) {
      const ev = this.queue[this.queueIdx++]
      if (ev.kind === 'shot') {
        const anims = this.config.anims ?? {}
        const name = ev.silenced ? (anims.shootSilenced ?? 'shoot') : (anims.shootUnsilenced ?? 'shoot_unsilenced')
        vmLog('event', `${this.config.label}: shot @t=${ev.t.toFixed(2)} (${ev.silenced ? 'silenced' : 'loud'})`)
        this.playState(name)

        if (this.silencer) this.silencer.visible = !!ev.silenced
      } else if (ev.kind === 'reload') {
        const a = this.actions[this.config.anims?.reload ?? 'reload']
        vmLog('event', `${this.config.label}: reload @t=${ev.t.toFixed(2)}`)
        this.playState(this.config.anims?.reload ?? 'reload')
      } else if (ev.kind === 'inspect') {
        vmLog('event', `${this.config.label}: inspect @t=${ev.t.toFixed(2)}`)
        this.playState('inventory_inspect')
      } else if (ev.kind === 'plant') {
        vmLog('event', `${this.config.label}: plant @t=${ev.t.toFixed(2)}`)
        this.playState('plant_c4')
      } else if (ev.kind === 'planted') {
        vmLog('event', `${this.config.label}: bomb planted @t=${ev.t.toFixed(2)}`)
        this.playState('planted')
      } else if (ev.kind === 'throw') {
        const name = Object.keys(this.actions).find(k => k.startsWith('throw_overhand'))
        vmLog('event', `${this.config.label}: throw @t=${ev.t.toFixed(2)} (release ${ev.releaseT?.toFixed(2)}) -> ${name ?? 'MISSING'}`)
        if (name) {
          // Fresh grenade in hand for the wind-up (a previous throw left the
          // body hidden; the demo's weapon label can lag behind the throw).
          for (const m of this.bodyMeshes) m.visible = true
          this.throwReleaseT = ev.releaseT ?? ev.t + THROW_LEAD
          this.playState(name)
        }
      }
    }
    if (this.throwReleaseT != null) {
      if (t >= this.throwReleaseT) {
        for (const m of this.bodyMeshes) m.visible = false
      }
      const throwName = Object.keys(this.actions).find(k => k.startsWith('throw_overhand'))
      const running = throwName ? (this.actions[throwName]?.isRunning() ?? false) : false
      if (!running) {
        // Clip done: the hands stay empty until the demo's weapon label
        // switches (the game auto-deploys the next weapon) or a new throw
        // starts. Leave the grenade hidden.
        this.throwReleaseT = null
      }
    }
    this.mixer.update(dt)
    // The game's own layer: IK-solve the arms onto the weapon grips
    // (viewmodel.vnmgraph RightHandIK/LeftHandIK). Left IK is disabled while
    // the reload clip plays so the left hand can do the mag work (the game
    // fires WPN_DISABLE_LEFT_HAND_IK when the mag ejects).
    const reloadName = this.config.anims?.reload ?? 'reload'
    const reloading = this.actions[reloadName]?.isRunning() ?? false
    if (reloading !== this.lastReloadFlag) {
      vmLog('ik', `${this.config.label}: left-hand IK ${reloading ? 'DISABLED (reload clip running)' : 're-enabled'}`)
      this.lastReloadFlag = reloading
    }
    applyHandIK(this.ikRoot, !reloading, this.mixer, dt)
    this.lastT = t
  }

  /** Play the draw/deploy clip: the game replays Deploy whenever the
   *  player equips the weapon (spawn, quickswitch). The animgraph's Deploy
   *  state transitions in with 0 s — instant. */
  /** Instantly invisible (before the first managed update can show us). A
   *  weapon that loads while another is active must not flash in the arms
   *  skeleton for the frames its hide is pending. */
  setHidden() {
    this.group.visible = false
    for (const h of this.sharedHolders) h.visible = false
  }

  drawOnce() {
    if (this.actions['draw']) this.playState('draw')
    // no draw clip in this model: the held idle is already running, so the
    // pose simply stays (the graph's Deploy leads straight into Idle).
  }

  /** Show the arm set matching the followed player's side. With the split
   *  files the arm meshes live in the shared arms model; legacy full GLBs
   *  carry them inside this group. */
  setTeam(side: 'CT' | 'T' | undefined) {
    if (this.arms) setArmsTeam(side)
    else {
      const ct = side === 'CT'
      this.group.traverse(o => {
        const name = o.name || ''
        if (/^ct_/.test(name)) o.visible = ct
        else if (/weapon_arms/.test(name) && (o as THREE.Mesh).isMesh) o.visible = !ct
      })
    }
  }

  /** The animgraph's Idle is the HOME state: the idle action is played once
   *  at spawn (a held pose — the exported idle sequences are a single
   *  keyframe, which is exactly what the graph holds) and NEVER stops.
   *  Fire/Reload/Inspect/Equip are one-shot states that blend IN over it
   *  with the graph's transition times and fade back OUT on finish — so the
   *  hands are always on the gun whenever nothing else is playing.
   *  Transition durations straight from the game's animgraphs
   *  (viewmodel_gun.vnmgraph+*.vnmgraph, CNmGraphDocGlobalTransitionNode
   *  m_flDurationSeconds + m_blendWeightEasing "Linear"): into Reload
   *  0.2 s, into Attack 0.2 s, into Actions (silencer/inspect) 0.1 s,
   *  Inspect 0.3 s, Deploy 0.0 (instant). */
  private static readonly TRANSITION_IN: Record<string, number> = {
    reload: 0.2, reload_silent: 0.2,
    idle: 0.2, shoot: 0.2, shoot1: 0.2, shoot2: 0.2, shoot3: 0.2,
    inspect: 0.3, draw: 0,
    // The actual clip name the inspect state plays (every weapon packs
    // 'inventory_inspect'; the AK/deagle lookat variants are not wired yet).
    inventory_inspect: 0.3,
  }
  private playState(name: string) {
    const a = this.actions[name]
    if (!a) { vmLog('state', `${this.config.label}: clip "${name}" MISSING`); return }
    const dur = WeaponViewmodel.TRANSITION_IN[name] ?? 0.2
    // Graph states are EXCLUSIVE (as the original play() had it): taking a
    // one-shot state crossfades the held Idle — and any other one-shot — OUT
    // with the same duration. Keeping Idle running underneath made the mixer
    // average two different gun/hand placements (floating gun, half-way
    // hands — the screenshots).
    const interrupted: string[] = []
    for (const other of Object.values(this.actions)) {
      if (other === a) continue
      if (other.isRunning()) { other.fadeOut(dur); interrupted.push(other.getClip().name) }
    }
    vmLog('state', `${this.config.label}: -> ${name} (in ${dur}s, crossfade out ${interrupted.join('+') || '-'})`)
    // Rapid fire re-triggers the attack state instantly (the graph has no
    // attack→attack blend — blending a restarting clip against the running
    // one left the hands at the rest pose while the gun recoiled).
    const wasRunning = a.isRunning()
    a.reset()
    if (dur > 0 && !wasRunning) a.fadeIn(dur)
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
vmLogStart()

export class ViewmodelManager {
  private loaded = new Map<string, Promise<WeaponViewmodel | null>>()
  private camera: THREE.Camera | null = null
  private lastKey = ''
  private lastWeapon: string | null = null
  private preloading = false
  private arms: ArmsModel | null = null
  private armsAttached = false

  /* ensure() warms the shared arms model first, then loads the weapon.
   * preloadAll() runs the same path at startup behind the loading screen. */

  private async ensureArms(): Promise<ArmsModel | null> {
    const arms = await loadArmsModel()
    // Snapshot the arms model's OWN meshes (gloves, sleeves, both arm sets)
    // BEFORE any weapon is bound into the skeleton. Taken at the first sweep
    // instead, the snapshot ran AFTER the splash warmup had already bound all
    // five priority weapons — every weapon holder landed on the exempt list
    // and the ghost guard exempted the very mesh it was meant to catch.
    if (arms && !this.armsOwnMeshes) {
      this.armsOwnMeshes = new Set()
      arms.root.traverse(o => { if ((o as THREE.Mesh).isMesh) this.armsOwnMeshes!.add(o as THREE.Mesh) })
      vmLog('ghost', `arms-own mesh snapshot: ${this.armsOwnMeshes.size} meshes (pre-bind)`)
    }
    if (arms && !this.armsAttached && this.camera) {
      // The arms ride the camera exactly like the weapon groups; apply the
      // same runtime transform (applyTransform keeps them in sync).
      this.camera.add(arms.root)
      arms.root.scale.setScalar(viewmodelRuntime.scale)
      arms.root.position.copy(viewmodelRuntime.position).add(rigShift.set(0, 0, this.lastWeapon ? WEAPON_VIEWMODELS[this.lastWeapon]?.posShiftZ ?? 0 : 0))
      arms.root.rotation.copy(viewmodelRuntime.rotation)
      this.armsAttached = true
    }
    this.arms = arms
    return arms
  }

  private ensure(config: WeaponViewmodelConfig, side?: 'CT' | 'T'): Promise<WeaponViewmodel | null> {
    // Side-aware variants ("Faca" T/CT default knives) cache under
    // label@file so both models can coexist pre-warmed and the hide loop
    // can still address each instance by its key.
    const file = side === 'CT' && config.sideFiles?.CT ? config.sideFiles.CT : config.file
    const key = file === config.file ? config.label : `${config.label}@${file}`
    let p = this.loaded.get(key)
    if (!p) {
      p = this.ensureArms().then(arms => {
        // Load the SIDE-AWARE file: WeaponViewmodel keys its state machine on
        // the label, but the GLB must be the per-side model.
        const effConfig = file === config.file ? config : { ...config, file }
        return WeaponViewmodel.load(effConfig, arms)
      }).then(vm => {
        if (vm && this.camera) {
          vm.attach(this.camera)
          vm.setHidden()
        }
        return vm
      }).catch(e => {
        // A rejected load promise used to poison everything that awaited it:
        // the per-frame hide loop aborted (later weapons never hidden), the
        // warmup chain died (remaining weapons never built) and the failed
        // load's side effects (meshes already re-parented into the shared
        // arms skeleton) stayed visible with no viewmodel tracking them —
        // the ghost AK-47. Log it, drop the promise so a retry is possible.
        vmLog('load', `${config.label}: load FAILED: ${e instanceof Error ? e.message : String(e)}`)
        this.loaded.delete(key)
        return null
      })
      this.loaded.set(key, p)
    }
    return p
  }

  /** Eagerly fetch every weapon GLB behind the startup loading screen.
   *  Downloads bytes only (construction is lazy in ensure()): instantiating
   *  all 35 skinned models at once decoded gigabytes of texture data and
   *  crashed the tab. Fetching is fast, so the screen shows real progress
   *  and the first weapon switch afterwards costs one in-memory parse,
   *  not a network round trip. */
  /** After the byte-only preload, construct the actual viewmodels (GLB parse,
   *  skeleton, mixer, KTX2 texture upload) one at a time in the background,
   *  yielding between each so playback frames keep rendering. By the time a
   *  player switches to a weapon it is already built — no first-use hitch.
   *  (Eager construction used to OOM the tab in the pre-KTX2 era when every
   *  weapon carried full arm sets and RGBA textures; with per-weapon GLBs and
   *  GPU-compressed textures the footprint is modest.) */
  /**
   * Construct actual viewmodels ahead of first use so playback never hitches.
   * On low-RAM machines (8 GB, where the demo graph + GLB byte cache already
   * occupy most of the budget) building ALL 35 OOM-killed the webview, so the
   * default is the priority set only (pistols + the rifles that carry most
   * rounds); the rest are built on first use (~100-300 ms, once).
   */
  async warmupAll(onProgress?: (done: number, total: number) => void, priorityOnly = true): Promise<void> {
    const configs = Object.values(WEAPON_VIEWMODELS)
    // + the two most common grenades/equipment (HE is thrown constantly, C4
    // is carried every round by one team).
    const priority = new Set(['USP-S', 'Glock-18', 'Faca', 'AK-47', 'M4A4', 'AWP', 'HE', 'C4'])
    const selected = priorityOnly ? configs.filter(c => priority.has(c.label)) : configs
    const total = selected.length
    let done = 0
    for (const config of selected) {
      try {
        await this.ensure(config)
      } catch { /* logged in ensure(); keep warming the rest */ }
      done++
      onProgress?.(done, total)
      // Yield to the event loop: keep the render loop responsive.
      await new Promise(r => setTimeout(r, 50))
    }
  }

  async preloadAll(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (this.preloading) return
    this.preloading = true
    // Warm the shared arms model first (one decode, used by every weapon).
    await this.ensureArms()
    const configs = Object.values(WEAPON_VIEWMODELS)
    const total = configs.length
    let done = 0
    let next = 0
    const CONCURRENCY = 4
    const worker = async () => {
      while (next < configs.length) {
        const config = configs[next++]!
        try {
          if (!glbBytes.has(config.file)) {
            const buf = await fetch(`/models/${config.file}`).then(r => {
              if (!r.ok) throw new Error(String(r.status))
              return r.arrayBuffer()
            })
            glbBytes.set(config.file, buf)
          }
        } catch (e) { console.warn(`viewmodel: ${config.label} preload failed`, e) }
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
    const pathKind = GRENADE_PATH_KIND[config.label]
    if (pathKind) {
      for (const path of round.grenadePaths) {
        if (path.throwerSteamId !== followId || path.kind !== pathKind) continue
        const t0 = path.points[0]?.t
        if (t0 == null) continue
        out.push({ t: t0 - THROW_LEAD, kind: 'throw', releaseT: t0 })
      }
    }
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
      } else if (e.type === 'inspect') {
        // The parser recovers real inspect presses from the replicated
        // m_bInspectPending animgraph input on the weapon entity.
        out.push({ t: e.t, kind: 'inspect' })
      } else if (e.type === 'plant_start' && config.label === 'C4' && steamId === followId) {
        // The carrier begins planting: play the full 3-s planting clip.
        out.push({ t: e.t, kind: 'plant' })
      } else if (e.type === 'bomb_planted' && config.label === 'C4') {
        out.push({ t: e.t, kind: 'planted' })
      }
    }
    out.sort((a, b) => a.t - b.t)
    return out
  }

  async update(t: number, dt: number, opts: { mode: string; weapon: string | undefined; alive: boolean; round: Round | undefined; followId: string; side?: 'CT' | 'T' }) {
    const config = opts.mode === 'pov' && opts.alive && opts.weapon ? WEAPON_VIEWMODELS[opts.weapon] : undefined
    // Hide every other viewmodel first. NEVER await the load promises here:
    // an in-flight load (KTX2 decode, seconds) blocked the whole per-frame
    // update behind it — the freshly-switched-away weapon stayed visible for
    // as long as the SLOWEST pending load took (the AK-47 ghost window in
    // run.log: shown 23:20:33, hidden only 23:20:47 after the user had
    // already switched back). Fire-and-forget: each weapon hides itself the
    // moment its load resolves.
    // The active instance's cache key is computable synchronously ("Faca"
    // T/CT share a label but are two instances, so the comparison is by key).
    const activeFile = opts.side === 'CT' && config?.sideFiles?.CT ? config.sideFiles.CT : config?.file
    const activeKey = config && activeFile === config.file ? config.label : `${config?.label}@${activeFile}`
    for (const [label, p] of this.loaded) {
      if (label === activeKey) continue
      void p.then(vm => vm?.update(t, dt, false, opts.side))
    }
    if (!config) {
      // No viewmodel to show (third-person / dead / knife): hide the shared
      // arms too. Record the weapon-less state in lastKey so switching BACK
      // to a weapon (knife -> AK) counts as a change and triggers the draw
      // animation — without this the switch after a knife looked like no
      // change at all and the weapon just popped in.
      if (this.arms) this.arms.root.visible = false
      this.lastKey = `${opts.round?.number ?? -1}|${opts.followId}|`
      return
    }
    if (this.arms) this.arms.root.visible = true
    const vm = await this.ensure(config, opts.side)
    if (!vm) return
    // Rebuild the queue when the round / followed player / weapon changes.
    const key = `${opts.round?.number ?? -1}|${opts.followId}|${config.label}`
    if (key !== this.lastKey) {
      this.lastKey = key
      vmLog('queue', `rebuild: round ${opts.round?.number ?? -1}, follow ${opts.followId}, weapon ${config.label}`)
      vm.setEvents(ViewmodelManager.events(opts.round, opts.followId, config), t)
      // The game re-deploys (draw animation) on spawn and every weapon
      // switch — the viewmodel currently just pops in at the idle pose.
      vm.drawOnce()
      vmLog('draw', `${config.label}: deploy triggered on spawn/switch`)
    }
    vm.update(t, dt, true, opts.side)
    this.sweepArmsGhost(vm)
  }

  attach(camera: THREE.Camera) {
    this.camera = camera
  }

  /** Meshes that belong to the shared arms model itself (gloves, sleeves,
   *  both arm sets) — the ghost guard must never touch these; setArmsTeam
   *  toggles them by team. */
  private armsOwnMeshes: Set<THREE.Mesh> | null = null
  private ghostLogged = new Set<string>()
  private sweepFrame = 0

  /** Self-healing visibility guard for the shared arms skeleton. Despite
   *  every tracked path being balanced in the logs, a visible weapon mesh
   *  has kept haunting non-AK viewmodels (the un-killable AK-47 stock over
   *  the M4A4/USP). Whatever creates it, the guard force-hides any mesh
   *  under the arms root that is visible while NOT belonging to the active
   *  viewmodel's holders — and logs each unique offender once with its
   *  parent, so the real cause shows up in the run log. Runs AFTER the
   *  active viewmodel's update(true) so its holders are whitelisted. */
  private sweepArmsGhost(active: WeaponViewmodel | null) {
    if (!this.arms || !this.armsOwnMeshes) return
    this.sweepFrame++
    if (this.sweepFrame % 10 !== 0) return
    const allowed = new Set(active?.holderMeshes ?? [])
    this.arms.root.traverse(o => {
      const m = o as THREE.Mesh
      if (!m.isMesh || !m.visible) return
      if (this.armsOwnMeshes!.has(m)) return
      if (allowed.has(m)) return
      const id = m.uuid
      if (!this.ghostLogged.has(id)) {
        this.ghostLogged.add(id)
        vmLog('ghost', `hid unmanaged visible mesh "${m.name || '(unnamed)'}" (parent "${m.parent?.name ?? '?'}") — active: ${active ? active.label : 'none'}`)
      }
      m.visible = false
    })
  }

  /** Push the live transform to every loaded viewmodel (and the shared
   *  arms root — the rig the hands ride must move with them). */
  applyTransform() {
    if (this.arms) {
      this.arms.root.scale.setScalar(viewmodelRuntime.scale)
      this.arms.root.position.copy(viewmodelRuntime.position).add(rigShift.set(0, 0, this.lastWeapon ? WEAPON_VIEWMODELS[this.lastWeapon]?.posShiftZ ?? 0 : 0))
      this.arms.root.rotation.copy(viewmodelRuntime.rotation)
    }
    for (const p of this.loaded.values()) void p.then(vm => vm?.applyTransform())
  }

  dispose(camera: THREE.Camera) {
    for (const p of this.loaded.values()) void p.then(vm => vm?.dispose(camera))
    this.loaded.clear()
  }
}
