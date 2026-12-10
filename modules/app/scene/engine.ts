// Scene engine: the WebGL scene controller (renderer/loops/cleanup) and the
// per-frame scene update, extracted verbatim from App.tsx (Phase 1 split).
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh'
import type { Round, RoundMeta, GrenadePath, PlayerState, PlayerMotion, PlayerConnectionEvent, GameEvent, MotionFrame, BombKeyframe, KillEvent, ShotEvent } from '../schema'
import type { ReplaySummary } from '../schema'
import { ViewmodelManager, viewmodelRuntime, WEAPON_VIEWMODELS, VIEWMODEL_CAMERA_FOV } from '../viewmodel'
import type { VmMotion } from '../viewmodel'
import { initKTX2 } from '../viewmodelArms'
import { chunkMapMeshes, ChunkPvs } from '../mapChunks'
import type { DetailCullEntry } from '../mapChunks'
import { type SilhouetteRig, makeSilhouetteRig, disposeSilhouetteRig, createSilhouetteMeshes, removeSilhouetteMeshes } from './xray'
import { spawnBulletHole, resetBulletHoles } from './bulletHoles'
import { surfaceAtPoint } from '../demoAudio'
import { hudScene, hudCamera, updatePlayerLabels, labelOccluded, clearLabelOcclusion, labelOcclusionBudget, hudViewport } from '../hud/labels'
import { samplePlayers, samplePlayersInto, motionFrameAt, ensureProjectileModel, ensureBombModel, ensureDefuserModel, makeDefuseKitMesh, resetKitModelLoad } from './worldObjects'
import { firstPointAtOrAfter, firstPointAfter, latestAtOrBefore } from './util'
import { formatClock, roundGameClock } from './format'
import { EMPTY_GRENADE_PATHS, radarTrail, radarTrailWindows, activeTrailTime, type GrenadeImpact } from './radar'
import { csHorizontalFovToVertical, weaponZoomClass, isSniperWeapon, playerEventIndex, playerZoomStage, shortestAngleDeg, povMotionPrev, povLand } from './camera'
import type { DemoAudio } from '../demoAudio'

export type SceneApi = { scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; controls: OrbitControls; mesh: THREE.Object3D | null; collisionMesh: THREE.Mesh | null; player: THREE.Mesh; playerGroup: THREE.Group; playerMeshes: Map<string, THREE.Mesh>; trajectories: THREE.Group; projectile: THREE.Mesh; projectileModels: Map<string, THREE.Mesh>; projectilePool: Map<string, THREE.Object3D>; smokes: SmokeCloud[]; raf: number; lastFrameAt:number; lastMode:string; invalidate:()=>void; viewmodel: ViewmodelManager | null; vmCamera: THREE.PerspectiveCamera; labelPlayers: PlayerState[]; labelFollowId: string; labelFollowedSide: 'CT'|'T'|null; labelNames: Map<string,{name:string;compColor?:number}>; bombCarrierId: string|undefined; lastDemoT: number; lastVmFov: number; hideViewmodelForScope: boolean; bombMesh: THREE.Group; bombGlow: THREE.Sprite|null; kitTemplate: THREE.Mesh|null; kitMeshes: Map<string, THREE.Group>; detailCullMeshes: DetailCullEntry[]; pvs: ChunkPvs|null; vmScene: THREE.Scene; sil: SilhouetteRig }
export type SceneRuntime = { round?: Round; row?: ThrowRow; timeRef: React.MutableRefObject<number>; cameraMode: string; followId: string; playing: boolean; speed:number; fpsEnabled:boolean; xrayEnabled:boolean; lookOffset:React.MutableRefObject<{yaw:number;pitch:number}>; movementKeys:React.MutableRefObject<Set<string>>; connectionHistory:Map<string,PlayerConnectionEvent[]>; demoTickRate:number; zoomEventCache?: { round: Round; index: Map<string, GameEvent[]> } }
export type ThrowRow = { roundIndex: number; meta: RoundMeta; path: GrenadePath; index: number }
export type SmokeCloud = { mesh: THREE.Mesh; start: number; end: number }

export type FpsStats = { enabled:boolean; startedAt:number; endedAt:number; sampleStart:number; sampleFrames:number; frames:number; current:number; average:number; min:number; max:number; playingFrames:number; playingMs:number; pausedFrames:number; pausedMs:number; motionTickTransitions:number; repeatedPoseFrames:number; skippedMotionTicks:number; followedTransformChanges:number; playbackClockAdvances:number; playbackClockSameRenders:number; playbackTimelineDelta:number; lastClockTime:number|null; lastMotionRound:number|null; lastMotionTick:number|null; lastFollowId:string; lastFollowTransform:string|null; rafIntervals:number[]; stageMs:{scene:number[];world:number[];vm:number[];labels:number[];step:number[];other:number[]} }
// Per-stage frame-time samples (ms): scene = updateSceneFrame + camera,
// world = first renderer.render, vm = viewmodel pass, labels = 2D overlay.
// Capped at 480 samples like rafIntervals; p95/avg printed by copyFpsLog.
const FPS_STAGE_CAP = 480
function pushStage(bucket:number[],ms:number){if(bucket.length<FPS_STAGE_CAP)bucket.push(ms)}
export function stageLines(stats:FpsStats):string[]{
  const line=(name:string,values:number[])=>{
    if(!values.length)return `${name}: no samples`
    const sorted=[...values].sort((a,b)=>a-b)
    const avg=values.reduce((s,v)=>s+v,0)/values.length
    const p95=sorted[Math.min(sorted.length-1,Math.floor(sorted.length*0.95))]
    return `${name}: avg ${avg.toFixed(2)} ms / p95 ${p95.toFixed(2)} ms / max ${sorted[sorted.length-1].toFixed(2)} ms over ${values.length} frames`
  }
  return [
    line('Playback step (clock advance + audio + HUD sig)',stats.stageMs.step),
    line('Scene update (updateSceneFrame + camera)',stats.stageMs.scene),
    line('World renderer.render',stats.stageMs.world),
    line('Viewmodel renderer.render',stats.stageMs.vm),
    line('Player labels (drawPlayerLabels)',stats.stageMs.labels),
    line('Unaccounted (GC/IPC/compositor/idle-wait)',stats.stageMs.other),
  ]
}

// ---------------------------------------------------------------------------
// Sky: each map ships its real sky as an equirectangular WebP
// (scripts/_sky.py decodes the env_sky cubemap from the VPK to 2048×1024).
// scene.background used to be a flat #111923, so every outdoor sightline ended
// in a dark slab. The texture is loaded once per map and cached.
const skyCache = new Map<string, Promise<THREE.Texture | null>>()
export function loadMapSky(map: string): Promise<THREE.Texture | null> {
  let p = skyCache.get(map)
  if (!p) {
    p = new THREE.TextureLoader().loadAsync(`/maps/${map}.sky.webp`).then(tex => {
      tex.mapping = THREE.EquirectangularReflectionMapping
      tex.colorSpace = THREE.SRGBColorSpace
      // 2:1 equirect: repeating horizontally is free and avoids a seam at the
      // yaw wrap when the camera looks straight along it.
      tex.wrapS = THREE.RepeatWrapping
      return tex
    }).catch(() => null)
    skyCache.set(map, p)
  }
  return p
}

const camOrigin = new THREE.Vector3()
const camDir = new THREE.Vector3()
const camTarget = new THREE.Vector3()
const camForward = new THREE.Vector3()
const camRight = new THREE.Vector3()
const camMove = new THREE.Vector3()
const camUp = new THREE.Vector3(0, 1, 0)

// Audio wall occlusion: same MeshBVH-accelerated raycast against the map
// mesh, probing listener ear -> source head (+48u) in Three.js space.
const audioRaycaster = new THREE.Raycaster()
audioRaycaster.firstHitOnly = true
const audioFrom = new THREE.Vector3()
const audioTo = new THREE.Vector3()
export const audioDir = new THREE.Vector3()
const audioRight = new THREE.Vector3()
const audioHits: THREE.Intersection[] = []

export const vmPlayerSettings = new Map<string, { fov: number; offset: [number, number, number] }>()

const scenePlayerScratch: PlayerState[] = []
const scenePoseScratch = new Map<string, PlayerMotion>()

