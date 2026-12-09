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
import { loadArmsModel, appliedArmsTeamSide, bindWeaponToArms, setArmsTeam, applyHandIK, captureIKChainRest, glbBytes, makeGltfLoader, convertViewmodelMaterials, VIEWMODEL_LAYER, type ArmsModel } from './viewmodelArms'
export { applyHandIK, captureIKChainRest }
import type { GrenadeKind, KillEvent, Round, ShotEvent } from './schema'
import { vmLog, vmLogStart, installVmLogGlobals } from './vmLog'

// --- Muzzle flash (real CS2 sprites, extracted by scripts/extract-fx.mjs) ---
// pak01's materials/effects/muzzleflash1-4 + combinemuzzle1-2: the exact
// sprites the game's muzzle-flash particles sample. Additive, camera-facing,
// shown for ~2 rendered frames per loud shot (silenced guns flash nothing,
// exactly like CS2's silenced USP-S / M4A1-S).
const MUZZLE_SPRITES = ['muzzleflash1', 'muzzleflash2', 'muzzleflash3', 'muzzleflash4', 'combinemuzzle1', 'combinemuzzle2'] as const
let muzzleTextures: (THREE.Texture | null)[] | null = null
let muzzleTextureLoad: Promise<(THREE.Texture | null)[]> | null = null
function loadMuzzleTextures(): Promise<(THREE.Texture | null)[]> {
  if (muzzleTextureLoad) return muzzleTextureLoad
  const loader = new THREE.TextureLoader()
  muzzleTextureLoad = Promise.all(MUZZLE_SPRITES.map(name =>
    new Promise<THREE.Texture | null>(res => {
      loader.load(`/fx/muzzle/${name}.png`, tex => {
        tex.colorSpace = THREE.SRGBColorSpace
        res(tex)
      }, undefined, () => res(null))
    })))
  muzzleTextures = null // filled when the promise resolves (fireFlash awaits)
  return muzzleTextureLoad
}
const MUZZLE_FLASH_TTL = 0.045 // ~2 frames at 45 fps: one sprite lifetime

function makeFlashSprite(tex: THREE.Texture): THREE.Sprite {
  const mat = new THREE.SpriteMaterial({
    map: tex, transparent: true, depthWrite: false, depthTest: false,
    blending: THREE.AdditiveBlending, toneMapped: false,
  })
  const s = new THREE.Sprite(mat)
  s.visible = false
  return s
}

/** Size the flash relative to the weapon's own bounding box so every gun's
 *  flash reads at its scale (pistols vs the AWP). */
function flashScaleFor(root: THREE.Object3D): number {
  const box = new THREE.Box3().setFromObject(root)
  const size = box.getSize(new THREE.Vector3())
  const maxDim = Math.max(size.x, size.y, size.z)
  return Number.isFinite(maxDim) && maxDim > 0 ? Math.max(0.06, maxDim * 0.55) : 0.12
}


/** Per-frame followed-player metrics driving the procedural movement layer
 *  (walk/run bob, look lag, land thump, crouch dip). All optional-safe:
 *  omitted motion = static rig at the shipped transform. */
export interface VmMotion {
  /** Ground speed in units/s (0 while airborne for bob purposes). */
  horizSpeed: number
  /** Vertical velocity (units/s, negative = falling). */
  vz: number
  /** Explicitly airborne (m_fFlags bit 0 cleared). */
  air: boolean
  /** Crouch amount 0..1. */
  duck: number
  /** Aim-turn rates (deg/s) driving look lag. */
  dYaw: number
  dPitch: number
  /** Scope stage 0/1/2 (damps + hides bob while scoped). */
  zoomStage: number
  /** Air -> ground edge this frame. */
  landed: boolean
}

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

// ---- frame-perfect CNmSoundEvents (assets/audio/anim-events.json) ----------
// Generated by scripts/extract-cs2-audio.py from the decompiled .vnmclip
// text: <modelFile>.glb -> <clipName> -> { numFrames, fps, duration,
// events: [{ frame, cycle, soundevent }] } with cycle = frame / (duration*30)
// = action.time / clip.duration, so each event fires the exact demo frame
// its clip pose reaches it.
export type AnimClipEvent = { frame: number; cycle: number; soundevent: string }
type AnimClipEvents = { numFrames: number; fps: number; duration: number; events: AnimClipEvent[] }
type AnimEventsDb = Record<string, Record<string, AnimClipEvents>>
let animEventsData: AnimEventsDb | null = null
let animEventsPromise: Promise<AnimEventsDb> | null = null
/** Lazily fetch & cache anim-events.json once at module scope. Never throws. */
function ensureAnimEvents(): Promise<AnimEventsDb> {
  animEventsPromise ??= fetch('/audio/anim-events.json')
    .then(r => (r.ok ? (r.json() as Promise<AnimEventsDb>) : {}))
    .then(db => { animEventsData = db; return db })
    .catch(error => { console.warn('[viewmodel] anim-events.json fetch failed', error); animEventsData = {}; return {} })
  return animEventsPromise
}
// Warm the database as soon as the module loads (the fetch is idle-time and
// the first POV frames may already carry sound events).
void ensureAnimEvents()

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
  /** Dual-wield fire: the graph alternates the left-gun clip and the
   *  right-gun clip per round fired (elite.glb: 'shoot' animates only
   *  slide_l; 'shoot_right1_elite' fires the right pistol). */
  dualWield?: boolean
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
  'Dual Berettas': { label: 'Dual Berettas', file: 'elite.glb', dualWield: true },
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
/** Throw event lead: fire press → pullpin (~1 s) → release. */
const THROW_PULL_LEAD = 1.3

type VmEvent = { t: number; kind: 'shot' | 'reload' | 'inspect' | 'plant' | 'planted' | 'throw' | 'knife' | 'silencer'; silenced?: boolean; raw?: string; item?: string
  /** Reload started from an EMPTY magazine: plays the *reload_empty* clip. */
  empty?: boolean
  /** Silencer toggled: true = attach (becoming silenced). */
  attach?: boolean
  /** Knife: the swing killed, so play the heavy attack clip. */
  heavy?: boolean
  /** For 'throw': the actual release time (path.points[0].t). The event fires
   *  THROW_LEAD earlier so the swing lands its hand-open on the release. */
  releaseT?: number
  /** Reload synthesized from the HUD frames' clip refill (demos without the
   *  weapon_reload game event). */
  synthesized?: boolean }

