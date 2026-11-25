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
export const VIEWMODEL_TRANSFORM = {
  scale: 44,
  position: new THREE.Vector3(9, -10, -18),
  rotation: new THREE.Euler(0, Math.PI, 0),
}
const { SCALE, POSITION, ROTATION } = { SCALE: VIEWMODEL_TRANSFORM.scale, POSITION: VIEWMODEL_TRANSFORM.position, ROTATION: VIEWMODEL_TRANSFORM.rotation }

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
  private queue: VmEvent[] = []
  private queueIdx = 0
  private lastT = -1
  // Procedural reload tilt: the shipped clip moves the parts but barely
  // rolls the whole gun, while the in-game viewmodel rolls ~45° around the
  // barrel while the mag is out (see the user's reference recording). The
  // roll is driven by the reload timing and smoothed so interruptions blend.
  private reloadStart: number | null = null
  private reloadDuration = 2.57
  private tilt = 0

  private constructor(private config: WeaponViewmodelConfig, gltfScene: THREE.Object3D, animations: THREE.AnimationClip[]) {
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
    gltfScene.traverse(o => { if (o.name === (config.silencerBone ?? 'silencer')) this.silencer = o })
  }

  static async load(config: WeaponViewmodelConfig): Promise<WeaponViewmodel | null> {
    try {
      const loader = new GLTFLoader()
      // Compressed viewmodels (meshopt + webp via gltf-transform) need the
      // meshopt decoder registered on every load.
      loader.setMeshoptDecoder(MeshoptDecoder)
      const gltf = await loader.loadAsync(`/models/${config.file}`)
      // The shipped shoot AND reload clips move the whole weapon rig
      // (weapon / weapon_offset bones) — authored for the game's own rig
      // placement. Under ours the shoot kick reads as the gun teleporting
      // and the reload pitches the muzzle straight up. Strip the root-bone
      // tracks from both and keep the parts (slide, hammer, clip,
      // silencer, trigger); the reload's look is reproduced procedurally
      // (see the tilt overlay below) to match the reference recording.
      for (const clip of gltf.animations) {
        if (/^(shoot|reload)/.test(clip.name)) {
          clip.tracks = clip.tracks.filter(t => !/^(weapon|weapon_offset)\./.test(t.name))
        }
      }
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
  update(t: number, dt: number, visible: boolean) {
    if (!visible) {
      if (this.group.visible) {
        this.group.visible = false
        for (const a of Object.values(this.actions)) a.stop()
        this.reloadStart = null
        this.tilt = 0
      }
      return
    }
    this.group.visible = true
    if (t < this.lastT) this.queueIdx = 0 // seeked backwards / round change
    while (this.queueIdx < this.queue.length && this.queue[this.queueIdx].t <= t) {
      const ev = this.queue[this.queueIdx++]
      if (ev.kind === 'shot') {
        const anims = this.config.anims ?? {}
        const name = ev.silenced ? (anims.shootSilenced ?? 'shoot') : (anims.shootUnsilenced ?? 'shoot_unsilenced')
        this.play(name)
        this.reloadStart = null // the gun comes up to shoot
        if (this.silencer) this.silencer.visible = !!ev.silenced
      } else if (ev.kind === 'reload') {
        const a = this.actions[this.config.anims?.reload ?? 'reload']
        this.reloadStart = ev.t
        if (a) this.reloadDuration = a.getClip().duration
        this.play(this.config.anims?.reload ?? 'reload')
      }
    }
    this.mixer.update(dt)
    // Procedural reload roll (smoothed): ease in while the mag drops, hold
    // through the insert, ease back as the slide releases.
    let target = 0
    if (this.reloadStart !== null) {
      const p = (t - this.reloadStart) / this.reloadDuration
      if (p >= 1) this.reloadStart = null
      else {
        // Fast, forceful ramps like the reference recording: the roll whips
        // in within ~0.3 s with a small overshoot (the mag is shoved out),
        // holds through the insert, and whips back before the slide release.
        // easeOut gives the attack its punch; the overshoot decays quickly.
        const easeOut=(a:number,b:number,x:number)=>{const u=THREE.MathUtils.clamp((x-a)/(b-a),0,1);return 1-(1-u)*(1-u)}
        const attack=easeOut(0.02,0.13,p)
        const settle=1+0.14*Math.exp(-(p-0.13)*14)*(p>0.13?1:0)
        target = 0.8 * (p < 0.13 ? attack : p < 0.78 ? settle : 1 - easeOut(0.78, 0.9, p))
      }
    }
    this.tilt += (target - this.tilt) * Math.min(1, dt * 16)
    if (Math.abs(this.tilt) < 0.001) this.tilt = target
    this.group.rotation.z = viewmodelRuntime.rotation.z + this.tilt
    this.group.position.y = viewmodelRuntime.position.y - this.tilt * 7
    this.lastT = t
  }

  private play(name: string) {
    const a = this.actions[name]
    if (!a) return
    // One clip at a time, crossfaded over ~120 ms: a shot interrupts an
    // ongoing reload smoothly, and the reload's end pose blends back into
    // the next shot instead of snapping.
    for (const other of Object.values(this.actions)) if (other !== a && other.isRunning()) other.fadeOut(0.12)
    a.reset()
    a.fadeIn(0.12)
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

  /* Loading is LAZY: ensure() runs from update() the first time a followed
   player actually holds a weapon. With 30+ registered models, eager
   preloading at startup would fetch hundreds of MB before the first frame. */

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

  async update(t: number, dt: number, opts: { mode: string; weapon: string | undefined; alive: boolean; round: Round | undefined; followId: string }) {
    const config = opts.mode === 'pov' && opts.alive && opts.weapon ? WEAPON_VIEWMODELS[opts.weapon] : undefined
    // Hide every other viewmodel first.
    for (const [label, p] of this.loaded) {
      if (label === config?.label) continue
      const vm = await p
      vm?.update(t, dt, false)
    }
    if (!config) return
    const vm = await this.ensure(config)
    if (!vm) return
    // Rebuild the queue when the round / followed player / weapon changes.
    const key = `${opts.round?.number ?? -1}|${opts.followId}|${config.label}`
    if (key !== this.lastKey) {
      this.lastKey = key
      vm.setEvents(ViewmodelManager.events(opts.round, opts.followId, config))
    }
    vm.update(t, dt, true)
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