// --- Bullet tracers ------------------------------------------------------
// Every weapon_fire is a shot event carrying the shooter's eye position and
// BOTH aim angles. CS2 draws a short, fast-fading streak along the bullet ray
// (muzzle -> first wall). All streaks live in ONE premade geometry — a pool of
// camera-facing ribbons rebuilt per frame — so the whole effect is a single
// additive draw call.
const TRACER_POOL = 24
// CS2 does not draw a laser to the wall: it draws a ~14 cm streak that leaves
// the barrel and reaches the impact in ~1/80 s. A full-length beam (the old
// implementation) plus a width derived from the FAR end made a 10u-wide wedge
// across the whole screen in POV.
const TRACER_LEN = 220
const TRACER_SPEED = 12000
const TRACER_MAX_DIST = 6000
type TracerState = { born: number; ttl: number; a: THREE.Vector3; d: THREE.Vector3; len: number }
// Real CS2 tracer streak (materials/particle/effects/bullet_tracer_seq.vtex,
// scripts/extract-fx.mjs) and the weapons.vdata m_nTracerFrequency table —
// every Nth bullet renders a streak (1 = every shot, 3 = every third).
let tracerTex: THREE.Texture | null = null
let tracerTexLoaded = false
let tracerFreqs: Record<string, number> | null = null
let tracerFreqLoad: Promise<void> | null = null
const shotCounters = new Map<string, number>()
function tracerFrequency(item: string | undefined): number {
  if (!tracerFreqs) {
    if (!tracerFreqLoad) {
      tracerFreqLoad = fetch('/fx/tracerFrequency.json')
        .then(r => r.ok ? r.json() as Promise<Record<string, number>> : {})
        .then(f => { tracerFreqs = f })
        .catch(() => { tracerFreqs = {} })
    }
    return 1 // every shot until the table lands (one frame at most)
  }
  const raw = (item ?? '').toLowerCase().replace(/^weapon_/, '')
  const freq = tracerFreqs[raw]
  if (freq != null) return freq
  return tracerFreqs[raw.replace(/_silencer$/, '')] ?? 1
}
const tracerStates: TracerState[] = []
let tracerRound: unknown = null
let tracerCursor = 0
let tracerLastT = -1
let tracerGeo: THREE.BufferGeometry | null = null
let tracerMesh: THREE.Mesh | null = null
let tracerScene: THREE.Scene | null = null
const tracerRay = new THREE.Raycaster()
tracerRay.firstHitOnly = true
const tracerHits: THREE.Intersection[] = []
const tracerDirV = new THREE.Vector3()
const tracerEye = new THREE.Vector3()
const tracerSide = new THREE.Vector3()
const tracerView = new THREE.Vector3()
const tracerA = new THREE.Vector3()
const tracerB = new THREE.Vector3()

function ensureTracerMesh(api: SceneApi) {
  if (!tracerTexLoaded) {
    // Real CS2 tracer streak sprite: bright head, fading tail. Loaded once;
    // the ribbon keeps its vertex-color fade, multiplied by the texture.
    tracerTexLoaded = true
    new THREE.TextureLoader().load('/fx/tracer/bullet_tracer_seq.png', tex => {
      tex.colorSpace = THREE.SRGBColorSpace
      tracerTex = tex
      if (tracerMesh) (tracerMesh.material as THREE.MeshBasicMaterial).map = tex
    })
  }
  if (!tracerGeo) {
    tracerGeo = new THREE.BufferGeometry()
    tracerGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRACER_POOL * 4 * 3), 3))
    tracerGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(TRACER_POOL * 4 * 3), 3))
    // Ribbon UVs: v0/v1 = tail edge (A), v2/v3 = head edge (B). The streak
    // texture runs bright (v=0) at the head, faint tail at v=1.
    const uvs = new Float32Array(TRACER_POOL * 4 * 2)
    for (let i = 0; i < TRACER_POOL; i++) uvs.set([0, 1, 0, 1, 0, 0, 0, 0], i * 8)
    tracerGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    const idx: number[] = []
    for (let i = 0; i < TRACER_POOL; i++) {
      const v = i * 4
      idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2)
    }
    tracerGeo.setIndex(idx)
    tracerGeo.setDrawRange(0, 0)
    tracerMesh = new THREE.Mesh(tracerGeo, new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
      ...(tracerTex ? { map: tracerTex } : {}),
    }))
    tracerMesh.frustumCulled = false
    tracerMesh.renderOrder = 8
    tracerMesh.name = 'tracers'
  }
  if (tracerMesh && tracerScene !== api.scene) {
    if (tracerMesh.parent) tracerMesh.parent.remove(tracerMesh)
    api.scene.add(tracerMesh)
    tracerScene = api.scene
  }
  return tracerMesh
}