export class WeaponViewmodel {
  group = new THREE.Group()
  private mixer: THREE.AnimationMixer
  // Procedural movement state: bob phase (ground stride), look-lag springs
  // (aim-turn chase), land-thump spring and crouch-dip offset.
  private bobPhase = 0
  private lagX = 0
  private lagVX = 0
  private lagY = 0
  private lagVY = 0
  private thumpOff = 0
  private thumpV = 0
  private prevDuck = 0
  /** Smoothed ground speed: 64 Hz samples step between values, which would
   *  make the bob amplitude jitter; an EMA keeps it fluid. */
  private speedS = 0
  private actions: Record<string, THREE.AnimationAction> = {}
  private silencer: THREE.Object3D | null = null
  private root: THREE.Object3D
  private ikRoot: THREE.Object3D
  private arms: ArmsModel | null
  private teamSide: 'CT' | 'T' | undefined = undefined
  private queue: VmEvent[] = []
  private queueIdx = 0
  private lastT = -1
  /** Elapsed offset into plant_c4 when the event was picked up mid-plant
   *  (set by setEvents, consumed by the plant event handler). */
  private plantOffset: number | null = null
  private lastReloadFlag = false
  /** The weapon's own body mesh(es) (grenades: 'weapon_<kind>.body'). */
  private bodyMeshes: THREE.Mesh[] = []
  /** Release time of the throw currently in progress (null = none). */
  private throwReleaseT: number | null = null
  /** Chained swing while the pullpin wind-up is still running: the game
   *  plays pullpin (~1 s, grenade held up) and only swings on release —
   *  the demo only records the release moment, so the swing is chained
   *  here to land its hand-open on the release. */
  private pendingThrow: { at: number; name: string } | null = null
  /** Which barrel fires the next dual-wield round (0 = left). */
  private shootParity = 0
  /** Rapid-fire burst continuation: the game's graph keeps the attack state
   *  LOOPING while the trigger is held; re-resetting the clip per event only
   *  ever shows its first frames (choppy at 500+ RPM). While a burst is
   *  active, `burstLoop` runs LoopRepeat and `burstEndT` is the demo time
   *  after which, with no further shot, the graph hands back to Idle. */
  private burstLoop: THREE.AnimationAction | null = null
  private burstEndT = -1e9
  private lastShotName: string | null = null
  private lastShotAt = -1e9
  /** Additive flash sprites parented to each muzzle bone (real CS2 sprites,
   *  scripts/extract-fx.mjs). Shown ~2 frames per loud shot. */
  private flashes: THREE.Sprite[] = []
  private flashUntil = -1e9
  private flashScale = 0.12
  private muzzleTexturesReady = false
  /** True while a pullpin/throw sequence is in flight — the manager keeps
   *  this viewmodel mounted even after the demo's weapon label has already
   *  cleared (the grenade left the inventory at the release). */
  isThrowing() { return this.throwReleaseT != null || this.pendingThrow != null }

  /** Pop the muzzle flash for one shot: random CS2 sprite, random roll,
   *  visible for ~2 frames. Silenced shots flash nothing (CS2 behavior). */
  private fireFlash(t: number, silenced?: boolean, item?: string) {
    if (!this.muzzleTexturesReady) return
    if (silenced || /silencer/i.test(item ?? '')) return
    if (!this.flashes.length) return
    const texes = muzzleTextures!.filter(Boolean) as THREE.Texture[]
    const tex = texes[Math.floor(Math.random() * texes.length)]
    for (const s of this.flashes) {
      const mat = s.material as THREE.SpriteMaterial
      if (tex) mat.map = tex
      mat.rotation = Math.random() * Math.PI * 2
      s.scale.setScalar(this.flashScale * (0.8 + Math.random() * 0.4))
      s.visible = true
    }
    this.flashUntil = t + MUZZLE_FLASH_TTL
  }

  private updateFlash(t: number) {
    if (this.flashUntil >= 0 && t >= this.flashUntil) {
      for (const s of this.flashes) s.visible = false
      this.flashUntil = -1e9
    }
  }
  /** Weapon meshes that live in the shared arms tree after the rebind —
   *  hidden/shown with the viewmodel (group visibility does NOT cover them). */
  private sharedHolders: THREE.Mesh[] = []
  /** Previous action.time per running one-shot clip — the frame-sync cursor
   *  for CNmSoundEvent crossing detection. -1e-6 = clip just (re)started, so
   *  events at cycle 0 fire on the first updated frame. */
  private clipTimers = new Map<string, number>()
  /** Frame-synced sound events (set by App via ViewmodelManager). */
  private onSoundEvent: ((soundevent: string) => void) | null = null

  /** Wire the frame-perfect CNmSoundEvent handler (null = detach). */
  setSoundHandler(fn: ((soundevent: string) => void) | null) {
    this.onSoundEvent = fn
  }