function updateTracers(api: SceneApi, runtime: SceneRuntime, t: number) {
  const round = runtime.round
  if (round !== tracerRound) {
    // New round (or map): the event cursor and any live streaks are stale.
    tracerRound = round
    tracerStates.length = 0
    tracerCursor = 0
    tracerLastT = -1
    shotCounters.clear()
    resetBulletHoles(api.scene)
  }
  const events = round?.events
  if (!events) {
    if (tracerGeo) tracerGeo.setDrawRange(0, 0)
    return
  }
  const mesh = ensureTracerMesh(api)
  if (!mesh) return
  if (t < tracerLastT - 0.01) {
    // Scrubbing: do not replay the whole burst history, just clear and
    // re-arm the cursor at the playhead.
    tracerStates.length = 0
    let lo = 0, hi = events.length
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (events[mid]!.t <= t) lo = mid + 1; else hi = mid }
    tracerCursor = lo
  } else {
    // Spawn every shot the playhead crossed this frame (sorted, so the
    // cursor only ever moves forward).
    while (tracerCursor < events.length && events[tracerCursor]!.t <= t) {
      const ev = events[tracerCursor++]!
      if (ev.type !== 'shot') continue
      // A big forward jump (seek, long stall) must not dump every shot it
      // skipped into the scene at once: only streaks that are still "now"
      // deserve to be drawn.
      if (t - ev.t > 0.25) continue
      const shot = ev as ShotEvent
      const item = shot.item ?? shot.weapon ?? ''
      // Grenades/knives/taser never leave bullet holes or tracers.
      if (['knife', 'grenade', 'flash', 'smoke', 'molotov', 'incgrenade', 'inc_', 'decoy', 'c4', 'bomb', 'taser', 'zeus', 'healthshot']
        .some(s => item.toLowerCase().includes(s))) continue
      const yaw = THREE.MathUtils.degToRad(shot.yaw || 0)
      const pitch = THREE.MathUtils.degToRad(shot.pitch ?? 0)
      // Source yaw: 0 looks along +x, positive turns left (towards +y); the
      // scene is (x, z, -y) with y up, so forward = (cos yaw, -sin pitch, -sin yaw).
      tracerDirV.set(Math.cos(yaw) * Math.cos(pitch), -Math.sin(pitch), -Math.sin(yaw) * Math.cos(pitch)).normalize()
      // Eye at a standing 64u (crouched is 18u lower; the shot itself does not
      // record the duck state, so the standing height is the neutral choice).
      tracerEye.set(shot.x, (shot.z ?? 0) + 64, -shot.y)
      // Right-handed muzzle: +6u right, -5u down, 12u in front of the eye. In
      // POV that is exactly the gun barrel, so the streak no longer starts at
      // the top-left corner of the screen.
      const rightX = Math.sin(yaw), rightZ = Math.cos(yaw)
      tracerEye.x += rightX * 6
      tracerEye.z += rightZ * 6
      tracerEye.y -= 5
      tracerEye.addScaledVector(tracerDirV, 12)
      let len = TRACER_MAX_DIST
      const collide = api.collisionMesh ?? api.mesh
      if (collide) {
        // Clip the streak against the map so it ends exactly at the wall
        // (MeshBVH-accelerated when the collision mesh carries a boundsTree).
        tracerRay.set(tracerEye, tracerDirV)
        tracerRay.near = 1
        tracerRay.far = TRACER_MAX_DIST
        tracerHits.length = 0
        tracerRay.intersectObject(collide, true, tracerHits)
        if (tracerHits.length) len = Math.max(60, Math.min(TRACER_MAX_DIST, tracerHits[0]!.distance + 6))
      }
      // Surface-matched bullet hole on every bullet that hits the map. CS2
      // matches the decal kit to the hit surface's physics material; the
      // raycast hit's game-space position resolves it through the surfaces
      // heightfield (viewer (x, z, -y) → game (x, y, z)).
      if (tracerHits.length && api.collisionMesh) {
        const hit = tracerHits[0]!
        const n = hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : tracerDirV.clone().negate()
        // The map renders DoubleSide, so a back-face hit can hand us a normal
        // pointing into the wall. Flip it toward the incoming ray so the decal
        // always faces the room.
        if (n.dot(tracerDirV) > 0) n.negate()
        // spawnBulletHole already nudges the quad off the surface along the
        // normal; keep the hit point exact so the hole sits on the wall.
        const p = hit.point.clone()
        spawnBulletHole(api.scene, p, n, surfaceAtPoint(p.x, -p.z, p.y))
      }
      // CS2 emits NO visible tracer from a silenced USP-S / M4A1-S.
      if (/silencer/i.test(item)) continue
      // Tracer frequency: the weapons.vdata m_nTracerFrequency — every Nth
      // bullet renders a streak (1 = every shot, 3 = every third).
      const freq = tracerFrequency(item)
      if (freq > 0) {
        const fired = (shotCounters.get(shot.steamId ?? '') ?? 0) + 1
        shotCounters.set(shot.steamId ?? '', fired)
        if (fired % freq !== 0) continue
      }
      if (tracerStates.length >= TRACER_POOL) tracerStates.shift()
      tracerStates.push({
        born: t,
        ttl: Math.min(0.12, len / TRACER_SPEED + 0.02),
        a: tracerEye.clone(),
        d: tracerDirV.clone(),
        len,
      })
    }
  }
  tracerLastT = t
  const pos = tracerGeo!.getAttribute('position') as THREE.BufferAttribute
  const col = tracerGeo!.getAttribute('color') as THREE.BufferAttribute
  const pa = pos.array as Float32Array, ca = col.array as Float32Array
  for (let i = tracerStates.length - 1; i >= 0; i--) {
    const age = t - tracerStates[i]!.born
    if (age > tracerStates[i]!.ttl || age < 0) tracerStates.splice(i, 1)
  }
  // Screen-space width: a tracer should be ~1 px wide at any range, so the
  // quad's half-width is derived per endpoint from THAT endpoint's distance to
  // the camera (the old code used the far midpoint for both, making the near
  // vertex of a long ray tens of units wide).
  const screenH = api.renderer.domElement.height || 900
  const radPerPx = (api.camera.fov * Math.PI / 180) / screenH
  const cam = api.camera.position
  let n = 0
  for (const s of tracerStates) {
    if (n >= TRACER_POOL) break
    const age = t - s.born
    const headD = Math.min(s.len, age * TRACER_SPEED)
    const tailD = Math.max(0, headD - TRACER_LEN)
    if (headD - tailD < 0.5) continue
    tracerA.copy(s.a).addScaledVector(s.d, tailD)
    tracerB.copy(s.a).addScaledVector(s.d, headD)
    tracerView.copy(cam).sub(tracerA)
    tracerDirV.copy(tracerB).sub(tracerA)
    tracerSide.crossVectors(tracerDirV, tracerView)
    const sl = tracerSide.length()
    if (sl < 1e-4) continue
    tracerSide.multiplyScalar(1 / sl)
    const wa = Math.max(0.25, cam.distanceTo(tracerA) * radPerPx * 1.1)
    const wb = Math.max(0.25, cam.distanceTo(tracerB) * radPerPx * 1.1)
    const o = n * 12
    pa[o] = tracerA.x - tracerSide.x * wa; pa[o + 1] = tracerA.y - tracerSide.y * wa; pa[o + 2] = tracerA.z - tracerSide.z * wa
    pa[o + 3] = tracerA.x + tracerSide.x * wa; pa[o + 4] = tracerA.y + tracerSide.y * wa; pa[o + 5] = tracerA.z + tracerSide.z * wa
    pa[o + 6] = tracerB.x - tracerSide.x * wb; pa[o + 7] = tracerB.y - tracerSide.y * wb; pa[o + 8] = tracerB.z - tracerSide.z * wb
    pa[o + 9] = tracerB.x + tracerSide.x * wb; pa[o + 10] = tracerB.y + tracerSide.y * wb; pa[o + 11] = tracerB.z + tracerSide.z * wb
    // Warm muzzle-side core, dimmer tail: (1.0, 0.92, 0.62) * fade^2.
    const hot = Math.max(0, 1 - age / s.ttl)
    const k = hot * hot
    for (let v = 0; v < 4; v++) {
      const b = k * (v >= 2 ? 0.9 : 0.35)
      ca[o + v * 3] = b; ca[o + v * 3 + 1] = b * 0.92; ca[o + v * 3 + 2] = b * 0.62
    }
    n++
  }
  pos.needsUpdate = true
  col.needsUpdate = true
  tracerGeo!.setDrawRange(0, n * 6)
}