  private constructor(private config: WeaponViewmodelConfig, gltfScene: THREE.Object3D, animations: THREE.AnimationClip[], arms: ArmsModel | null) {
    this.root = gltfScene
    this.group.add(gltfScene)
    // GLTFLoader's PBR (MeshStandardMaterial) is wasted shader work on the
    // viewmodel: convert to Lambert to match the baked world shading.
    convertViewmodelMaterials(this.group)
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
    // Muzzle flash: one additive sprite per muzzle bone. The gun GLBs ship
    // 'muzzle' (+'muzzle2' for the silenced twins); without one the flash
    // parks on the weapon root so the burst still reads at the barrel.
    void loadMuzzleTextures().then(texes => {
      if (!texes.some(Boolean)) return
      const muzzleNodes: THREE.Object3D[] = []
      this.root.traverse(o => { if (/^muzzle/i.test(o.name)) muzzleNodes.push(o) })
      if (!muzzleNodes.length) muzzleNodes.push(this.root)
      this.flashScale = flashScaleFor(this.root)
      for (const node of muzzleNodes) {
        const tex = texes.filter(Boolean)
        if (!tex.length) break
        const sprite = makeFlashSprite(tex[Math.floor(Math.random() * tex.length)]!)
        sprite.scale.setScalar(this.flashScale)
        sprite.layers.set(VIEWMODEL_LAYER)
        node.add(sprite)
        this.flashes.push(sprite)
      }
      this.muzzleTexturesReady = this.flashes.length > 0
    })
    this.group.scale.setScalar(viewmodelRuntime.scale)
    this.group.position.copy(viewmodelRuntime.position).add(rigShift.set(0, 0, this.config.posShiftZ ?? 0))
    this.group.rotation.copy(viewmodelRuntime.rotation)
    this.group.visible = false
    if (arms) {
      this.arms = arms
      // Resolve the silencer node BEFORE the rebind: bindWeaponToArms
      // renames per-gun nodes (with a per-instance prefix) and re-parents
      // 'silencer' onto the arms' weapon_offset — a traverse AFTER it would
      // miss the node by its original name.
      gltfScene.traverse(o => { if (o.name === (config.silencerBone ?? 'silencer')) this.silencer = o })
      // Split-file scheme: this GLB carries only the weapon meshes + clips;
      // re-bind them onto the shared arms skeleton. ONE mixer rooted at the
      // arms root then drives arm bones AND weapon nodes (every clip track
      // resolves under it after the weapon's duplicate bones are stripped).
      // Pass the clips so the per-instance node rename also rewrites their
      // track targets BEFORE clipAction resolves them.
      this.sharedHolders = bindWeaponToArms(gltfScene, arms, animations)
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
        this.clipTimers.delete(done)
        // The graph is exclusive: re-enter Idle ONLY when no other one-shot
        // owns the state now. A clip that was interrupted (faded out when a
        // newer state took over — e.g. a shot crossfaded into a reload) still
        // fires 'finished' at its natural end; re-entering Idle then would
        // fight the RUNNING state's arm tracks — the hands drift off the grip
        // mid-reload and the weapon floats away from the fists
        // (run.log: IK-R gap grows 0.02 -> 1.25 m while the reload plays).
        const otherRunning = Object.entries(this.actions).some(([k, a]) => k !== 'idle' && a !== e.action && a.isRunning())
        if (otherRunning) {
          vmLog('finish', `${this.config.label}: ${done} finished but a newer state owns the graph — Idle stays out`)
          return
        }
        vmLog('finish', `${this.config.label}: ${done} -> crossfade back to Idle`)
        // Transition back into the held Idle with the graph's blend time
        // (Reload→Idle 0.2, Attack→Idle 0.2, Inspect→Idle 0.3, others 0.2).
        // With exclusive states the idle faded OUT when this clip took over,
        // so it re-enters here.
        const back = done.startsWith('reload') ? 0.2
          : done.startsWith('shoot') ? 0.2
          : (done.includes('inspect') || /^lookat0d_|^silencer_/.test(done)) ? 0.3 : 0.2
        // Explicit weight handoff back to the held Idle: the finished clip
        // tweens 1 -> 0 while idle tweens 0 -> 1 over the graph's blend
        // time — total weight stays exactly 1.0 at every point, so a chained
        // shot or a re-trigger mid-return can never blend through bind pose.
        const doneA = e.action!
        doneA.stopFading()
        doneA.setEffectiveWeight(1)
        this.tweenWeight(doneA, 1, 0, back)
        const idleA = this.actions['idle']
        if (idleA) {
          this.killTween(idleA)
          idleA.stopFading().reset()
          idleA.setEffectiveWeight(0)
          idleA.play()
          this.tweenWeight(idleA, 0, 1, back)
        }
      }
    })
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
      glbBytes.delete(config.file)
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
    this.plantOffset = null
    this.pendingThrow = null
    // Start AFTER the current time: rebuilding the queue used to restart from
    // round start and replay historical events — switching knife->USP fired
    // the stale reload the player had done BEFORE the switch over the fresh
    // deploy ("why is it reloading again, he already has 12/1").
    let qi = events.findIndex(e => e.t > nowT)
    // Retain a still-unreleased throw whose trigger already passed: the
    // viewmodel only mounts once the demo's weapon label flips to the
    // grenade, which can lag the synthesized pullpin event (fast switches
    // hold the grenade ~1.1 s before the release vs THROW_PULL_LEAD 1.3 s).
    // Dropping the event killed the whole throw animation — pull, swing and
    // the release-time body hide — and froze the grenade in the hand.
    const throwIdx = events.findIndex(e => e.kind === 'throw' && nowT < (e.releaseT ?? e.t + THROW_PULL_LEAD))
    if (throwIdx >= 0 && (qi < 0 || throwIdx < qi)) qi = throwIdx
    this.queueIdx = qi < 0 ? events.length : qi
    // CS2 plant sync: the C4 draw IS the plant motion. When the followed
    // player switches to the C4 while a plant is in progress (nowT inside
    // the ~3.2s plant window), arm the plant event instead of dropping it
    // (e.t > nowT would skip it) and playing a plain deploy — the animation
    // then starts at its elapsed offset below.
    const plantIdx = events.findIndex(e => e.kind === 'plant' && nowT >= e.t && nowT < e.t + 3.5)
    if (plantIdx >= 0) {
      this.queueIdx = plantIdx
      this.plantOffset = nowT - events[plantIdx].t
    }
    this.lastT = -1
  }

  /** Per-frame drive: fires events crossing t, then advances animations.
   *  onSoundEvent receives every CNmSoundEvent the running clips' poses
   *  crossed this frame (frame-perfect, from anim-events.json). */
  update(t: number, dt: number, visible: boolean, side: 'CT' | 'T' | undefined, onSoundEvent?: (soundevent: string) => void, motion?: VmMotion) {
    // Track the followed player's side even while HIDDEN: a weapon hidden
    // through a team switch must still sync teamSide, or its per-instance
    // gate compares equal when shown again while the shared arms state moved
    // on via another viewmodel — arms then show the wrong side. The visible
    // viewmodel applies setTeam when EITHER its own gate moved OR the module
    // level arms state differs from its side (a hidden-synced instance
    // reactivating after the arms were changed by someone else). Hidden ones
    // just sync their gate value.
    if (side !== this.teamSide || (visible && side !== appliedArmsTeamSide())) {
      this.teamSide = side
      if (visible) this.setTeam(side)
    }
    if (!visible) {
      if (this.group.visible) {
        this.group.visible = false
        for (const a of Object.values(this.actions)) a.stop()
        this.weightTweens.length = 0
        for (const h of this.sharedHolders) h.visible = false
        this.throwReleaseT = null
        this.clipTimers.clear()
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
    // The held Idle is the base layer. Hiding the viewmodel (weapon switch,
    // round change) stops every action — bring the idle back before
    // anything else plays, or the hands are left without a home pose.
    const idleA = this.actions['idle']
    const oneShotRunning = Object.entries(this.actions).some(([k, a]) => k !== 'idle' && a.isRunning())
    if (idleA && !idleA.isRunning() && !oneShotRunning) { idleA.stopFading().reset().setEffectiveWeight(1).play(); vmLog('idle', `${this.config.label}: held idle was NOT running — restored`) }
    // FP steadiness layer: the graph's Idle is a held pose; the game layers
    // a subtle procedural breathing/sway on top of it. Tiny additive offset
    // (~millimetres at viewmodel scale), demo-time driven so it freezes
    // with the demo.
    // Idle breathing: kept subtle — a full-run-sized sway reads as jitter
    // when the player stands still with a knife/grenade/pistol out.
    const amp = viewmodelRuntime.scale * 0.0012
    swayVec.set(0, 0, 0)
    // Procedural movement layer: bob phase accumulates with GROUND speed only
    // (airborne strides don't count), springs chase the aim-turn rates, and
    // the land thump dips the rig on the air -> ground edge.
    if (motion) {
      // Signed demoDt: stepping BACK with "," runs the bob backwards instead
      // of resetting the phase, so the walk cycle reverses with the timeline.
      this.speedS += (motion.horizSpeed - this.speedS) * Math.min(1, Math.abs(dt) * 10)
      if (!motion.air && dt !== 0) this.bobPhase += this.speedS * dt * 0.05
      // Springs are dissipative: integrating them with a negative dt would
      // inject energy, so they only advance forward.
      const sdt = dt > 0 ? dt : 0
      // Scoped (AUG/SG 553 1x zoom): steady the rig like the game does.
      const scopedDamp = motion.zoomStage > 0 ? 0.25 : 1
      const k = 120, c = 2 * Math.sqrt(k)
      const tx = THREE.MathUtils.clamp(-motion.dYaw * 0.004 * scopedDamp, -0.09, 0.09)
      const ty = THREE.MathUtils.clamp(motion.dPitch * 0.004 * scopedDamp, -0.06, 0.06)
      this.lagVX += (k * (tx - this.lagX) - c * this.lagVX) * sdt
      this.lagX += this.lagVX * sdt
      this.lagVY += (k * (ty - this.lagY) - c * this.lagVY) * sdt
      this.lagY += this.lagVY * sdt
      if (motion.landed && sdt > 0) this.thumpV -= 6
      const kT = 160, cT = 2 * Math.sqrt(kT)
      this.thumpV += (-kT * this.thumpOff - cT * this.thumpV) * sdt
      this.thumpOff += this.thumpV * sdt
      swayVec.x += this.lagX * viewmodelRuntime.scale * 0.05 * scopedDamp
      swayVec.y += this.lagY * viewmodelRuntime.scale * 0.03 * scopedDamp - motion.duck * viewmodelRuntime.scale * 0.012 + this.thumpOff * viewmodelRuntime.scale / 35.1
    }
    const ph = t * 1.05
    swayVec.x += Math.sin(ph) * amp
    swayVec.y += Math.sin(ph * 0.53 + 1.7) * amp * 0.6
    swayVec.z += Math.sin(ph * 0.23 + 0.4) * amp * 0.3
    // walk/run bob: figure-8 stride loop, scaled by the SMOOTHED ground speed,
    // damped in air
    const bobW = motion ? Math.min(1, this.speedS / 250) * (motion.air ? 0.25 : 1) : 0
    const bw = viewmodelRuntime.scale * 0.0028 * bobW * (motion && motion.zoomStage > 0 ? 0.25 : 1)
    swayVec.x += Math.sin(this.bobPhase) * bw
    swayVec.y += -Math.abs(Math.cos(this.bobPhase)) * bw * 0.6
    swayVec.z += Math.sin(this.bobPhase * 2.0 + 0.5) * bw * 0.3
    rigShift.set(0, 0, this.config.posShiftZ ?? 0)
    this.group.position.copy(viewmodelRuntime.position).add(rigShift).add(swayVec)
    this.group.scale.setScalar(viewmodelRuntime.scale)
    this.group.rotation.copy(viewmodelRuntime.rotation)
    if (this.arms) {
      this.arms.root.position.copy(viewmodelRuntime.position).add(rigShift).add(swayVec)
      this.arms.root.scale.setScalar(viewmodelRuntime.scale)
      this.arms.root.rotation.copy(viewmodelRuntime.rotation)
    }
    if (t < this.lastT) { // seeked backwards: play events from here forward
      // Motion springs reset with the timeline so a seek never carries a
      // stale dip/lag impulse into the new position.
      // The mixer cannot run backwards, so rebuild the action state at t
      // analytically (rewindTo) instead of wiping everything to Idle — that is
      // what made a single "," step snap out of the shot/reload it was just
      // showing. Bob phase and sway springs are NOT reset: the signed demoDt
      // already stepped them backwards above.
      this.rewindTo(t)
      if (dt < 0) dt = 0
    }
    while (this.queueIdx < this.queue.length && this.queue[this.queueIdx].t <= t) {
      const ev = this.queue[this.queueIdx++]
      if (ev.kind === 'knife') {
        // Cycle the per-knife swing clips (light_hit1/2, light_miss1 —
        // suffixed per knife in the CS2 export). A swing that KILLED is the
        // heavy attack (right-click, 65 damage) and plays heavy_hit1_<knife>.
        const variants = ev.heavy ? ['heavy_hit1'] : ['light_hit1', 'light_hit2', 'light_miss1']
        const want = variants[Number(ev.raw ?? 0) % variants.length]
        const name = Object.keys(this.actions).find(k => k.startsWith(want))
          ?? Object.keys(this.actions).find(k => k.startsWith('light_hit1'))
        if (name) { vmLog('event', `${this.config.label}: knife swing @t=${ev.t.toFixed(2)} -> ${name}`); this.playState(name) }
      } else if (ev.kind === 'shot') {
        const anims = this.config.anims ?? {}
        let name = ev.silenced ? (anims.shootSilenced ?? 'shoot') : (anims.shootUnsilenced ?? 'shoot_unsilenced')
        const act = this.actions[name]
        const clipDur = act?.getClip().duration ?? 0
        const since = ev.t - this.lastShotAt
        // Rapid fire: cadence faster than the clip's cycle and the previous
        // attack still running — keep THAT clip rolling (LoopRepeat) instead
        // of restarting. Dual-wield alternates barrels per shot, so matching
        // on the clip name alone would defeat the burst: match on cadence +
        // the still-running previous attack, and suppress the parity flip
        // until the burst ends.
        const prevAct = this.lastShotName ? this.actions[this.lastShotName] : undefined
        if (prevAct && clipDur > 0 && since < clipDur * 0.95 && prevAct.isRunning() && prevAct !== act) {
          prevAct.setLoop(THREE.LoopRepeat, Infinity)
          this.burstLoop = prevAct
          this.burstEndT = ev.t + clipDur
          vmLog('event', `${this.config.label}: shot @t=${ev.t.toFixed(2)} (${ev.silenced ? 'silenced' : 'loud'}${this.config.dualWield ? `, ${this.shootParity === 1 ? 'right' : 'left'} barrel` : ''}) -> ${prevAct.getClip().name} (burst: loop continues)`)
        } else if (act && clipDur > 0 && this.lastShotName === name && since < clipDur * 0.95 && act.isRunning()) {
          act.setLoop(THREE.LoopRepeat, Infinity)
          this.burstLoop = act
          this.burstEndT = ev.t + clipDur
          vmLog('event', `${this.config.label}: shot @t=${ev.t.toFixed(2)} (${ev.silenced ? 'silenced' : 'loud'}${this.config.dualWield ? `, ${this.shootParity === 1 ? 'right' : 'left'} barrel` : ''}) -> ${name} (burst: loop continues)`)
        } else {
          if (this.config.dualWield && !name.startsWith('shoot_right')) {
            const right = Object.keys(this.actions).find(k => k.startsWith('shoot_right1'))
            if (right) name = this.shootParity === 1 ? right : name
            this.shootParity ^= 1
          }
          this.lastShotName = name
          vmLog('event', `${this.config.label}: shot @t=${ev.t.toFixed(2)} (${ev.silenced ? 'silenced' : 'loud'}${this.config.dualWield ? `, ${this.shootParity === 1 ? 'right' : 'left'} barrel` : ''}) -> ${name}`)
          this.playState(name)
        }
        this.lastShotAt = ev.t
        this.fireFlash(ev.t, ev.silenced, ev.item)

        if (this.silencer) this.silencer.visible = !!ev.silenced
      } else if (ev.kind === 'reload') {
        vmLog('event', `${this.config.label}: reload @t=${ev.t.toFixed(2)}${(ev as { synthesized?: boolean }).synthesized ? ' (from clip refill)' : ''}${ev.empty ? ' (empty mag)' : ''}`)
        this.shootParity = 0
        // A reload from an empty magazine plays the model's own *_empty*
        // clip (pistols/shotguns/SCAR author a different speed-loader
        // motion); the plain reload stays the fallback.
        const plain = this.config.anims?.reload ?? 'reload'
        const emptyName = ev.empty
          ? Object.keys(this.actions).find(k => k.startsWith('reload') && /empty/.test(k))
          : undefined
        this.playState(emptyName ?? plain)
      } else if (ev.kind === 'inspect') {
        vmLog('event', `${this.config.label}: inspect @t=${ev.t.toFixed(2)}`)
        this.playState(this.inspectClip())
      } else if (ev.kind === 'silencer') {
        const name = Object.keys(this.actions).find(k => k.startsWith(ev.attach ? 'silencer_attach' : 'silencer_detach'))
        if (name) { vmLog('event', `${this.config.label}: ${ev.attach ? 'attach' : 'detach'} silencer -> ${name}`); this.playState(name) }
      } else if (ev.kind === 'plant') {
        vmLog('event', `${this.config.label}: plant @t=${ev.t.toFixed(2)}${this.plantOffset != null ? ` (resume at +${this.plantOffset.toFixed(2)}s)` : ''}`)
        this.playState('plant_c4')
        // Mid-plant pickup: jump the clip to its elapsed offset so the
        // animation stays in sync with the bomb's plant progress.
        if (this.plantOffset != null) {
          const a = this.actions['plant_c4']
          if (a && this.plantOffset > 0 && this.plantOffset < a.getClip().duration) a.time = this.plantOffset
          this.plantOffset = null
        }
      } else if (ev.kind === 'planted') {
        vmLog('event', `${this.config.label}: bomb planted @t=${ev.t.toFixed(2)}`)
        this.playState('planted')
      } else if (ev.kind === 'throw') {
        const overhand = Object.keys(this.actions).find(k => k.startsWith('throw_overhand'))
        const pullpin = Object.keys(this.actions).find(k => k.startsWith('pullpin'))
        vmLog('event', `${this.config.label}: throw @t=${ev.t.toFixed(2)} (release ${ev.releaseT?.toFixed(2)}) -> ${pullpin ?? '-'} + ${overhand ?? 'MISSING'}`)
        if (overhand) {
          // Fresh grenade in hand for the wind-up (a previous throw left the
          // body hidden; the demo's weapon label can lag behind the throw).
          for (const m of this.bodyMeshes) m.visible = true
          this.throwReleaseT = ev.releaseT ?? ev.t + THROW_LEAD
          if (pullpin) {
            // The game pulls the pin on the fire press (~1 s held pose) and
            // only swings on release; the demo records the release moment,
            // so start the pull one pull duration before it and chain the
            // swing to land its hand-open on the release.
            this.playState(pullpin)
            this.pendingThrow = { at: this.throwReleaseT - 0.25, name: overhand }
          } else {
            this.pendingThrow = null
            this.playState(overhand)
          }
        }
      }
    }
    if (this.pendingThrow && t >= this.pendingThrow.at) {
      const name = this.pendingThrow.name
      this.pendingThrow = null
      vmLog('throw', `${this.config.label}: swing starts (release ${this.throwReleaseT?.toFixed(2)})`)
      this.playState(name)
    }
    if (this.throwReleaseT != null) {
      if (t >= this.throwReleaseT) {
        for (const m of this.bodyMeshes) m.visible = false
      }
      const throwName = Object.keys(this.actions).find(k => k.startsWith('throw_overhand'))
      const running = throwName ? (this.actions[throwName]?.isRunning() ?? false) : false
      if (!running && this.pendingThrow == null) {
        // Clip done. If the demo STILL holds this grenade (the game
        // auto-deployed the second flash / re-equipped the same kind), the
        // manager's rebuild key never changes — re-deploy here: body back,
        // draw clip, so the hands are not left empty until the next throw.
        this.throwReleaseT = null
        if (visible) {
          for (const m of this.bodyMeshes) m.visible = true
          this.drawOnce()
        }
      }
    }
    // Rapid-fire burst end: the looping shoot clip stops when no further
    // shot arrives within one loop — hand the graph back to Idle exactly
    // like the finished handler (explicit weight handoff, 0.2 s).
    if (this.burstLoop && t > this.burstEndT) {
      const done = this.burstLoop
      this.burstLoop = null
      const otherRunning = Object.entries(this.actions).some(([k, a]) => k !== 'idle' && a !== done && a.isRunning())
      if (!otherRunning) {
        vmLog('finish', `${this.config.label}: ${done.getClip().name} (burst) -> crossfade back to Idle`)
        done.setLoop(THREE.LoopOnce, 1)
        done.stopFading()
        done.setEffectiveWeight(1)
        this.tweenWeight(done, 1, 0, 0.2)
        const idleA = this.actions['idle']
        if (idleA) {
          this.killTween(idleA)
          idleA.stopFading().reset()
          idleA.setEffectiveWeight(0)
          idleA.play()
          this.tweenWeight(idleA, 0, 1, 0.2)
        }
      }
    }
    // Explicit weight handoffs first so this frame's mixer pass sees the
    // post-tween weights (total exactly 1.0 through every transition).
    this.processWeightTweens(dt)
    this.updateFlash(t)
    this.mixer.update(dt)
    // Frame-perfect CNmSoundEvents: fire every event whose normalized cycle
    // (action.time / clip.duration — identical to anim-events.json's cycle)
    // the running one-shot clips crossed this frame. clipTimers holds each
    // clip's previous action.time (-1e-6 = just started, so cycle-0 events
    // fire on the first updated frame).
    if (dt > 0) {
      const handler = onSoundEvent ?? this.onSoundEvent
      for (const [name, prevTime] of this.clipTimers) {
        const action = this.actions[name]
        if (!action) { this.clipTimers.delete(name); continue }
        const dur = action.getClip().duration
        if (dur > 0) {
          const prevCycle = prevTime < 0 ? -1e-6 : prevTime / dur
          const currCycle = Math.min(action.time, dur) / dur
          const evs = animEventsData?.[this.config.file]?.[name]?.events
          if (handler && evs?.length) {
            // Burst-looped clips wrap action.time; a shot fired across the
            // wrap has prevCycle > currCycle — fire events on either side of
            // the seam so muzzle sounds keep up with the loop.
            const crossed = prevCycle <= currCycle
              ? (c: number) => c > prevCycle && c <= currCycle
              : (c: number) => c > prevCycle || c <= currCycle
            for (const ev of evs) {
              if (crossed(ev.cycle)) handler(ev.soundevent)
            }
          }
        }
        if (action.isRunning()) this.clipTimers.set(name, action.time)
        else this.clipTimers.delete(name)
      }
    }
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
    this.clipTimers.clear()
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
   *  0.2 s, into Actions (silencer/inspect) 0.1 s, Inspect 0.3 s, Deploy 0.0
   *  (instant). Attack states are NOT in this table: every clip whose name
   *  starts with "shoot" transitions in with 0 s (see playState) — 60/62
   *  weapon GLBs start shoot(0) exactly at idle(0), and the exceptions
   *  (negev/m249) tear by 0.25m if crossfaded against idle. */
  private static readonly TRANSITION_IN: Record<string, number> = {
    reload: 0.2, reload_silent: 0.2,
    idle: 0.2,
    inspect: 0.3, draw: 0,
    // The actual clip name the inspect state plays (every weapon packs
    // 'inventory_inspect'; the AK/deagle lookat variants are not wired yet).
    inventory_inspect: 0.3,
  }
  /** Explicit crossfade handoffs (playState + the finished handler): the
   *  outgoing and incoming weights are tweened MANUALLY so the total is
   *  exactly 1.0 at every point. three.js fadeIn/fadeOut force the incoming
   *  weight back down to 0 and, whenever fades overlap asymmetrically
   *  (chained shots, re-triggers mid-return-to-idle), the summed bone
   *  weights drop below 1 — the remainder blends into BIND POSE and the
   *  gun/hands pop toward the rest pose. */
  private weightTweens: { action: THREE.AnimationAction; from: number; to: number; elapsed: number; dur: number }[] = []
  private killTween(action: THREE.AnimationAction) {
    if (this.weightTweens.length) this.weightTweens = this.weightTweens.filter(t => t.action !== action)
  }
  private tweenWeight(action: THREE.AnimationAction, from: number, to: number, dur: number) {
    this.killTween(action)
    if (dur <= 0 || Math.abs(to - from) < 1e-6) { action.setEffectiveWeight(to); return }
    action.setEffectiveWeight(from)
    this.weightTweens.push({ action, from, to, elapsed: 0, dur })
  }
  private processWeightTweens(dt: number) {
    if (!this.weightTweens.length) return
    for (const t of this.weightTweens) {
      t.elapsed += dt
      const u = Math.min(1, t.elapsed / t.dur)
      t.action.setEffectiveWeight(t.from + (t.to - t.from) * u)
    }
    this.weightTweens = this.weightTweens.filter(t => t.elapsed < t.dur)
  }

  /** The game's Inspect state plays a weapon-specific lookat variant when
   *  the model ships one (lookat01_ak, lookat02_deagle, lookat03_c4, …);
   *  the generic inventory_inspect is only the fallback. *_draw and
   *  *_transfix suffixes are transition halves, not the inspected pose. */
  /** Rebuild the exact animation state for time t after a BACKWARD seek.
   *  AnimationMixer silently ignores negative deltas, so a frame-step back out
   *  of a shot / reload / inspect used to snap straight to Idle. Instead the
   *  newest event at or before t is put on its clip at the elapsed time. */
  private rewindTo(t: number) {
    for (const [name, a] of Object.entries(this.actions)) {
      if (name === 'idle') continue
      this.killTween(a)
      a.stopFading().setEffectiveWeight(0).stop()
      this.clipTimers.delete(name)
    }
    this.burstLoop = null
    this.throwReleaseT = null
    const at = this.queue.findIndex(e => e.t > t)
    this.queueIdx = at < 0 ? this.queue.length : at
    let ev: VmEvent | undefined
    for (let i = this.queueIdx - 1; i >= 0; i--) {
      if (this.queue[i]!.t <= t) { ev = this.queue[i]; break }
    }
    const anims = this.config.anims ?? {}
    let name: string | undefined
    let elapsed = 0
    if (ev) {
      elapsed = t - ev.t
      if (ev.kind === 'shot') {
        name = ev.silenced ? (anims.shootSilenced ?? 'shoot') : (anims.shootUnsilenced ?? 'shoot_unsilenced')
        this.lastShotName = name
        this.lastShotAt = ev.t
        this.fireFlash(ev.t, ev.silenced, ev.item)
        if (this.silencer) this.silencer.visible = !!ev.silenced
      } else if (ev.kind === 'reload') {
        const plain = anims.reload ?? 'reload'
        const emptyName = ev.empty ? Object.keys(this.actions).find(k => k.startsWith('reload') && /empty/.test(k)) : undefined
        name = emptyName ?? plain
      } else if (ev.kind === 'inspect') name = this.inspectClip()
      else if (ev.kind === 'knife') {
        const variants = ev.heavy ? ['heavy_hit1'] : ['light_hit1', 'light_hit2', 'light_miss1']
        const want = variants[Number(ev.raw ?? 0) % variants.length]
        name = Object.keys(this.actions).find(k => k.startsWith(want)) ?? Object.keys(this.actions).find(k => k.startsWith('light_hit1'))
      } else if (ev.kind === 'silencer') {
        name = Object.keys(this.actions).find(k => k.startsWith(ev.attach ? 'silencer_attach' : 'silencer_detach'))
      } else if (ev.kind === 'plant') name = 'plant_c4'
    }
    const idle = this.actions['idle']
    const act = name ? this.actions[name] : undefined
    const dur = act ? act.getClip().duration : 0
    if (act && dur > 0 && elapsed < dur) {
      act.stopFading().reset().setLoop(THREE.LoopOnce, 1).setEffectiveWeight(1).play()
      act.time = elapsed
      if (idle) { this.killTween(idle); idle.stopFading().setEffectiveWeight(0).stop() }
      if (ev?.kind === 'shot') {
        const prev = this.queue[this.queueIdx - 2]
        if (prev && prev.kind === 'shot' && ev.t - prev.t < dur * 0.95) {
          act.setLoop(THREE.LoopRepeat, Infinity)
          this.burstLoop = act
          this.burstEndT = t + (dur - elapsed)
        }
      }
      this.lastT = t
      this.mixer.update(0)
      return
    }
    if (idle) {
      this.killTween(idle)
      idle.stopFading().reset().setEffectiveWeight(1).play()
    }
    this.lastT = t
    this.mixer.update(0)
  }

  private inspectClip(): string {
    const cands = Object.keys(this.actions)
      .filter(n => /^lookat0d_/.test(n) && !/_(draw|transfix|transfixcancel|cancel)/.test(n))
    return cands.length ? cands.sort()[cands.length - 1]! : 'inventory_inspect'
  }

  private playState(name: string) {
    const a = this.actions[name]
    if (!a) { vmLog('state', `${this.config.label}: clip "${name}" MISSING`); return }
    // Attack states transition in with 0 s: the graph replays the attack clip
    // instantly on every shot — 60/62 weapon GLBs start shoot(0) exactly at
    // idle(0), so a crossfade only delays the pose; the exceptions
    // (negev/m249) tear by 0.25m if crossfaded against idle.
    const dur = name.startsWith('shoot') ? 0
      : (WeaponViewmodel.TRANSITION_IN[name] ?? (/^lookat0d_|^silencer_/.test(name) ? 0.3 : 0.2))
    if (dur === 0) {
      // Instant takeover: deactivate EVERY other action (stop() clears time,
      // fades AND weight) and own the graph at effective weight 1 from frame
      // 0 — no asymmetric fades can leave the total below 1, so no stale
      // interpolant or bind-pose leak can happen at any re-trigger cadence
      // (mid-fadeIn, mid-clip, or during the post-finish return to idle).
      for (const other of Object.values(this.actions)) {
        if (other === a) continue
        this.killTween(other)
        other.stopFading().setEffectiveWeight(0).stop()
      }
      vmLog('state', `${this.config.label}: -> ${name} (instant, graph owned at weight 1)`)
      this.killTween(a)
      // A fresh state always replays once — a previous burst may have left
      // this action on LoopRepeat.
      a.setLoop(THREE.LoopOnce, 1)
      this.burstLoop = null
      a.stopFading().reset().setEffectiveWeight(1).play()
      // Restart the frame-sync cursor so cycle-0 events (WeaponMove1,
      // c4.draw, ButterflyKnife.draw02, …) fire on the first updated frame.
      if (name !== 'idle') this.clipTimers.set(name, -1e-6)
      return
    }
    // Non-instant states (reload/inspect/…): explicit weight handoff. The
    // outgoing actions tween their CURRENT weights down to 0 over dur while
    // the incoming state ramps (1-W) -> 1 — the weights sum to exactly 1.0
    // at every point, never dropping into bind pose mid-transition.
    const others: THREE.AnimationAction[] = []
    let othersWeight = 0
    for (const other of Object.values(this.actions)) {
      if (other === a) continue
      if (other.isRunning() || other.getEffectiveWeight() > 0) {
        others.push(other)
        othersWeight += other.getEffectiveWeight()
      }
    }
    if (othersWeight > 1) othersWeight = 1
    const startW = 1 - othersWeight
    for (const other of others) {
      const w = other.getEffectiveWeight()
      this.killTween(other)
      other.stopFading()
      other.setEffectiveWeight(w)
      this.tweenWeight(other, w, 0, dur)
    }
    vmLog('state', `${this.config.label}: -> ${name} (in ${dur}s, weight handoff from ${others.map(o => o.getClip().name).join('+') || '-'})`)
    this.killTween(a)
    a.stopFading().reset()
    a.setEffectiveWeight(startW)
    a.play()
    this.tweenWeight(a, startW, 1, dur)
    if (name !== 'idle') this.clipTimers.set(name, -1e-6)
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
  private ready = new Map<string, WeaponViewmodel>()
  private camera: THREE.Camera | null = null
  private lastKey = ''
  /** Viewmodel mounted in the last normal frame — the throw follow-through
   *  keeps it visible after the weapon label clears. */
  private lastActive: WeaponViewmodel | null = null
  private lastWeapon: string | null = null
  private preloading = false
  private arms: ArmsModel | null = null
  private armsAttached = false
  /** Frame-synced CNmSoundEvent sink (wired by App.tsx to the POV audio). */
  private soundHandler: ((soundevent: string) => void) | null = null

  /** Register the frame-perfect animation-sound handler (null = detach).
   *  It fires for the ACTIVE viewmodel's clips only, with the raw CS2
   *  soundevent name (Weapon_AK47.Clipin, c4.plant, …). */
  setSoundHandler(fn: ((soundevent: string) => void) | null) {
    this.soundHandler = fn
  }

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
        if (vm) this.ready.set(key, vm)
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

  async preloadAll(onProgress?: (done: number, total: number) => void, priorityOnly = false): Promise<void> {
    if (this.preloading) return
    this.preloading = true
    // Warm the shared arms model first (one decode, used by every weapon).
    await this.ensureArms()
    const configs = Object.values(WEAPON_VIEWMODELS)
    const priority = new Set(['USP-S', 'Glock-18', 'Faca', 'AK-47', 'M4A4', 'AWP', 'HE', 'C4'])
    const selected = priorityOnly ? configs.filter(c => priority.has(c.label)) : configs
    const total = selected.length
    let done = 0
    let next = 0
    const CONCURRENCY = 4
    const worker = async () => {
      while (next < selected.length) {
        const config = selected[next++]!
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
    if (config.file.startsWith('knife_')) {
      // Knife attack presses (weapon_fire of weapon_knife*). The demo
      // records the press but not which swing variant the game chose, so
      // the handler cycles the light swing clips.
      // A swing that lands a kill within the clip window is the HEAVY attack
      // (right-click, 65 dmg); the demo only records "weapon_fire", so the
      // kill is the only signal which variant the game picked.
      const knifeKills = round.events.filter(e =>
        e.type === 'kill' && (e as KillEvent).attackerSteamId === followId
        && /knife/i.test((e as KillEvent).weapon ?? ''))
      let n = 0
      for (const k of round.knifeAttacks ?? []) {
        if (k.steamId !== followId) continue
        const heavy = knifeKills.some(e => e.t >= k.t - 0.02 && e.t <= k.t + 0.45)
        out.push({ t: k.t, kind: 'knife', raw: String((n++) % 3), heavy })
      }
    }
    const pathKind = GRENADE_PATH_KIND[config.label]
    if (pathKind) {
      for (const path of round.grenadePaths) {
        if (path.throwerSteamId !== followId || path.kind !== pathKind) continue
        const t0 = path.points[0]?.t
        if (t0 == null) continue
        // The pullpin wind-up starts ~1.3 s before the release (the game
        // pulls the pin on the fire press and holds it ~1 s before the
        // swing); the release never comes sooner than that.
        out.push({ t: t0 - THROW_PULL_LEAD, kind: 'throw', releaseT: t0 })
      }
    }
    let lastSilenced: boolean | undefined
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
        out.push({ t: shot.t, kind: 'shot', silenced, item: shot.item })
        // Silencer on/off: the demo never emits a toggle event, but the
        // weapon's raw item name flips between 'weapon_usp_silencer' and
        // 'weapon_usp' (same for the M4A1-S). The first observed shot only
        // sets the baseline — a toggle animation plays on a CHANGE, just
        // before the shot that follows it.
        if (config.unsilencedRaw) {
          if (lastSilenced != null && lastSilenced !== silenced) {
            out.push({ t: Math.max(0, shot.t - 0.06), kind: 'silencer', attach: silenced })
          }
          lastSilenced = silenced
        }
      } else if (e.type === 'reload' && e.weapon === config.label) {
        const ammo = (e as { ammo?: number }).ammo
        out.push({ t: e.t, kind: 'reload', empty: ammo === 0 })
      } else if (e.type === 'inspect') {
        // The parser recovers real inspect presses from the replicated
        // m_bInspectPending animgraph input on the weapon entity.
        out.push({ t: e.t, kind: 'inspect' })
      } else if (e.type === 'plant_start' && config.label === 'C4' && steamId === followId) {
        // The carrier begins planting: play the full 3-s planting clip.
        // Aborted plants (bomb_abortplant) never committed the bomb.
        if (!(e as { abort?: boolean }).abort) out.push({ t: e.t, kind: 'plant' })
      } else if (e.type === 'bomb_planted' && config.label === 'C4') {
        out.push({ t: e.t, kind: 'planted' })
      }
    }
    out.push(...ViewmodelManager.synthesizedReloads(round, followId, config, out))
    out.sort((a, b) => a.t - b.t)
    return out
  }

  /** Some GOTV demos (e.g. natus-vincere-vs-falcons-m3-mirage) never carry
   *  the `weapon_reload` game event, so the reload animation never played.
   *  The HUD frames still show the outcome: m_iClip1 refills while the
   *  reserve drops — only a reload does that. Synthesize the reload event
   *  from the refill and back-date it to the animation's start using the
   *  reload clip's first Clipin soundevent cycle (m_iClip1 seats the new
   *  mag part-way through the clip, so refillT - lead ≈ the actual press). */
  private static synthesizedReloads(
    round: Round | undefined,
    followId: string,
    config: WeaponViewmodelConfig,
    real: VmEvent[],
  ): VmEvent[] {
    if (!round || !followId || !round.frames.length) return []
    const db = animEventsData?.[config.file]
    const clip = db?.['reload'] ?? db?.['reload_silent']
    const dur = clip?.duration ?? 2.4
    const cycles = (clip?.events ?? []).filter(e => /clipin/i.test(e.soundevent)).map(e => e.cycle).filter(c => c > 0.05)
    const lead = dur * (cycles.length ? Math.min(...cycles) : 0.5)
    const out: VmEvent[] = []
    let prev: { t: number; weapon: string; ammo: number | null; reserve: number | null } | undefined
    for (const frame of round.frames) {
      const cur = frame.players.find(p => p.steamId === followId)
      if (cur && cur.weapon === config.label && prev && cur.weapon === prev.weapon
        && cur.ammo != null && prev.ammo != null && cur.ammo > prev.ammo
        && prev.reserve != null && cur.reserve != null && cur.reserve < prev.reserve) {
        // No prev.t clamp: the refill frame is only ~0.12s after the last
        // sample, so clamping to it would eat the whole back-dating.
        const t = frame.t - lead
        // A demo WITH weapon_reload events already carries the real start
        // (the refill observation lands ~lead later) — don't double up.
        if (!real.some(e => e.kind === 'reload' && Math.abs(e.t - t) < 1.2)) {
          // prev.ammo is the clip count just BEFORE the refill: 0 means the
          // magazine was empty, which the game animates with the model's
          // own *_empty* reload clip.
          out.push({ t, kind: 'reload', synthesized: true, empty: prev.ammo === 0 })
        }
      }
      if (cur) prev = { t: frame.t, weapon: cur.weapon, ammo: cur.ammo ?? null, reserve: cur.reserve ?? null }
    }
    return out
  }

  update(
    t: number,
    dt: number,
    opts: { mode: string; weapon: string | undefined; alive: boolean; round: Round | undefined; followId: string; side?: 'CT' | 'T'; onReady?: () => void; motion?: VmMotion }
  ) {
    const config = opts.mode === 'pov' && opts.alive && opts.weapon ? WEAPON_VIEWMODELS[opts.weapon] : undefined
    const activeFile = opts.side === 'CT' && config?.sideFiles?.CT ? config.sideFiles.CT : config?.file
    const activeKey = config && activeFile === config.file ? config.label : `${config?.label}@${activeFile}`

    for (const [label, vm] of this.ready) {
      if (label !== activeKey) vm.update(t, dt, false, opts.side, this.soundHandler ?? undefined, opts.motion)
    }
    for (const [label, p] of this.loaded) {
      if (label === activeKey || this.ready.has(label)) continue
        void p.then(vm => vm?.update(t, dt, false, opts.side, this.soundHandler ?? undefined, opts.motion))
    }

    if (!config) {
      // The demo's weapon label clears the instant the grenade is released,
      // but the game still plays the pull/swing follow-through. Keep the
      // throwing viewmodel mounted until the sequence finishes.
      const vm = this.lastActive
      if (vm?.isThrowing()) {
        if (this.arms) this.arms.root.visible = true
        vm.update(t, dt, true, opts.side, this.soundHandler ?? undefined, opts.motion)
        this.sweepArmsGhost(vm)
        return
      }
      if (this.arms) this.arms.root.visible = false
      this.lastActive = null
        this.lastKey = `${opts.round?.number ?? -1}|${opts.followId}|`
        return
    }
    if (this.arms) this.arms.root.visible = true

      const vm = this.ready.get(activeKey)
      if (!vm) {
        void this.ensure(config, opts.side).then(loaded => { if (loaded) opts.onReady?.() })
        return
      }

      const key = `${opts.round?.number ?? -1}|${opts.followId}|${config.label}`
      // CS2 plant sync: when the followed player switches to the C4 during a
      // non-aborted plant (nowT inside the ~3.2s plant window), setEvents
      // arms the plant event (starting plant_c4 at its elapsed offset) — a
      // plain deploy on top would fight the planting motion.
      const activePlant = config.label === 'C4' && !!opts.round?.events.find(e =>
        e.type === 'plant_start' && !(e as { abort?: boolean }).abort
        && (e as { steamId?: string }).steamId === opts.followId
        && t >= e.t && t < e.t + 3.5)
      if (key !== this.lastKey) {
        this.lastKey = key
        vmLog('queue', `rebuild: round ${opts.round?.number ?? -1}, follow ${opts.followId}, weapon ${config.label}`)
        vm.setEvents(ViewmodelManager.events(opts.round, opts.followId, config), t)
        if (dt > 0 && !activePlant) {
          vm.drawOnce()
          vmLog('draw', `${config.label}: deploy triggered on spawn/switch`)
        }
      }
      vm.update(t, dt, true, opts.side, this.soundHandler ?? undefined, opts.motion)
      this.lastActive = vm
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