function updateSceneFrame(api: SceneApi, runtime: SceneRuntime,dt:number,demoDt=dt) {
  const t=runtime.timeRef.current,players=samplePlayersInto(runtime.round,t,scenePlayerScratch,scenePoseScratch)
  const demoTick=Math.floor((runtime.round?.freezeStartTick??0)+t*runtime.demoTickRate)
  const row=runtime.row
  const id=runtime.followId||row?.path.throwerSteamId||'',followed=players.find(p=>p.steamId===id),mode=runtime.cameraMode
  api.labelPlayers=players; api.labelFollowId=id; api.labelFollowedSide=followed?.side??null
  // Latest C4 keyframe at or before t: 'carried' exposes the carrier for the
  // 2D label icon row (the demo never lists C4 in grenades). Keyframes are
  // in tick order, so a single forward scan picks the newest one.
  let bombFrame: BombKeyframe|undefined
  let lastPlanted: BombKeyframe|undefined
  for(const frame of runtime.round?.bomb??[]){
    if(frame.t>t)break
    bombFrame=frame
    if(frame.state==='planted')lastPlanted=frame
  }
  api.bombCarrierId=bombFrame?.state==='carried'?bombFrame.carrierSteamId:undefined
  // World bomb mesh: dropped/planted on the floor; after a successful defuse
  // the bomb stays at its planted spot (the kit cut the wires, the device
  // remains). Carried: in a player's hands. Exploded: nothing left.
  const wasDefused=lastPlanted?(runtime.round?.events??[]).some(e=>e.type==='bomb_defused'&&e.t>=lastPlanted.t&&e.t<=t):false
  const showBomb=bombFrame!=null&&(
    bombFrame.state==='ground'||bombFrame.state==='planted'||
    (bombFrame.state==='gone'&&wasDefused&&lastPlanted!=null))
  if(showBomb){
    const spot=bombFrame?.x!=null?bombFrame:lastPlanted
    ensureBombModel(api)
    // The loaded c4.glb group rides as a child; the box fallback is the
    // direct child named 'bomb-fallback'. Show exactly one.
    const model=api.bombMesh.userData.model as THREE.Group|undefined
    const fallback=api.bombMesh.children.find(c=>c.name==='bomb-fallback')
    if(fallback)fallback.visible=!model
    api.bombMesh.visible=true
    api.bombMesh.position.set(spot!.x!,spot!.z!+1.5,-spot!.y!)
  } else {
    api.bombMesh.visible=false
  }
  // Status LED: the game's own cookie sprite IS the LED (no separate sphere).
  // Off while carried/dropped; red while planted at the game's cadence —
  // ~1 Hz through most of the timer, accelerating only over the FINAL 10 s
  // down to ~0.11 s at detonation — and solid green once defused.
  const ledY=api.bombMesh.userData.ledY as number
  if(bombFrame?.state==='planted'&&!wasDefused){
    const plantT=bombFrame.t
    // The REAL bomb timer is always planted+40s. The bomb's 'gone' keyframe is
    // a valid detonation stamp ONLY when the round did not end in a defuse — a
    // defused bomb's 'gone' is the defuser picking it up, and since the round
    // is parsed up-front that FUTURE 'gone' frame would otherwise accelerate
    // the LED around the defuse time (fast blink with e.g. 25s still on the
    // timer). Defused rounds keep the calm ~1 Hz cadence until the defuse lands.
    let detonateT=plantT+40
    if(!runtime.round?.defuses.some(d=>d.defused)){
      for(const frame of runtime.round?.bomb??[])if(frame.state==='gone'&&frame.t>plantT){detonateT=frame.t;break}
    }
    const remaining=Math.max(0,detonateT-t)
    // Game cadence: flat ~1.0 s while >10 s remain, then the CS2 taper.
    const interval=remaining>=10?1.0:Math.max(0.11,0.11+0.89*(remaining/10)**1.4)
    const phase=(t-plantT)/interval
    const blink=phase%1<0.55
    const glow=api.bombGlow
    if(glow){
      glow.visible=blink
      const model=api.bombMesh.userData.model as THREE.Group|undefined
      glow.position.set(0,model?6.5:10,0)
      ;(glow.material as THREE.SpriteMaterial).color.set('#ff2a1a')
      ;(glow.material as THREE.SpriteMaterial).opacity=1
    }
  } else if(bombFrame?.state==='gone'&&wasDefused&&showBomb){
    const glow=api.bombGlow
    if(glow){glow.visible=true;glow.position.set(0,ledY,0);glow.scale.setScalar(3.5);(glow.material as THREE.SpriteMaterial).opacity=0.9;(glow.material as THREE.SpriteMaterial).color.set('#3fd45f')}
  } else {
    if(api.bombGlow)api.bombGlow.visible=false
  }
  // Dropped defuse kits lying on the ground (label 'Defuse Kit' from the
  // parser's CItemDefuser samples). Persistent meshes keyed by item interval.
  if(runtime.round){
    const wanted=new Set<string>()
    for(const item of runtime.round.groundWeapons??[]){
      if(item.label!=='Defuse Kit'||t<item.startT||t>=item.endT)continue
      const key=`${item.startT.toFixed(2)}@${item.x.toFixed(0)},${item.y.toFixed(0)}`
      wanted.add(key)
      let mesh=api.kitMeshes.get(key)
      if(mesh&&mesh.userData.isFallback&&api.kitTemplate){
        // The real defuser model finished loading after this kit spawned as a
        // fallback pouch: swap it in place at the same position/rotation.
        api.scene.remove(mesh)
        mesh.traverse(o=>{const m=o as THREE.Mesh;if(m.isMesh){m.geometry.dispose();(m.material as THREE.Material).dispose()}})
        mesh=undefined
      }
      if(!mesh){
        ensureDefuserModel(api)
        mesh=makeDefuseKitMesh(api.kitTemplate ?? undefined)
        mesh.position.set(item.x,item.z+2,-item.y)
        mesh.rotation.y=((item.x*7+item.y*13)%360)*Math.PI/180
        api.scene.add(mesh)
        api.kitMeshes.set(key,mesh)
      }
      mesh.visible=true
    }
    for(const [key,mesh] of api.kitMeshes)if(!wanted.has(key))mesh.visible=false
  }
  for(const mesh of api.playerMeshes.values())mesh.visible=false
  for(const state of players){const mesh=api.playerMeshes.get(state.steamId);if(!mesh)continue;const connection=latestAtOrBefore(runtime.connectionHistory.get(state.steamId),demoTick);if(connection?.connected===false)continue;mesh.visible=state.alive;if(mode==='pov'&&state.steamId===id)mesh.visible=false;if(mesh.userData.side!==state.side){(mesh.material as THREE.MeshStandardMaterial).color.set(state.side==='CT'?'#75a9e7':'#e9a05e');mesh.userData.side=state.side;const silGroup=api.sil.meshes.get(state.steamId);if(silGroup)for(const child of silGroup.children)(child as THREE.Mesh).material=api.sil.materials[state.side]}const duck=state.duck??0;mesh.scale.y=1-0.25*duck;mesh.position.set(state.x,state.z+29*mesh.scale.y,-state.y);mesh.rotation.y=THREE.MathUtils.degToRad(state.yaw)}
  for(const object of api.trajectories.children){const line=object as THREE.Line;line.visible=t>=line.userData.startTime&&t<=line.userData.endTime+4}
  for(const [id,group] of api.sil.meshes){const pm=api.playerMeshes.get(id);if(!pm||!pm.visible){group.visible=false;continue}group.visible=true;group.position.copy(pm.position);group.quaternion.copy(pm.quaternion);group.scale.copy(pm.scale)}
  for(const smoke of api.smokes){const age=t-smoke.start,remaining=smoke.end-t;smoke.mesh.visible=age>=0&&remaining>0;if(smoke.mesh.visible)smoke.mesh.scale.setScalar(Math.min(1,Math.max(.01,age/1.1)))}
  // Watch-throw camera still follows the SELECTED path; the projectile
  // rendering below shows EVERY in-flight grenade in the round.
  let flight: { x:number;y:number;z:number } | null = null
  if(row&&row.path.points.length){const points=row.path.points,first=points[0],last=points[points.length-1];if(t>=first.t&&t<last.t){let next=firstPointAtOrAfter(points,t);if(next>=points.length)next=points.length-1;const a=points[Math.max(0,next-1)],b=points[next],f=THREE.MathUtils.clamp((t-a.t)/Math.max(.0001,b.t-a.t),0,1);flight={x:THREE.MathUtils.lerp(a.x,b.x,f),y:THREE.MathUtils.lerp(a.z,b.z,f),z:-THREE.MathUtils.lerp(a.y,b.y,f)}}}
  // All in-flight grenades: one pooled mesh per flying grenade path, real
  // model when loaded, yellow marker sphere while it isn't. The trajectory
  // grows progressively (drawRange) — the trail builds behind the grenade.
  for(const object of api.trajectories.children){
    const line=object as THREE.Line
    const inWindow=t>=line.userData.startTime&&t<=line.userData.endTime+4
    line.visible=inWindow
    if(inWindow&&line.userData.times){
      const times:number[]=line.userData.times
      let lo2=0,hi2=times.length;while(lo2<hi2){const mid=(lo2+hi2)>>>1;if(times[mid]<=t)lo2=mid+1;else hi2=mid}
      line.geometry.setDrawRange(0,lo2)
    }
  }
  // Bullet tracers: ray streaks from each shot the playhead just crossed.
  updateTracers(api,runtime,t)
  {
    const paths=runtime.round?.grenadePaths??[]
    for(let pi=0;pi<paths.length;pi++){
      const path=paths[pi],points=path.points
      if(points.length<2)continue
      const key=`${pi}`
      const first=points[0],last=points[points.length-1]
      const flying=t>=first.t&&t<last.t
      let mesh=api.projectilePool.get(key)
      if(!flying){if(mesh)mesh.visible=false;continue}
      // Interpolated flight position for this path.
      let next=firstPointAtOrAfter(points,t);if(next>=points.length)next=points.length-1
      const a=points[Math.max(0,next-1)],b=points[next],f=THREE.MathUtils.clamp((t-a.t)/Math.max(.0001,b.t-a.t),0,1)
      const pos={x:THREE.MathUtils.lerp(a.x,b.x,f),y:THREE.MathUtils.lerp(a.z,b.z,f),z:-THREE.MathUtils.lerp(a.y,b.y,f)}
      ensureProjectileModel(api, path.kind)
      if(!mesh){
        const template=api.projectileModels.get(path.kind)
        mesh=template?template.clone():api.projectile.clone()
        if(!template)mesh.userData.isFallbackSphere=true
        api.scene.add(mesh)
        api.projectilePool.set(key,mesh)
      } else if(mesh.userData.isFallbackSphere){
        // The real model finished loading after this path spawned its sphere:
        // swap in place.
        const template=api.projectileModels.get(path.kind)
        if(template){api.scene.remove(mesh);mesh=template.clone();api.scene.add(mesh);api.projectilePool.set(key,mesh)}
      }
      mesh.visible=true
      mesh.position.set(pos.x,pos.y,pos.z)
      mesh.rotation.set(t*2.7,t*1.9,t*1.3)
    }
    for(const [key,mesh] of api.projectilePool)if(!paths[Number(key)]||!(t>=paths[Number(key)].points[0].t&&t<paths[Number(key)].points[paths[Number(key)].points.length-1].t))mesh.visible=false
    api.projectile.visible=false
  }
  api.controls.enabled=mode==='free'
  // POV scope: target FOV derived deterministically from the recorded event
  // stream (see csHorizontalFovToVertical / playerZoomStage above), cached on
  // the runtime per round so scrubbing to any timestamp gives the identical
  // framing. Scoped snipers hide the viewmodel pass entirely (the game
  // replaces the gun with the scope overlay); AUG/SG556 ADS keeps it.
  let zoomStage = 0
  const zoomClass = weaponZoomClass(followed?.weapon)
  if (mode === 'pov' && runtime.round && followed?.alive && zoomClass.maxStages > 0) {
    const cache = runtime.zoomEventCache
    const index = cache?.round === runtime.round ? cache.index
      : (runtime.zoomEventCache = { round: runtime.round, index: playerEventIndex(runtime.round) }).index
    zoomStage = playerZoomStage(index.get(id) ?? [], id, t, followed.weapon, followed.alive, followed.scoped)
  }
  const csFov = zoomStage === 0 ? 90
    : zoomClass.sniper ? (zoomStage === 1 ? 40 : 15)
    : 45
  const targetVfov = csHorizontalFovToVertical(csFov)
  if (Math.abs(api.camera.fov - targetVfov) > 0.05) { api.camera.fov = targetVfov; api.camera.updateProjectionMatrix() }
  api.hideViewmodelForScope = mode === 'pov' && zoomStage > 0 && zoomClass.sniper
  if(mode==='pov'&&followed){// Crouch-aware eye height: 64u standing -> 46u fully crouched.
    // 1:1 CS2 camera: recorded m_pCameraServices.m_vecCsViewPunchAngle rides
    // on top of the eye angles (1.0x — recoil + flinch), roll applies with a
    // NEGATIVE sign (Source 2 +roll tilts clockwise around +X forward; the
    // three.js camera looks down -Z). A damped spring dips the eye ~1.8u on
    // the air -> ground edge (landing).
    const vp=followed.viewPunch
    const airNow=!!followed.air
    const landKey=`${runtime.round?.number??-1}|${id}`
    if(povLand.key!==landKey){povLand.key=landKey;povLand.air=airNow;povLand.off=0;povLand.vel=0}
    else if(demoDt>0){
      if(povLand.air&&!airNow){povLand.vel=-14}
      const kL=300,cL=2*Math.sqrt(kL)
      povLand.vel+=(-kL*povLand.off-cL*povLand.vel)*demoDt
      povLand.off+=povLand.vel*demoDt
    }
    povLand.air=airNow
    const eyeZ=64-18*(followed.duck??0)+povLand.off,exact=row?.path.throwerSteamId===id&&row.path.throw&&row.path.points[0]&&Math.abs(t-row.path.points[0].t)<.12?row.path.throw:undefined,pitch=THREE.MathUtils.clamp(THREE.MathUtils.degToRad((exact?.pitch??followed.pitch??0)+(vp?vp[0]:0)),-1.48,1.48),yaw=THREE.MathUtils.degToRad((exact?.yaw??followed.yaw)+(vp?vp[1]:0)),roll=THREE.MathUtils.degToRad(vp?vp[2]:0);camOrigin.set(followed.x,followed.z+eyeZ,-followed.y);camDir.set(Math.cos(pitch)*Math.cos(yaw),-Math.sin(pitch),-Math.cos(pitch)*Math.sin(yaw));api.camera.position.copy(camOrigin);api.camera.lookAt(camTarget.copy(camOrigin).add(camDir));if(roll)api.camera.rotateZ(-roll);api.controls.target.copy(camTarget.copy(camOrigin).addScaledVector(camDir,128))}
  if(mode==='follow'&&followed){const yaw=THREE.MathUtils.degToRad(followed.yaw),target=camTarget.set(followed.x,followed.z+34,-followed.y);api.camera.position.set(followed.x-Math.cos(yaw)*170,followed.z+125,-followed.y+Math.sin(yaw)*170);api.camera.lookAt(target);api.controls.target.copy(target)}
  if(mode==='tactical'){const target=followed?camTarget.set(followed.x,0,-followed.y):camTarget.set(0,0,0);api.camera.position.set(target.x+500,850,target.z+500);api.camera.lookAt(target);api.controls.target.copy(target)}
  if(mode==='free'&&api.lastMode!=='free'){
    // Anchor the free camera at the followed player's eye looking the way
    // they look, so entering free never inherits a stale camera pose (a
    // tactical top-down or an unloaded default at the map origin put it
    // arbitrarily far away). Without a followed player keep the pose.
    const yawF=THREE.MathUtils.degToRad(followed?.yaw??0),pitchF=THREE.MathUtils.clamp(THREE.MathUtils.degToRad(followed?.pitch??0),-1.48,1.48)
    camDir.set(Math.cos(pitchF)*Math.cos(yawF),-Math.sin(pitchF),-Math.cos(pitchF)*Math.sin(yawF))
    if(followed){camOrigin.set(followed.x,followed.z+64,-followed.y);api.camera.position.copy(camOrigin);api.camera.lookAt(camTarget.copy(camOrigin).add(camDir))}
    // Orbit pivot just ahead of the eye (~0.6m): left-drag then rotates
    // near in place like an FPS look, not around a point 350u ahead.
    api.camera.getWorldDirection(api.controls.target);api.controls.target.multiplyScalar(24).add(api.camera.position)
  }
  if(mode==='free'){api.camera.getWorldDirection(camForward).normalize();camRight.copy(camForward).cross(camUp).normalize();camMove.set(0,0,0);const keys=runtime.movementKeys.current;if(keys.has('w'))camMove.add(camForward);if(keys.has('s'))camMove.sub(camForward);if(keys.has('d'))camMove.add(camRight);if(keys.has('a'))camMove.sub(camRight);if(camMove.lengthSq()){camMove.normalize().multiplyScalar((keys.has('shift')?900:360)*dt);api.camera.position.add(camMove);api.controls.target.add(camMove)}}
  // First-person weapon viewmodels. The manager decides which registered
  // weapon (if any) the followed player is holding and drives its clips.
  // Use demoDt so animations freeze when paused and follow playback speed.
  // Followed-player motion metrics: frame-to-frame deltas on the interpolated
  // state, teleport-guarded; feeds the viewmodel's procedural bob/lag and the
  // POV landing dip.
  let motionPacket: VmMotion | undefined
  if (followed) {
    const mvKey = `${runtime.round?.number ?? -1}|${id}`
    const prev = povMotionPrev.prev
    const dtp = t - prev.t
    const jump = Math.hypot(followed.x - prev.x, followed.y - prev.y, followed.z - prev.z) > 200
    // Signed: a backward frame-step (",") feeds the same metrics reversed so
    // the weapon bob/sway runs backwards with the timeline instead of
    // resetting to a standing pose.
    if (prev.key === mvKey && dtp !== 0 && Math.abs(dtp) <= 0.5 && !jump) {
      const airNow = !!followed.air
      motionPacket = {
        horizSpeed: Math.min(300, Math.hypot(followed.x - prev.x, followed.y - prev.y) / Math.abs(dtp)),
        vz: (followed.z - prev.z) / dtp,
        air: airNow,
        duck: followed.duck ?? 0,
        dYaw: shortestAngleDeg(followed.yaw - prev.yaw) / dtp,
        dPitch: shortestAngleDeg((followed.pitch ?? 0) - prev.pitch) / dtp,
        zoomStage,
        landed: prev.air && !airNow,
      }
      povMotionPrev.prev = { key: mvKey, t, x: followed.x, y: followed.y, z: followed.z, yaw: followed.yaw, pitch: followed.pitch ?? 0, vz: motionPacket.vz, air: airNow }
    } else {
      motionPacket = { horizSpeed: 0, vz: 0, air: !!followed.air, duck: followed.duck ?? 0, dYaw: 0, dPitch: 0, zoomStage, landed: false }
      povMotionPrev.prev = { key: mvKey, t, x: followed.x, y: followed.y, z: followed.z, yaw: followed.yaw, pitch: followed.pitch ?? 0, vz: 0, air: !!followed.air }
    }
  }
  api.viewmodel?.update(t,demoDt,{mode,weapon:followed?.weapon,alive:!!followed?.alive,round:runtime.round,followId:runtime.followId||runtime.row?.path.throwerSteamId||'',side:followed?.side,onReady:()=>api.invalidate(),motion:motionPacket})
  // Render with the followed player's OWN viewmodel settings (the game
  // replicates viewmodel_fov + offsets on the pawn). Baseline = the Classic
  // preset (fov 68, offset 2.5/0/-1.5) which the rig's shipped transform is
  // calibrated to; other settings apply as deltas from it. FOV mapping: CS's
  // viewmodel_fov is horizontal at 4:3, three.js fov is vertical.
  const vmMeta = vmPlayerSettings.get(id)
  // Compare against the last applied VERTICAL fov (api.lastVmFov): comparing
  // against vmCamera.fov directly compared vertical against the stored
  // HORIZONTAL cs fov and never matched — updateProjectionMatrix ran every
  // frame.
  if (vmMeta && api.lastVmFov !== vmMeta.fov) {
    const csHalf = THREE.MathUtils.degToRad(vmMeta.fov) / 2
    const vfov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(csHalf) * 0.75))
    if (Math.abs(api.vmCamera.fov - vfov) > 0.05) { api.vmCamera.fov = vfov; api.vmCamera.updateProjectionMatrix() }
    api.lastVmFov = vmMeta.fov
  }
  if (vmMeta?.offset) {
    const [vx, vy, vz] = vmMeta.offset
    const px = 2.0 + (vx - 2.5), py = -2.4 + (vz + 1.5), pz = -vy
    const rt = viewmodelRuntime
    if (Math.abs(rt.position.x - px) > 0.001 || Math.abs(rt.position.y - py) > 0.001 || Math.abs(rt.position.z - pz) > 0.001) {
      rt.position.set(px, py, pz)
    }
  }
  api.lastMode=mode
}


export type SceneControllerDeps = {
  sceneApi: React.MutableRefObject<SceneApi | null>
  runtime: React.MutableRefObject<SceneRuntime>
  audioEngine: React.MutableRefObject<DemoAudio | null>
  fpsStats: React.MutableRefObject<FpsStats>
  playbackStep: React.MutableRefObject<((now:number)=>void)|null>
  radarMarkers: React.MutableRefObject<(()=>void)|null>
  renderPass: React.MutableRefObject<{pass1:{calls:number;tris:number};pass2:{calls:number;tris:number}} | null>
  onVmPreload: (v: {done:number;total:number} | null) => void
  onFpsDisplay: (v: {current:number;average:number}) => void
  onPickPlayer: (id: string) => void
}

/** Build the WebGL scene controller for `host`; returns the dispose function
 *  (StrictMode-safe: every GPU resource is created here and torn down there). */
export function createSceneController(hostEl: HTMLElement | null, deps: SceneControllerDeps): () => void {
  if (!hostEl) return () => {}
  const host = hostEl
    const scene = new THREE.Scene(); scene.background = new THREE.Color('#111923')
    // A tighter clip range improves depth-buffer precision on overlapping
    // map surfaces, reducing visible z-fighting without an FPS-heavy shader.
    // CS2's locked world FOV: 90° horizontal at 4:3 = 73.739° vertical
    // (three.js fov is vertical; CS widens horizontally on 16:9 from this).
    const camera = new THREE.PerspectiveCamera(73.739, 1, 1, 12000)
    // Dual-pass rendering, like the game: pass 1 renders the world with the
    // world camera, pass 2 renders ONLY the viewmodel with its own camera
    // (CS2's narrow viewmodel FOV) after clearing the depth buffer. The
    // viewmodel meshes live on layer 1, the world on layer 0.
    const vmCamera = new THREE.PerspectiveCamera(VIEWMODEL_CAMERA_FOV, 1, 1, 12000)
    vmCamera.layers.set(1)
    // The viewmodel lives in its own scene: the old dual-pass rendered the
    // whole WORLD scene with vmCamera and skipped layer-0 objects per object,
    // which still traversed + matrix-updated all 300+ map chunks every frame.
    // vmScene holds only the rig (10-30 objects).
    const vmScene = new THREE.Scene()
    vmScene.add(vmCamera)
    const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', alpha: false })
    renderer.autoClear = false
    // Silhouette target clears to (0,0,0,0): alpha 0 marks "no player here"
    // for the X-ray outline composite.
    renderer.setClearColor(0x000000, 0)
    // Static map is never shadowed (baked lighting): keep the shadow pass off.
    renderer.shadowMap.enabled = false
    const controls=new OrbitControls(camera,renderer.domElement);controls.enabled=false;controls.enableDamping=true;controls.dampingFactor=.08;controls.addEventListener('change',()=>{if(controls.enabled)api.invalidate()})
    renderer.setPixelRatio(1); renderer.outputColorSpace = THREE.SRGBColorSpace
    // A frame is TWO render() calls (world pass + viewmodel pass); autoReset
    // would report only the second. We reset per frame in render() and report
    // the passes separately in the FPS log.
    renderer.info.autoReset = false
    host.appendChild(renderer.domElement)
    const hemi = new THREE.HemisphereLight(0xcce4ff, 0x35302a, 2.1)
    scene.add(hemi)
    const sun = new THREE.DirectionalLight(0xffe5c4, 2.3); sun.position.set(-700, 1500, 800); scene.add(sun)
    // Lights illuminate both passes (world layer 0 + viewmodel layer 1).
    hemi.layers.enable(1); sun.layers.enable(1)
    // No RoomEnvironment IBL: the map materials are Lambert (no env sampling)
    // and every other mesh below is Lambert too — the PMREM pass only cost
    // startup time and shader permutations nothing used.
    const player = new THREE.Mesh(new THREE.CapsuleGeometry(12, 48, 4, 8), new THREE.MeshLambertMaterial({ color: '#4de1c1' }))
    scene.add(player)
    const playerGroup=new THREE.Group();scene.add(playerGroup)
    const playerMeshes=new Map<string,THREE.Mesh>()
    const projectile = new THREE.Mesh(new THREE.SphereGeometry(7,12,8),new THREE.MeshLambertMaterial({color:'#f0c56e',emissive:'#5c3512'})); projectile.visible=false; scene.add(projectile)
    const projectileModels=new Map<string,THREE.Mesh>()
    // In-flight grenade meshes, one pool entry per flying grenade path
    // (key `${pathIndex}`): clones of the per-kind body model, or the yellow
    // marker sphere while that kind's GLB is still loading.
    const projectilePool=new Map<string,THREE.Object3D>()
    function resize() {
      const w = host.clientWidth, h = host.clientHeight
      if (!w || !h) return
      renderer.setSize(w, h, false)
      camera.aspect = w / h; camera.updateProjectionMatrix()
      vmCamera.aspect = w / h; vmCamera.updateProjectionMatrix()
      hudViewport.w = w; hudViewport.h = h // the label badge sprites' ortho frustum
      deps.sceneApi.current?.invalidate()
    }
    const observer = new ResizeObserver(resize); observer.observe(host); resize()
    const trajectories=new THREE.Group();scene.add(trajectories)
    // World bomb: dark box fallback (replaced by the c4.glb body when it
    // loads). The blinking LED is the game's own c4_bomb_led_cookie texture
    // on an additive sprite, created by ensureBombModel(); a fixed reference
    // height marks where the LED sits (real model ~6.5u, box fallback 10u).
    const bombGroup = new THREE.Group()
    const bombBox = new THREE.Mesh(new THREE.BoxGeometry(20, 8, 14), new THREE.MeshLambertMaterial({ color: '#3a3a36' }))
    bombBox.position.y = 4
    bombBox.name = 'bomb-fallback'
    bombGroup.add(bombBox)
    bombGroup.visible = false
    bombGroup.userData.ledY = 10
    scene.add(bombGroup)
    // Warm the world bomb model so the box fallback shows for at most one frame.
    const sil = makeSilhouetteRig()
    // Composite quad camera: the quad's vertex shader ignores camera
    // matrices; any camera satisfies renderer.render.
    const compositeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
    const silhouetteResizeVec = new THREE.Vector2()
    const api:SceneApi = { scene, camera, renderer, controls, mesh: null, collisionMesh: null, player, playerGroup, playerMeshes, trajectories, projectile, projectileModels, projectilePool, smokes:[], raf: 0,lastFrameAt:performance.now(),lastMode:'',invalidate:()=>{}, viewmodel:null, vmCamera, labelPlayers:[], labelFollowId:'', labelFollowedSide:null, labelNames:new Map(), bombCarrierId:undefined,lastDemoT:-1, lastVmFov:-1, hideViewmodelForScope:false, bombMesh: bombGroup, bombGlow: null, kitTemplate: null, kitMeshes: new Map(), detailCullMeshes: [], pvs: null, vmScene, sil }
    if(typeof window!=='undefined'){(window as any).__sceneApi=api;(window as any).__THREE=THREE} // TEMP-DEBUG
        ensureBombModel(api)
    // Warm the defuser kit model too, so the first dropped kit never waits on
    // a network fetch that starts only when a CT with a kit dies.
    ensureDefuserModel(api)
    deps.sceneApi.current = api
    // Weapon viewmodels: the manager attaches loaded models to the camera
    // itself (camera must be in the scene graph for children to render).
    const viewmodels = new ViewmodelManager()
    // Frame-perfect CNmSoundEvents (.vnmclip m_events) -> POV foley audio.
    // Only the followed player's clips while POV + playing; the soundevents
    // runtime applies each event's authored volume, so no cue-table gain.
    viewmodels.setSoundHandler((soundevent) => {
      const rt = deps.runtime.current
      if (rt.playing && rt.cameraMode === 'pov') deps.audioEngine.current?.playSoundevent(soundevent, { local: true })
    })
    // KTX2 decode support must be probed before any viewmodel loads.
    initKTX2(renderer)
    api.viewmodel = viewmodels
    viewmodels.attach(vmCamera)
    // The vm scene needs its own lights (objects can only be in one parent;
    // the world hemi+sun stay with `scene`). Same direction/intensity as the
    // world pair, and enabled on the viewmodel layer.
    const vmHemi = new THREE.HemisphereLight(0xcce4ff, 0x35302a, 2.1)
    vmHemi.layers.enable(1); vmScene.add(vmHemi)
    const vmSun = new THREE.DirectionalLight(0xffe5c4, 2.3); vmSun.position.set(-700, 1500, 800)
    vmSun.layers.enable(1); vmScene.add(vmSun)
    // Eagerly load every weapon model behind a startup loading screen so
    // demo playback never stalls on a first-time load (each GLB now carries
    // both arm sets, ~10-20 MB; ensure() reuses the same promises, so lazy
    // loads during playback become cache hits).
    deps.onVmPreload({ done: 0, total: Object.keys(WEAPON_VIEWMODELS).length })
    // The boot splash window (Rust side) listens on the event bus: it shows
    // this progress and closes itself + shows the main window on done. ALL
    // model work happens here behind the splash — bytes first, then actual
    // construction — so the demo-select screen starts with zero background
    // work and never hitches on a first weapon use.
    const emitEvent=(event:string,payload?:unknown)=>{if((window as Window&{__TAURI_INTERNALS__?:unknown}).__TAURI_INTERNALS__){void import('@tauri-apps/api/event').then(m=>m.emit(event,payload)).catch(()=>{})}}
    // Warm the FULL viewmodel set behind the splash: textures are now
    // 1024/512 (~9.4 MB decoded per gun, ~460 MB total), so the old 8-gun
    // clamp is only needed for machines that REPORT low memory. WebKitGTK
    // never reports deviceMemory (undefined) — that means capable, not 8 GB.
    const navMem=(navigator as Navigator&{deviceMemory?:number}).deviceMemory
    const lowRam=navMem!==undefined&&navMem<=4
    const loadTotal=lowRam ? 8 : Object.keys(WEAPON_VIEWMODELS).length
    const warmTotal=lowRam?8:loadTotal
    const grandTotal=loadTotal+warmTotal
    emitEvent('vm-preload-progress',{done:0,total:grandTotal,phase:'load'})
    void viewmodels.preloadAll((d) => {
      deps.onVmPreload({ done: d, total: grandTotal })
      emitEvent('vm-preload-progress',{done:d,total:grandTotal,phase:'load'})
    }, lowRam).then(() => {
      // Bytes are in RAM; now actually parse/build each viewmodel, still
      // behind the splash. Throttled in warmupAll so the UI stays live.
      return viewmodels.warmupAll((d) => {
        const done=loadTotal+d
        deps.onVmPreload({ done, total: grandTotal })
        emitEvent('vm-preload-progress',{done,total:grandTotal,phase:'build'})
      },lowRam)
    }).finally(() => {
      deps.onVmPreload(null)
      emitEvent('vm-preload-progress',{done:grandTotal,total:grandTotal,phase:'build'})
      emitEvent('vm-preload-done')
    })
    let pointerId=-1,startX=0,startY=0
    const onDown=(e:PointerEvent)=>{if(deps.runtime.current.cameraMode!=='pov'||e.button!==0)return;pointerId=e.pointerId;startX=e.clientX;startY=e.clientY;renderer.domElement.setPointerCapture(e.pointerId);e.preventDefault()}
    const onUp=(e:PointerEvent)=>{if(pointerId===e.pointerId){const clicked=Math.hypot(e.clientX-startX,e.clientY-startY)<6;pointerId=-1;if(renderer.domElement.hasPointerCapture(e.pointerId))renderer.domElement.releasePointerCapture(e.pointerId);if(clicked){const rect=renderer.domElement.getBoundingClientRect(),pointer=new THREE.Vector2((e.clientX-rect.left)/rect.width*2-1,-((e.clientY-rect.top)/rect.height)*2+1),picker=new THREE.Raycaster();picker.setFromCamera(pointer,camera);const hit=picker.intersectObjects([...api.playerMeshes.values()],true).find(item=>item.object.visible);if(hit){for(const[id,root]of api.playerMeshes){if(hit.object===root||root.children.includes(hit.object as THREE.Object3D)){deps.onPickPlayer(id);break}}}}}}
    renderer.domElement.style.touchAction='none';renderer.domElement.addEventListener('pointerdown',onDown);renderer.domElement.addEventListener('pointerup',onUp);renderer.domElement.addEventListener('pointercancel',onUp)
    let lastMarkerAt=0
    const render = () => {
      const runtimeProbe=deps.runtime.current
      // Decide the loop continuation FIRST and hold a non-zero api.raf for
      // the whole frame: OrbitControls.update() fires its 'change' event
      // mid-render (damping reacts to the manual WASD camera move), and an
      // invalidate() seeing raf==0 there would spawn a SECOND parallel
      // render loop — every WASD frame rendered twice, the free camera's
      // stutter. Schedule-first makes invalidate() a no-op mid-frame.
      const keepLooping=runtimeProbe.playing||(runtimeProbe.cameraMode==='free'&&runtimeProbe.movementKeys.current.size>0)
      if(keepLooping)api.raf=requestAnimationFrame(render)
      else api.raf=0
      const now=performance.now(),dt=Math.min(.05,(now-api.lastFrameAt)/1000),runtime=deps.runtime.current
      const frameMs=Math.max(0,now-api.lastFrameAt)
      api.lastFrameAt=now
      // Seek/frame-step while paused (,/. keys, the scrub slider): demoDt=0
      // freezes the viewmodel mixer mid-action, so the pose stayed stuck at
      // the clip's start until play was pressed. Advance the animation clocks
      // by the demo-time delta exactly once per stepped frame.
      const pausedSeekDelta=runtime.playing?0:Math.max(-5,Math.min(5,runtime.timeRef.current-api.lastDemoT))
      const demoDt=runtime.playing?dt*runtime.speed:pausedSeekDelta
      api.lastDemoT=runtime.timeRef.current
      // Per-stage frame timing for the FPS log (only while monitoring).
      const stats=deps.fpsStats.current
      const measure=runtime.fpsEnabled&&stats.enabled
      // Advance playback first (merged loop): time, audio cues, damage
      // markers, kill-cam handoff. updateSceneFrame below then samples the
      // post-advance clock in the same frame. Timed as its own stage —
      // before this was measured, ~19 ms/frame hid inside it (audio
      // listener sampling, cue scans, HUD signature).
      const tStep=measure?performance.now():0
      deps.playbackStep.current?.(now)
      if(measure)pushStage(stats.stageMs.step,performance.now()-tStep)
      const tScene=measure?performance.now():0
      updateSceneFrame(api,runtime,dt,demoDt);if(controls.enabled)controls.update()
      if(measure)pushStage(stats.stageMs.scene,performance.now()-tScene)
      // Detail-only distance cull (mapChunks): MASK + small-prop chunks drop
      // past ~2400u — a plain sphere test against the camera position, after
      // the camera pose is final and before the world pass. Structural
      // geometry is untouched, so long sightlines stay sharp with no fog.
      const cullMeshes=api.detailCullMeshes
      if(cullMeshes.length){
        const px=camera.position.x,py=camera.position.y,pz=camera.position.z
        for(const entry of cullMeshes){
          const dx=entry.x-px,dy=entry.y-py,dz=entry.z-pz
          entry.mesh.visible=dx*dx+dy*dy+dz*dz<entry.r2
        }
      }
      // PVS: conservative cell occlusion for structural chunks (budgeted,
      // cached per 300x160x300u cell — cheap steady-state).
      api.pvs?.update(camera.position.x,camera.position.y,camera.position.z)
      // Radar markers at 30 Hz (registered by the marker effect).
      if(now-lastMarkerAt>=33){lastMarkerAt=now;deps.radarMarkers.current?.()}
      // Dual pass: world, then depth-cleared viewmodel pass. The viewmodel
      // camera rides the world camera's pose (the rig is parented to it);
      // the viewmodel meshes mark themselves onto layer 1 at load time.
      vmCamera.position.copy(camera.position); vmCamera.quaternion.copy(camera.quaternion)
      renderer.info.reset()
      renderer.clear()
      const tWorld=measure?performance.now():0
      renderer.render(scene,camera)
      if(measure)pushStage(stats.stageMs.world,performance.now()-tWorld)
      // World-pass draw stats BEFORE the X-ray pass — renderer.info resets
      // per render() call, so reading after the silhouette renders would
      // report the composite quad's counts instead.
      const pass1Calls=renderer.info.render.calls, pass1Tris=renderer.info.render.triangles
      // X-ray silhouette pass: coverage into the offscreen target, then the
      // outline composite over the world render (vm/hud draw on top of it).
      if(runtime.xrayEnabled){
        renderer.getDrawingBufferSize(silhouetteResizeVec)
        if(sil.target.width!==silhouetteResizeVec.x||sil.target.height!==silhouetteResizeVec.y)sil.target.setSize(silhouetteResizeVec.x,silhouetteResizeVec.y)
        const ut=sil.compositeMaterial.uniforms.uTexel.value as THREE.Vector2
        ut.set(1/silhouetteResizeVec.x,1/silhouetteResizeVec.y)
        // The world pass's scene.background resets the WebGL clear alpha to
        // 1.0 — the target must clear to alpha 0 or the composite's
        // `if (c.a >= 0.5) discard` drops EVERY pixel (no outlines).
        renderer.setClearColor(0x000000, 0)
        renderer.setRenderTarget(sil.target)
        renderer.clear()
        renderer.render(sil.scene,camera)
        renderer.setRenderTarget(null)
        renderer.render(sil.compositeScene,compositeCamera)
      }
      // The scene background would be repainted by the second render call
      // and wipe the world pass — suppress it for the viewmodel pass.
      const sceneBackground = scene.background
      scene.background = null
      // Scoped snipers render no viewmodel pass at all (the scope overlay
      // replaces the gun, like the game).
      const tVm=measure?performance.now():0
      if (!api.hideViewmodelForScope) {
        renderer.clearDepth()
        renderer.render(vmScene,vmCamera)
      }
      if(measure)pushStage(stats.stageMs.vm,performance.now()-tVm)
      scene.background = sceneBackground
      const infoNow=renderer.info.render
      // Only read when the FPS overlay is on; skip the object churn otherwise.
      if(runtime.fpsEnabled)deps.renderPass.current={pass1:{calls:pass1Calls,tris:pass1Tris},pass2:{calls:infoNow.calls-pass1Calls,tris:infoNow.triangles-pass1Tris}}
      if(measure){stats.frames++;stats.sampleFrames++;if(stats.rafIntervals.length<480)stats.rafIntervals.push(frameMs);if(runtime.playing){stats.playingFrames++;stats.playingMs+=frameMs;const clockTime=runtime.timeRef.current;if(stats.lastClockTime===null)stats.lastClockTime=clockTime;else if(clockTime>stats.lastClockTime){stats.playbackClockAdvances++;stats.playbackTimelineDelta+=clockTime-stats.lastClockTime;stats.lastClockTime=clockTime}else if(clockTime===stats.lastClockTime)stats.playbackClockSameRenders++}else{stats.pausedFrames++;stats.pausedMs+=frameMs;stats.lastClockTime=null}const sampleMs=now-stats.sampleStart;if(sampleMs>=500){stats.current=stats.sampleFrames*1000/sampleMs;stats.average=stats.frames*1000/Math.max(1,now-stats.startedAt);stats.min=Math.min(stats.min,stats.current);stats.max=Math.max(stats.max,stats.current);stats.sampleFrames=0;stats.sampleStart=now;deps.onFpsDisplay({current:stats.current,average:stats.average})}}
      if(runtime.fpsEnabled&&stats.enabled&&runtime.playing&&runtime.round){
        const round=runtime.round,poseFrame=motionFrameAt(round,runtime.timeRef.current)
        const fallbackFrames=round.frames;let lo=0,hi=fallbackFrames.length;while(lo<hi){const mid=(lo+hi)>>>1;if(fallbackFrames[mid].t<=runtime.timeRef.current)lo=mid+1;else hi=mid}
        const fallback=fallbackFrames[Math.max(0,lo-1)]
        const tick=poseFrame?.tick??fallback?.tick
        if(tick!==undefined){
          if(stats.lastMotionRound!==round.number){stats.lastMotionRound=round.number;stats.lastMotionTick=null}
          if(stats.lastMotionTick===null){stats.motionTickTransitions++}
          else if(tick===stats.lastMotionTick){stats.repeatedPoseFrames++}
          else if(tick>stats.lastMotionTick){stats.motionTickTransitions++;stats.skippedMotionTicks+=Math.max(0,tick-stats.lastMotionTick-1)}
          stats.lastMotionTick=tick
        }
        const id=runtime.followId||runtime.row?.path.throwerSteamId||''
        const motionPlayer=poseFrame?.players.find(player=>player.steamId===id)
        const fallbackPlayer=motionPlayer?undefined:fallback?.players.find(player=>player.steamId===id)
        const followed=motionPlayer??fallbackPlayer
        const transform=followed?[followed.x,followed.y,followed.z,followed.yaw,followed.pitch].join(','):null
        if(id!==stats.lastFollowId){stats.lastFollowId=id;stats.lastFollowTransform=transform}
        else if(transform&&stats.lastFollowTransform&&transform!==stats.lastFollowTransform)stats.followedTransformChanges++
        stats.lastFollowTransform=transform
      }
      // HUD pass: pre-rendered player badge sprites in a tiny ortho scene.
      // Replaces the full-viewport 2D overlay canvas (its per-frame clear +
      // redraw AND WebKit's ~4 MB layer composite are gone); the BVH wall
      // probe stays cached/staggered per player (labelOcclusionCache).
      const tLabels=measure?performance.now():0
      updatePlayerLabels(api,runtime)
      renderer.clearDepth()
      renderer.render(hudScene,hudCamera)
      if(measure)pushStage(stats.stageMs.labels,performance.now()-tLabels)
      // Unaccounted remainder (GC/IPC/compositor/idle-wait vs the rAF gap).
      if(measure){const s=stats.stageMs,n=s.step.length-1;pushStage(s.other,Math.max(0,frameMs-(s.step[n]+s.scene[n]+s.world[n]+s.vm[n]+s.labels[n])))}

      // Continuous loop only while there is motion (playback or free-camera
      // input); a paused/idle scene renders on invalidate() alone. The
      // next-frame decision already happened at the top of render().
    }
    api.invalidate=()=>{if(!api.raf)api.raf=requestAnimationFrame(render)}
    // Audio wall occlusion: multi-point MeshBVH probe against the solid map
    // collision mesh (CS2 space from/to converted into the scene's (x, z, -y)).
    // Reads api.collisionMesh live so it follows map loads. Three probes (the
    // listener ear plus two lateral ear offsets) return a blocked fraction:
    // partial/edge occlusion now keeps the high-mids instead of the old
    // binary single-ray brickwall. near = 8 keeps wall geometry touching the
    // camera eye from self-occluding.
    audioRaycaster.near = 8
    deps.audioEngine.current?.setOccluder((from,to)=>{
      const mesh=api.collisionMesh ?? api.mesh
      if(!mesh)return 0
      audioFrom.set(from.x,from.z??0,-from.y)
      audioTo.set(to.x,to.z??0,-to.y)
      audioDir.copy(audioTo).sub(audioFrom)
      const dist=audioDir.length()
      if(dist<=12)return 0
      audioDir.multiplyScalar(1/dist)
      // Horizontal right vector (cross(dir, up)) for the lateral ears;
      // near-vertical source direction (ladders, drop spots) has no
      // meaningful horizontal right — skip the ear offsets.
      audioRight.set(audioDir.z,0,-audioDir.x)
      const rightLen=Math.hypot(audioRight.x,audioRight.z)
      if(rightLen>0.05)audioRight.multiplyScalar(1/rightLen)
      const probes=rightLen>0.05?[0,14,-14]:[0]
      let blocked=0
      for(const off of probes){
        audioFrom.set(from.x,from.z??0,-from.y).addScaledVector(audioRight,off)
        audioDir.copy(audioTo).sub(audioFrom).normalize()
        audioRaycaster.set(audioFrom,audioDir)
        audioRaycaster.far=dist
        audioHits.length=0
        audioRaycaster.intersectObject(mesh,true,audioHits)
        if(audioHits.length>0&&audioHits[0].distance<dist-12)blocked++
      }
      audioRaycaster.far=Infinity
      return blocked/probes.length
    })
    api.invalidate()
    return () => { cancelAnimationFrame(api.raf);deps.audioEngine.current?.setOccluder(null);observer.disconnect();renderer.domElement.removeEventListener('pointerdown',onDown);renderer.domElement.removeEventListener('pointerup',onUp);renderer.domElement.removeEventListener('pointercancel',onUp);controls.dispose();disposeSilhouetteRig(sil);renderer.dispose();host.removeChild(renderer.domElement);api.kitTemplate?.geometry.dispose();(api.kitTemplate?.material as THREE.Material|undefined)?.dispose();api.kitTemplate=null;api.kitMeshes.clear();resetKitModelLoad();deps.sceneApi.current=null }

}
