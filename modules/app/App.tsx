import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { crosshairDrawing, decodeCrosshair, fitCrosshair } from '@setposgg/cs2-crosshair'
import { crosshairToCanvas } from '@setposgg/cs2-crosshair/renderers'
import type { Replay, ReplaySummary, Round, RoundMeta, GrenadePath, PlayerState, PlayerMotion, PlayerConnectionEvent, KillEvent, MotionFrame, GameEvent, ThrowIndexEntry, BombKeyframe, PlayerMeta } from './schema'
import { radarCalibration, radarPoint } from './mapCalibration'
import { decodeMsgpack } from './msgpack'
import { ViewmodelManager, viewmodelRuntime, WEAPON_VIEWMODELS, VIEWMODEL_CAMERA_FOV, type VmMotion } from './viewmodel'
import { initKTX2, makeGltfLoader } from './viewmodelArms'
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh'
import { chunkMapMeshes, convertMapMaterial, findMapLights, ChunkPvs } from './mapChunks'
import type { DetailCullEntry } from './mapChunks'

// ---- parse cache (Tauri) ----------------------------------------------------
// The parsed replaySummary (MessagePack) + voice blob live on disk keyed by the demo
// file's identity; re-opening the same demo skips parsing entirely. Bump
// SCHEMA_TAG whenever the Replay format changes so stale entries stop matching.
// 7: groundWeapons now carry dropped Defuse Kits and planted C4 keyframes
// take the exact CPlantedC4 entity origin.
const SCHEMA_TAG='replay2-msgpack-8'
const cacheKeyFor=(name:string,size:number,modified:number)=>`${SCHEMA_TAG}|${name}|${size}|${modified}`
type TauriInvoke=(cmd:string,args?:unknown)=>Promise<unknown>
import { DemoAudio, gunSoundCue, grenadeSoundCue, footstepCue, jumpCue, landCue, handlingCues, c4PlantCue, c4PlantedCue, c4BeepSchedule, c4DefuseCue, c4ExplosionCue, weaponSoundevent, killSoundCue, setAudioMap } from './demoAudio'
import type { Side } from './schema'
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js'

const KNIFE_ACTIVE = new Set(['Faca','Bayonet Knife','Bowie Knife','Butterfly Knife','Classic Knife','Falchion Knife','Flip Knife','Gut Knife','Huntsman Knife','Karambit','Kukri Knife','M9 Bayonet','Navaja Knife','Nomad Knife','Paracord Knife','Shadow Daggers','Skeleton Knife','Stiletto Knife','Survival Knife','Talon Knife','Ursus Knife'])
// Spectator card weapon label: keep specific knife names so each knife gets
// its own icon (the team rosters use rosterGun, which still flattens knives).
function rosterWeapon(player: PlayerState) { if(player.weapon==='Faca') return player.side==='T'?'knife_t':'knife'; return player.weapon||player.primary||'--' }
function rosterGun(player: PlayerState) { const active=player.weapon||''; return player.primary || ((['Smoke','Flash','HE','Molotov','Incendiary','Decoy','C4','Knife','Zeus'].includes(active)||KNIFE_ACTIVE.has(active))?'--':active||'--') }
function equipmentIcon(label:string) {
  const value=label.toLowerCase().replace(/^weapon[_-]?/,'').replace(/[^a-z0-9]+/g,'')
  const aliases:Record<string,string>={
    'ak47':'ak47',
    // knives: raw demo strings (knife_butterfly …) and label slugs both land here
    'knifebutterfly':'knife_butterfly','butterflyknife':'knife_butterfly',
    'bayonetknife':'bayonet','bayonet':'bayonet','m9bayonet':'knife_m9_bayonet','knifem9':'knife_m9_bayonet',
    'karambit':'knife_karambit','bowieknife':'knife_bowie','knifebowie':'knife_survival_bowie',
    'falchionknife':'knife_falchion','flipknife':'knife_flip','gutknife':'knife_gut',
    'huntsmanknife':'knife_tactical','kukriknife':'knife_kukri','navajaknife':'knife_gypsy_jackknife',
    'nomadknife':'knife_canis','paracordknife':'knife_cord','shadowdaggers':'knife_push',
    'skeletonknife':'knife_skeleton','stilettoknife':'knife_stiletto','survivalknife':'knife_outdoor',
    'ursusknife':'knife_ursus','classic':'knife_css','classicknife':'knife_css',
    'knifecss':'knife_css','knifecanis':'knife_canis','knifeoutdoor':'knife_outdoor',
    'knifem9bayonet':'knife_m9_bayonet','knifeflicflac':'knife_flip',
    'survivalbowie':'knife_survival_bowie','gypsyjackknife':'knife_gypsy_jackknife',
    'talonknife':'knife_widowmaker','widowmaker':'knife_widowmaker',
    'knifeursus':'knife_ursus','knifestiletto':'knife_stiletto',
    'knifeskeleton':'knife_skeleton','knifepush':'knife_push','knifecord':'knife_cord',
    'knifekarambit':'knife_karambit','knifekukri':'knife_kukri','knifegypsyjackknife':'knife_gypsy_jackknife',
    'knifesurvivalbowie':'knife_survival_bowie','knifefalchion':'knife_falchion','knifeflip':'knife_flip',
    'knifegut':'knife_gut','knifetactical':'knife_tactical','knifegg':'knifegg',
    'm4a1':'m4a1','m4a1s':'m4a1_silencer','m4a4':'m4a1','usp':'usp_silencer','usps':'usp_silencer','uspsilencer':'usp_silencer','usp-s':'usp_silencer','glock18':'glock','glock':'glock','dualberettas':'elite','berettas':'elite','p2000':'hkp2000','hkp2000':'hkp2000','five-seven':'fiveseven','fiveseven':'fiveseven','five7':'fiveseven','cz75':'cz75a','cz75a':'cz75a','mp5':'mp5sd','mp5sd':'mp5sd','sg553':'sg556','sg556':'sg556','ssg08':'ssg08','scout':'ssg08','he':'hegrenade','hegrenade':'hegrenade','grenade':'hegrenade','flash':'flashbang','flashbang':'flashbang','smoke':'smokegrenade','smokegrenade':'smokegrenade','molotov':'molotov','incendiary':'incgrenade','incgrenade':'incgrenade','fire':'molotov','decoy':'decoy','c4':'c4','bomb':'c4','knife':'knife','knifet':'knife_t','knifect':'knife','faca':'knife','zeus':'taser','taser':'taser','awp':'awp','aug':'aug','famas':'famas','galilar':'galilar','galil':'galilar','m249':'m249','negev':'negev','nova':'nova','p250':'p250','deagle':'deagle','deserteagle':'deagle','tec9':'tec9','mp7':'mp7','mp9':'mp9','mac10':'mac10','ump45':'ump45','p90':'p90','bizon':'bizon','xm1014':'xm1014','mag7':'mag7','sawedoff':'sawedoff','revolver':'revolver','scar20':'scar20','g3sg1':'g3sg1','m4a1silencer':'m4a1_silencer','m4a1silenced':'m4a1_silencer'
  }
  const file=aliases[value]??aliases[label.toLowerCase().replace(/[^a-z0-9]/g,'')]
  return file?`/icons/cs2/${file}.svg`:null
}
const typeName: Record<string, string> = { smoke: 'Smoke', fire: 'Molotov / Incendiary', he: 'HE grenade', flash: 'Flashbang', decoy: 'Decoy' }
const kindColor: Record<string, string> = { smoke: '#8fa6b3', fire: '#ff7449', he: '#e8b552', flash: '#f0e58b', decoy: '#ab83df' }
function KillfeedIcon({file,label}:{file:string;label:string}) { return <img className="killfeed-icon" src={`/icons/cs2/${file}.svg`} alt={label} title={label}/> }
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
type SilhouetteRig = {
  scene: THREE.Scene
  materials: Record<'CT' | 'T', THREE.ShaderMaterial>
  target: THREE.WebGLRenderTarget
  compositeMaterial: THREE.ShaderMaterial
  compositeScene: THREE.Scene
  meshes: Map<string, THREE.Group>
}
// Offscreen target the silhouette meshes render into; 1x1 until the first
// X-ray frame sizes it to the drawing buffer.
function makeSilhouetteRig(): SilhouetteRig {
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
function disposeSilhouetteRig(rig: SilhouetteRig) {
  for (const group of rig.meshes.values()) rig.scene.remove(group)
  rig.meshes.clear()
  rig.target.dispose()
  rig.compositeMaterial.dispose()
  rig.materials.CT.dispose()
  rig.materials.T.dispose()
}
function createSilhouetteMeshes(id: string, side: 'CT' | 'T', mesh: THREE.Mesh, rig: SilhouetteRig) {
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
function removeSilhouetteMeshes(id: string, rig: SilhouetteRig) {
  const sil = rig.meshes.get(id)
  if (!sil) return
  rig.scene.remove(sil)
  rig.meshes.delete(id)
}
type ThrowRow = { roundIndex: number; meta: RoundMeta; path: GrenadePath; index: number }
type HudPlayerState = PlayerState & { disconnected?: boolean }
type SmokeCloud = { mesh: THREE.Mesh; start: number; end: number }
type GrenadeImpact = Extract<Round['events'][number], { type: 'grenade' }>
type ErrorDiagnostic = { fileName:string; fileSize:number|null; fileLastModified:string; stage:string; progressPercent:number; errorName:string; errorStack:string; message:string; occurredAt:string }
type FpsStats = { enabled:boolean; startedAt:number; endedAt:number; sampleStart:number; sampleFrames:number; frames:number; current:number; average:number; min:number; max:number; playingFrames:number; playingMs:number; pausedFrames:number; pausedMs:number; motionTickTransitions:number; repeatedPoseFrames:number; skippedMotionTicks:number; followedTransformChanges:number; playbackClockAdvances:number; playbackClockSameRenders:number; playbackTimelineDelta:number; lastClockTime:number|null; lastMotionRound:number|null; lastMotionTick:number|null; lastFollowId:string; lastFollowTransform:string|null; rafIntervals:number[]; stageMs:{scene:number[];world:number[];vm:number[];labels:number[];step:number[];other:number[]} }
// Per-stage frame-time samples (ms): scene = updateSceneFrame + camera,
// world = first renderer.render, vm = viewmodel pass, labels = 2D overlay.
// Capped at 480 samples like rafIntervals; p95/avg printed by copyFpsLog.
const FPS_STAGE_CAP = 480
function pushStage(bucket:number[],ms:number){if(bucket.length<FPS_STAGE_CAP)bucket.push(ms)}
function stageLines(stats:FpsStats):string[]{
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
// Per-player viewmodel settings (steamId -> fov + offsets), refilled whenever
// a replaySummary loads; the render loop applies the followed player's own framing.
const vmPlayerSettings = new Map<string, { fov: number; offset: [number, number, number] }>()

type SceneApi = { scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; controls: OrbitControls; mesh: THREE.Object3D | null; collisionMesh: THREE.Mesh | null; player: THREE.Mesh; playerGroup: THREE.Group; playerMeshes: Map<string, THREE.Mesh>; trajectories: THREE.Group; projectile: THREE.Mesh; projectileModels: Map<string, THREE.Mesh>; projectilePool: Map<string, THREE.Object3D>; smokes: SmokeCloud[]; raf: number; lastFrameAt:number; lastMode:string; invalidate:()=>void; viewmodel: ViewmodelManager | null; vmCamera: THREE.PerspectiveCamera; labelPlayers: PlayerState[]; labelFollowId: string; labelFollowedSide: 'CT'|'T'|null; labelNames: Map<string,{name:string;compColor?:number}>; bombCarrierId: string|undefined; lastDemoT: number; lastVmFov: number; hideViewmodelForScope: boolean; bombMesh: THREE.Group; bombGlow: THREE.Sprite|null; kitTemplate: THREE.Mesh|null; kitMeshes: Map<string, THREE.Group>; detailCullMeshes: DetailCullEntry[]; pvs: ChunkPvs|null; vmScene: THREE.Scene; sil: SilhouetteRig }
type SceneRuntime = { round?: Round; row?: ThrowRow; timeRef: React.MutableRefObject<number>; cameraMode: string; followId: string; playing: boolean; speed:number; fpsEnabled:boolean; xrayEnabled:boolean; lookOffset:React.MutableRefObject<{yaw:number;pitch:number}>; movementKeys:React.MutableRefObject<Set<string>>; connectionHistory:Map<string,PlayerConnectionEvent[]>; demoTickRate:number; zoomEventCache?: { round: Round; index: Map<string, GameEvent[]> } }

const RecordedCrosshair=memo(function RecordedCrosshair({code}:{code?:string}) {
  const ref=useRef<HTMLCanvasElement>(null)
  useEffect(()=>{
    const canvas=ref.current,decoded=code?decodeCrosshair(code):null
    if(!canvas||!decoded)return
    const draw=()=>{
      const width=Math.max(1,Math.round(canvas.clientWidth)),height=Math.max(1,Math.round(canvas.clientHeight))
      if(canvas.width!==width)canvas.width=width
      if(canvas.height!==height)canvas.height=height
      const context=canvas.getContext('2d')
      if(!context)return
      context.clearRect(0,0,width,height)
      crosshairToCanvas(context,crosshairDrawing(fitCrosshair(decoded,height),{width,height}))
    }
    const observer=new ResizeObserver(draw)
    observer.observe(canvas);draw()
    return()=>observer.disconnect()
  },[code])
  if(code&&decodeCrosshair(code))return <canvas ref={ref} className="recorded-crosshair" aria-label="Recorded player crosshair" title="Crosshair style and color read from this player's recorded CS2 crosshair code." />
  return <div className="crosshair" aria-label="Recorded aim direction" title="No supported crosshair code was found in the demo; showing a neutral center reticle." />
})
const EMPTY_GRENADE_PATHS: GrenadePath[] = []
const radarImpactCache = new WeakMap<Round, WeakMap<GrenadePath, GrenadeImpact | undefined>>()
// Cached per-round trail visibility windows [start, end] mirroring
// radarTrail's own show/hide math (points[0].t -> max(last.t + 2, effect
// end)). Lets the playback tick cheaply tell whether ANY grenade trail is
// currently moving/visible: when none is, MiniRadar gets a stable trailTime
// and the memoized subtree skips its re-render entirely.
const radarTrailWindowsCache = new WeakMap<Round, { start: number; end: number }[]>()
function radarTrailWindows(round: Round): { start: number; end: number }[] {
  let windows = radarTrailWindowsCache.get(round)
  if (!windows) {
    windows = []
    for (const path of round.grenadePaths ?? []) {
      const points = path.points
      if (points.length < 2) continue
      const roundCache = radarImpactCache.get(round)
      const impact = roundCache?.get(path)
      const last = points[points.length - 1]
      const impactT = impact?.t ?? last.t
      const effectEnd = impact?.endT ?? impactT + (path.kind === 'smoke' ? 18 : path.kind === 'fire' ? 7 : .5)
      windows.push({ start: points[0].t, end: Math.max(last.t + 2, effectEnd) })
    }
    radarTrailWindowsCache.set(round, windows)
  }
  return windows
}
function activeTrailTime(round: Round | undefined, time: number): number {
  if (!round) return 0
  for (const w of radarTrailWindows(round)) if (time >= w.start && time <= w.end) return time
  // No trail moving/visible: a stable value so the memoized MiniRadar skips.
  return 0
}
function formatClock(seconds:number){const n=Math.max(0,Math.floor(seconds));return`${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`}
function roundGameClock(meta:Pick<RoundMeta,'startTick'|'freezeStartTick'>,t:number,demoTickRate:number){const rate=demoTickRate||64,freeze=Math.max(0,(meta.startTick-meta.freezeStartTick)/rate);return formatClock(t<freeze?freeze-t:115-(t-freeze))}

// Live playback tick store: during playback the transport (seek slider +
// timecode) follows the clock through these imperative subscriptions — every
// rendered frame, zero React re-renders. React state (`time`) only advances
// when the discrete HUD signature changes (see hudTickSignature below).
const playbackTickListeners = new Set<(t: number) => void>()
function emitPlaybackTime(t: number) { for (const l of playbackTickListeners) l(t) }

// Discrete HUD signature, evaluated by the playback step at its 12 Hz tick:
// everything the React HUD displays that can change while playing. The step
// compares it against the last-rendered signature and only calls setTime (a
// full App re-render) when it actually changed — so App, UtilityPanel and the
// static controls stop re-rendering at 12 Hz while playing. Everything here
// must cover every render-time derivation of `time`:
// - roster cells (health/weapon/money/armor/helmet/kit/grenades/alive/side/
//   disconnect) — same fields as the render-time rosterSig,
// - round clock text + phase, bomb fuse bar, defuse bar + countdown,
// - kill count (K/D table) and the killfeed fade bucket (0.25 s steps),
// - POV zoom stage, scope blur buckets, flash fade buckets,
// - radar grenade trails (they only move while one is in flight).
export function hudTickSignature(
  round: Round | undefined,
  t: number,
  sampled: PlayerState[],
  opts: {
    hudPlayerId: string
    cameraMode: string
    demoTickRate: number
    freezeDuration: number
    decisionTime: number
    killTimes: number[]
    povEvents: GameEvent[] | undefined
    connectionHistory: Map<string, PlayerConnectionEvent[]>
  },
): string {
  const tick = Math.floor((round?.freezeStartTick ?? 0) + t * opts.demoTickRate)
  // NOTE: the tick itself is NOT part of the signature — it moves every step.
  // Only the DISPLAYED values it feeds (connection flags below) belong here.
  let sig = ''
  for (const state of sampled) {
    const connection = latestAtOrBefore(opts.connectionHistory.get(state.steamId), tick)
    sig += `${state.steamId}:${state.side}:${state.alive ? 1 : 0}:${state.health}:${state.weapon}:${state.primary ?? ''}:${state.money}:${state.equipValue}:${state.armor}:${state.helmet ? 1 : 0}:${state.defuser ? 1 : 0}:${state.grenades?.length ?? 0}:${connection?.connected === false ? 0 : 1};`
  }
  // Round clock phase + text + bomb fuse bar (the render-time bombTimeline
  // scan, replicated here against the SAME event list at the step's time).
  let plantedAt: number | undefined, defusedAt: number | undefined, bombEnded = false
  for (const e of round?.events ?? []) {
    if (e.t > t) break
    if (e.type === 'bomb_planted') plantedAt = e.t
    else if (e.type === 'bomb_defused') { if (plantedAt !== undefined && e.t >= plantedAt) defusedAt = e.t; bombEnded = true }
    else if (e.type === 'bomb_exploded') { if (plantedAt !== undefined && e.t >= plantedAt) bombEnded = true }
  }
  const liveElapsed = Math.max(0, t - opts.freezeDuration)
  const bombRemaining = plantedAt === undefined ? 0 : Math.max(0, 40 - (t - plantedAt))
  const bombActive = plantedAt !== undefined && !bombEnded && bombRemaining > 0
  const phase = t < opts.freezeDuration ? 'FREEZETIME' : t >= opts.decisionTime ? 'ROUND END' : bombActive ? 'BOMB' : 'LIVE'
  const clockSeconds = phase === 'FREEZETIME' ? Math.max(0, Math.ceil(opts.freezeDuration - t)) : phase === 'BOMB' ? bombRemaining : phase === 'LIVE' ? Math.max(0, 115 - liveElapsed) : 0
  const bombProgressQ = bombActive ? Math.round(bombRemaining / 40 * 200) : defusedAt !== undefined ? -1 : 0
  // Latest C4 keyframe at or before t — drives the roster bomb icon (the
  // render-time bombState forward scan, replicated here; the keyframe list
  // is tiny). The marker itself is drawn imperatively by the radar effect.
  let bombStateSig = ''
  for (const frame of round?.bomb ?? []) {
    if (frame.t > t) break
    bombStateSig = `${frame.state}:${frame.carrierSteamId ?? ''}`
  }
  sig += `${phase}:${formatClock(clockSeconds)}:${bombProgressQ}:${bombStateSig}|`
  // Active defuse bar (2 % steps) + the 0.00 s countdown (0.1 s steps).
  let defuseSig = '0'
  for (const d of round?.defuses ?? []) {
    if (t >= d.startT && t < d.endT) {
      const dur = d.hasKit ? 5 : 10
      defuseSig = `${d.startT}:${d.endT}:${d.hasKit ? 1 : 0}:${d.defused ? 1 : 0}:${Math.round((t - d.startT) / dur * 50)}:${(Math.max(0, (d.defused ? d.endT : d.startT + dur) - t) * 10).toFixed(0)}`
      break
    }
  }
  sig += `${defuseSig}|`
  // Kills landed (K/D table) + killfeed fade: every kill in its final 1.35 s
  // window gets its own 0.25 s opacity bucket in the signature, so staggered
  // fades (double kills) each keep stepping.
  const killTimes = opts.killTimes
  let lo = 0, hi = killTimes.length
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (killTimes[mid] <= t) lo = mid + 1; else hi = mid }
  let fadeSig = ''
  for (let i = lo - 1; i >= 0; i--) {
    const kt = killTimes[i]
    if (t - kt >= 7) break
    const rem = 7 - (t - kt)
    if (rem < 1.35) fadeSig += `${Math.ceil(rem * 4)},`
  }
  sig += `${lo}:${fadeSig}|`
  // Spectator card ammo/reserve for the followed player (health/weapon/kit
  // are already in the roster scan above).
  const hud = sampled.find(p => p.steamId === opts.hudPlayerId)
  if (hud) sig += `${hud.ammo ?? '--'}:${hud.reserve ?? '--'}`
  // POV overlays: zoom stage (discrete), sniper flag, duck bucket, scope
  // blur buckets (velocity quantized to 10 u/s horizontal / 50 u/s vertical),
  // flash fade in 0.05 opacity steps.
  if (opts.cameraMode === 'pov' && hud) {
    const stage = playerZoomStage(opts.povEvents ?? [], opts.hudPlayerId, t, hud.weapon, hud.alive, hud.scoped)
    let blurQ = '0,0'
    const motion = round?.motion
    if (motion && motion.length >= 2) {
      let mLo = 0, mHi = motion.length
      while (mLo < mHi) { const mid = (mLo + mHi) >>> 1; if (motion[mid].t <= t) mLo = mid + 1; else mHi = mid }
      const i2 = Math.min(motion.length - 1, Math.max(1, mLo))
      const f2 = motion[i2], f1 = motion[i2 - 1]
      if (f2.t > f1.t) {
        const p1 = f1.players.find(p => p.steamId === opts.hudPlayerId)
        const p2 = f2.players.find(p => p.steamId === opts.hudPlayerId)
        if (p1 && p2) {
          const dt = f2.t - f1.t
          blurQ = `${Math.round(Math.hypot(p2.x - p1.x, p2.y - p1.y) / dt / 10)},${Math.round((p2.z - p1.z) / dt / 50)}`
        }
      }
    }
    const blind = hud.alive ? round?.blinds.filter(b => b.steamId === opts.hudPlayerId && t >= b.t && t < b.t + b.duration).at(-1) : undefined
    const flashQ = blind ? Math.round(Math.max(0, Math.min(1, (blind.t + blind.duration - t) / 1.6)) * 20) : 0
    sig += `|${stage}:${isSniperWeapon(hud.weapon) ? 1 : 0}:${(hud.duck ?? 0).toFixed(1)}:${blurQ}:${flashQ}`
  } else sig += '|-'
  // Radar grenade trails move continuously only while one is in flight.
  const trail = activeTrailTime(round, t)
  sig += `|${trail === 0 ? 0 : Math.ceil(trail * 12)}`
  return sig
}

// 2D label scratch objects (reused every frame, zero allocations)
const labelWorld = new THREE.Vector3()
const labelTarget = new THREE.Vector3()
const labelDir = new THREE.Vector3()
const labelRaycaster = new THREE.Raycaster()
labelRaycaster.firstHitOnly = true

// Scratch camera-math vectors for updateSceneFrame (reused every frame, zero
// per-frame GC allocations in the POV/follow/tactical/free camera branches).
const camOrigin = new THREE.Vector3()
const camDir = new THREE.Vector3()
const camTarget = new THREE.Vector3()
const camForward = new THREE.Vector3()
const camRight = new THREE.Vector3()
const camMove = new THREE.Vector3()
const camUp = new THREE.Vector3(0, 1, 0)

// Per-player label occlusion cache: the BVH wall ray is the expensive part
// of the label pass, and it only gates a boolean. While playing, each
// player's ray is re-checked on a ~57 ms cadence staggered across frames
// (at most LABEL_OCCLUSION_BUDGET raycasts per drawn frame); seek and x-ray
// toggles clear the cache so labels snap back instantly. Paused frames
// raycast directly (invalidate-driven one-shots, no budget needed).
type LabelOcclusion = { checkedAt: number; occluded: boolean }
const labelOcclusionCache = new Map<string, LabelOcclusion>()
const LABEL_OCCLUSION_INTERVAL_MS = 57
const LABEL_OCCLUSION_BUDGET = 3
let labelOcclusionBudget = 0
function clearLabelOcclusion() { labelOcclusionCache.clear() }
const labelHits: THREE.Intersection[] = []
// Audio wall occlusion: same MeshBVH-accelerated raycast against the map
// mesh, probing listener ear -> source head (+48u) in Three.js space.
const audioRaycaster = new THREE.Raycaster()
audioRaycaster.firstHitOnly = true
const audioFrom = new THREE.Vector3()
const audioTo = new THREE.Vector3()
const audioDir = new THREE.Vector3()
const audioRight = new THREE.Vector3()
const audioHits: THREE.Intersection[] = []

// CS2 spectator overlay team colors
const LABEL_CT_COLOR = '#74b8ff'
const LABEL_T_COLOR = '#f2c94c'

// One rasterized offscreen canvas per icon src; the 2D label pass blits it
// onto the label canvas. SVG sources rasterize once here instead of paying
// WebKit's per-drawImage SVG decode every frame. The on-disk SVGs already
// fill with white, so the blit yields crisp icons (2× oversampled).
const labelIconCache = new Map<string, HTMLCanvasElement | null | false>()
// Cached rasterized equipment icon. Contract: HTMLCanvasElement = ready,
// null = still decoding, false = permanently failed (so badge builders can
// distinguish "render provisionally and retry" from "drop this slot").
function getLabelIcon(src: string, onLoad?: () => void): HTMLCanvasElement | null | false {
  let canvas = labelIconCache.get(src)
  if (canvas !== undefined) return canvas
  const img = new Image()
  const rasterize = () => {
    const c = document.createElement('canvas')
    c.width = Math.max(1, img.naturalWidth * 2)
    c.height = Math.max(1, img.naturalHeight * 2)
    const g = c.getContext('2d')
    if (g) g.drawImage(img, 0, 0, c.width, c.height)
    labelIconCache.set(src, g ? c : false)
    onLoad?.()
  }
  img.onload = rasterize
  img.onerror = () => labelIconCache.set(src, false)
  img.src = src
  labelIconCache.set(src, null) // pending decode
  return null
}

// Pre-rendered outlined player-name sprites: stroking + filling a name is
// two text ops over possibly-long glyph paths per player per frame. Cache an
// offscreen canvas per (steamId, side, name) — the drawn name never changes
// within one — and blit it instead. Cheap because a name label is only
// ever drawn in two colors (CT/T).
const LABEL_NAME_FONT = '500 13px Arial, sans-serif'
// Row 2 vertical anchor: the name's ALPHABETIC baseline. Sits cleanly above
// the health text ('100%' bottoms at y=-9, 11px font, top ≈ -17) and below
// the icon strip (bottoms at -41).
const LABEL_NAME_BASELINE = -26
const labelNameCache = new Map<string, HTMLCanvasElement | null>()
type NameSprite = HTMLCanvasElement & { baselineOffset?: number }
function getLabelNameSprite(name: string, color: string): HTMLCanvasElement | null {
  const key = `${color}|${name}`
  let cached = labelNameCache.get(key)
  if (cached !== undefined) return cached
  const measure = document.createElement('canvas').getContext('2d')
  if (!measure) { labelNameCache.set(key, null); return null }
  measure.font = LABEL_NAME_FONT
  const lineWidth = 2.5
  const pad = lineWidth + 1
  const m = measure.measureText(name)
  // Exact metrics: size the sprite to the INK extents (ascent/descent) plus
  // stroke pad, and remember where the alphabetic baseline sits inside it so
  // the blit lands the glyphs exactly on LABEL_NAME_BASELINE.
  const ascent = Math.ceil(m.actualBoundingBoxAscent)
  const descent = Math.ceil(m.actualBoundingBoxDescent)
  const w = Math.ceil(m.width) + pad * 2
  const h = ascent + descent + pad * 2
  const baselineOffset = pad + ascent
  if (w <= pad * 2 || w > 1024) { labelNameCache.set(key, null); return null }
  const sprite = document.createElement('canvas') as NameSprite
  sprite.width = w; sprite.height = h
  const sctx = sprite.getContext('2d')
  if (!sctx) { labelNameCache.set(key, null); return null }
  sctx.font = LABEL_NAME_FONT
  sctx.lineJoin = 'round'
  sctx.miterLimit = 2
  sctx.textAlign = 'center'
  sctx.textBaseline = 'alphabetic'
  sctx.lineWidth = lineWidth
  sctx.strokeStyle = '#000000'
  sctx.strokeText(name, w / 2, baselineOffset)
  sctx.fillStyle = color
  sctx.fillText(name, w / 2, baselineOffset)
  sprite.baselineOffset = baselineOffset
  labelNameCache.set(key, sprite)
  return sprite
}

// Cached/staggered occlusion check for one label (see the cache block above).
// Returns true when the label must be hidden behind a wall. When the frame's
// raycast budget is exhausted or the cached value is still fresh, the stale
// boolean is kept for that player (refreshed on a later frame).
function labelOccluded(api: SceneApi, runtime: SceneRuntime, state: PlayerState, cam: THREE.PerspectiveCamera): boolean {
  if (!api.mesh) return false
  const now = performance.now()
  const cached = labelOcclusionCache.get(state.steamId)
  if (runtime.playing && cached && now - cached.checkedAt < LABEL_OCCLUSION_INTERVAL_MS) return cached.occluded
  let occluded = false
  labelTarget.set(state.x, state.z + 56 - 18 * (state.duck ?? 0), -state.y)
  labelDir.copy(labelTarget).sub(cam.position)
  const rayDist = labelDir.length()
  if (rayDist > 0.001) {
    if (runtime.playing && labelOcclusionBudget <= 0) return cached?.occluded ?? false
    labelOcclusionBudget--
    labelDir.multiplyScalar(1 / rayDist)
    labelRaycaster.set(cam.position, labelDir)
    labelRaycaster.far = rayDist - 12
    labelHits.length = 0
    // One BVH traversal against the merged solid collision mesh (falls
    // back to the full map for the legacy mesh.bin.gz loader).
    const hits = labelRaycaster.intersectObject(api.collisionMesh ?? api.mesh, true, labelHits)
    labelRaycaster.far = Infinity
    occluded = hits.length > 0 && hits[0].distance < rayDist - 12
  }
  labelOcclusionCache.set(state.steamId, { checkedAt: now, occluded })
  return occluded
}

// ============================================================================
// Player label HUD — pre-rendered badges on THREE.Sprite in a tiny ortho
// pass. The old path cleared + redrew a full-viewport 1364x766 2D canvas
// every frame (≈2.4 ms CPU + a ~4 MB/frame WebKitGTK layer composite).
// Now each player's WHOLE badge (▼ + hp% + name + equipment strip) renders
// once into a small cached offscreen canvas keyed by the player's discrete
// state, uploaded as a CanvasTexture on a pooled Sprite; the per-frame work
// is one projection + one position/scale write per visible player.
// ============================================================================
type LabelBadge = { canvas: HTMLCanvasElement; texture: THREE.CanvasTexture; w: number; h: number }
const labelBadgeCache = new Map<string, LabelBadge>()
const LABEL_BADGE_CACHE_MAX = 64
// Per-steamId scratch badge for the provisional window (an equipment icon is
// still decoding): re-rendered + re-uploaded each frame, never cached.
const labelScratchBadges = new Map<string, LabelBadge>()
type LabelSpriteEntry = { sprite: THREE.Sprite; material: THREE.SpriteMaterial; key: string }
const labelSpritePool = new Map<string, LabelSpriteEntry>()
const hudScene = new THREE.Scene()
const hudCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10)
let hudViewport = { w: 0, h: 0 }

// Paints one badge at 2× into `canvas`: origin = the ▼ tip at
// bottom-center, identical local layout to the old per-frame 2D path
// (rows at -9 / -26 / -41).
function paintLabelBadge(canvas: HTMLCanvasElement, state: PlayerState, color: string, name: string, icons: { img: HTMLCanvasElement; h: number; w: number }[], nameSprite: HTMLCanvasElement | null) {
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  // 2× supersample; the tip sits 1 local unit above the bottom edge.
  ctx.setTransform(2, 0, 0, 2, canvas.width / 2, canvas.height - 2)
  ctx.lineJoin = 'round'
  ctx.miterLimit = 2
  ctx.textAlign = 'center'
  // Row 4 — ▼ marker, tip touching the head anchor.
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(-4.5, -6)
  ctx.lineTo(4.5, -6)
  ctx.closePath()
  ctx.lineWidth = 1.5
  ctx.strokeStyle = '#000000'
  ctx.stroke()
  ctx.fillStyle = color
  ctx.fill()
  // Row 3 — health percentage.
  const hp = Math.max(0, Math.min(100, Math.round(state.health)))
  ctx.font = '500 11px Arial, sans-serif'
  ctx.textBaseline = 'bottom'
  ctx.lineWidth = 2
  ctx.strokeStyle = '#000000'
  ctx.strokeText(`${hp}%`, 0, -9)
  ctx.fillStyle = hp <= 25 ? '#ff4d4d' : '#d6e6f5'
  ctx.fillText(`${hp}%`, 0, -9)
  // Row 2 — name blitted from the cached outlined sprite.
  if (nameSprite) {
    const baseline = (nameSprite as NameSprite).baselineOffset ?? nameSprite.height / 2
    ctx.drawImage(nameSprite, -nameSprite.width / 2, LABEL_NAME_BASELINE - baseline)
  }
  // Row 1 — equipment icon strip (defuser/C4 · grenades · main gun).
  if (icons.length) {
    let totalWidth = 0
    for (const icon of icons) { icon.w = icon.h * (icon.img.width / icon.img.height); totalWidth += icon.w }
    totalWidth += 3 * (icons.length - 1)
    let x = -totalWidth / 2
    for (const icon of icons) {
      ctx.drawImage(icon.img, x, -41 - icon.h, icon.w, icon.h)
      x += icon.w + 3
    }
  }
}

function badgeTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.minFilter = THREE.LinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.generateMipmaps = false
  return tex
}

function updatePlayerLabels(api: SceneApi, runtime: SceneRuntime) {
  const w = hudViewport.w, h = hudViewport.h
  if (!w || !h) return
  if (hudCamera.right !== w / 2) {
    hudCamera.left = -w / 2; hudCamera.right = w / 2
    hudCamera.top = h / 2; hudCamera.bottom = -h / 2
    hudCamera.updateProjectionMatrix()
  }
  const mode = runtime.cameraMode
  const followedId = api.labelFollowId
  const followedSide = api.labelFollowedSide
  const cam = api.camera
  const bombCarrierId = api.bombCarrierId
  // Per-frame raycast budget for the staggered occlusion cache.
  labelOcclusionBudget = LABEL_OCCLUSION_BUDGET
  const shown = new Set<string>()
  for (const state of api.labelPlayers) {
    if (!state.alive) continue
    if (mode === 'pov' && state.steamId === followedId) continue

    // Head anchor in world space; reused for projection and distance scale.
    // Crouch-aware head anchor: 75u standing -> 57u fully crouched.
    labelTarget.set(state.x, state.z + 75 - 18 * (state.duck ?? 0), -state.y)
    const dist = cam.position.distanceTo(labelTarget)
    labelWorld.copy(labelTarget).project(cam)
    if (labelWorld.z > 1 || labelWorld.z < -1) continue
    const ox = labelWorld.x * w / 2, oy = labelWorld.y * h / 2
    if (ox < -140 || ox > w + 140 || oy < -140 || oy > h + 140) continue

    // CS2 visibility rule: occluded labels are hidden unless x-ray is on.
    // The wall probe itself is cached/staggered per player while playing.
    if (!runtime.xrayEnabled && api.mesh && (mode !== 'pov' || state.side !== followedSide)) {
      if (labelOccluded(api, runtime, state, cam)) continue
    }
    shown.add(state.steamId)
    const meta = api.labelNames.get(state.steamId)
    const name = meta?.name ?? 'Player'
    const color = state.side === 'CT' ? LABEL_CT_COLOR : LABEL_T_COLOR
    const scale = THREE.MathUtils.clamp(1.15 - (dist - 200) / 2200 * 0.55, 0.55, 1.15)
    // Equipment icon strip sources (defuser/C4 · grenades · main gun) — the
    // src list IS the discrete gear key. false = permanently failed; null =
    // still decoding (the badge renders provisionally until it resolves).
    const iconSrcs: string[] = []
    let provisional = false
    const icons: { img: HTMLCanvasElement; h: number; w: number }[] = []
    const push = (src: string, iconH: number) => {
      iconSrcs.push(src)
      const img = getLabelIcon(src, () => api.invalidate())
      if (img === null) { provisional = true; return }
      if (img === false) return
      icons.push({ img, h: iconH, w: 0 })
    }
    if (state.side === 'CT' && state.defuser) push('/icons/cs2/defuser.svg', 12)
    else if (state.steamId === bombCarrierId || state.weapon === 'C4') push('/icons/cs2/c4.svg', 12)
    for (const g of state.grenades ?? []) { const src = equipmentIcon(g); if (src) push(src, 12) }
    const gun = rosterGun(state)
    if (gun !== '--') { const src = equipmentIcon(gun); if (src) push(src, 14) }
    const nameSprite = getLabelNameSprite(name, color)
    // Badge size: widest row + margin; 58 local units tall, 2× supersampled.
    const nameW = nameSprite?.width ?? 0
    let iconsW = 0
    if (icons.length) {
      iconsW = -3
      for (const icon of icons) iconsW += icon.h * (icon.img.width / icon.img.height) + 3
    }
    const widthLocal = Math.max(30, nameW, iconsW) + 8
    const W = Math.ceil(widthLocal * 2), H = 120
    const key = `${state.side}|${Math.round(state.health)}|${name}|${iconSrcs.join(',')}`
    let entry: LabelSpriteEntry | undefined = labelSpritePool.get(state.steamId)
    if (!entry) {
      const material = new THREE.SpriteMaterial({ transparent: true, depthTest: false, depthWrite: false })
      const sprite = new THREE.Sprite(material)
      sprite.renderOrder = 10
      hudScene.add(sprite)
      entry = { sprite, material, key: '' }
      labelSpritePool.set(state.steamId, entry)
    }
    if (entry.key !== key) {
      entry.key = key
      let badge = labelBadgeCache.get(key)
      if (badge) {
        // LRU refresh
        labelBadgeCache.delete(key); labelBadgeCache.set(key, badge)
        entry.material.map = badge.texture
      } else if (provisional) {
        let scratch = labelScratchBadges.get(state.steamId)
        if (!scratch || scratch.canvas.width !== W) {
          if (scratch) scratch.texture.dispose()
          const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H
          scratch = { canvas, texture: badgeTexture(canvas), w: W, h: H }
          labelScratchBadges.set(state.steamId, scratch)
        }
        paintLabelBadge(scratch.canvas, state, color, name, icons, nameSprite)
        scratch.texture.needsUpdate = true
        entry.material.map = scratch.texture
      } else {
        const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H
        badge = { canvas, texture: badgeTexture(canvas), w: W, h: H }
        paintLabelBadge(canvas, state, color, name, icons, nameSprite)
        labelBadgeCache.set(key, badge)
        while (labelBadgeCache.size > LABEL_BADGE_CACHE_MAX) {
          const oldest = labelBadgeCache.keys().next().value as string | undefined
          if (oldest === undefined) break
          const old = labelBadgeCache.get(oldest)!
          old.texture.dispose()
          labelBadgeCache.delete(oldest)
        }
        entry.material.map = badge.texture
      }
      entry.material.needsUpdate = true
    }

    const cssH = H / 2, cssW = W / 2
    entry.sprite.scale.set(cssW * scale, cssH * scale, 1)
    // The badge's ▼ tip lands on the head anchor: the sprite center sits
    // half a badge height above it (ortho y grows up).
    entry.sprite.position.set(ox, oy + cssH * scale / 2, 0)
    entry.sprite.visible = true
  }
  for (const [steamId, entry] of labelSpritePool) {
    if (!shown.has(steamId)) {
      entry.sprite.visible = false
      entry.key = '' // rebuild the badge on re-show (state may have changed)
    }
  }
}

function firstPointAtOrAfter<T extends {t:number}>(points: readonly T[], time: number) {
  let low=0,high=points.length
  while(low<high){const mid=(low+high)>>>1;if(points[mid].t<time)low=mid+1;else high=mid}
  return low
}

function firstPointAfter<T extends {t:number}>(points: readonly T[], time: number) {
  let low=0,high=points.length
  while(low<high){const mid=(low+high)>>>1;if(points[mid].t<=time)low=mid+1;else high=mid}
  return low
}

function latestAtOrBefore<T extends {tick:number}>(items: readonly T[] | undefined, tick: number): T | undefined {
  if(!items?.length)return undefined
  let low=0,high=items.length
  while(low<high){const mid=(low+high)>>>1;if(items[mid].tick<=tick)low=mid+1;else high=mid}
  return items[low-1]
}

function radarTrail(path: GrenadePath, time: number, map: string, lower: boolean, round: Round) {
  const points = path.points
  if (points.length < 2 || time < points[0].t) return null
  const cal = radarCalibration[map]
  if (!cal) return null
  if (cal.lower && (points[0].z < cal.lower.maxZ) !== lower) return null
  const last = points[points.length - 1]
  let roundCache = radarImpactCache.get(round)
  if (!roundCache) { roundCache = new WeakMap(); radarImpactCache.set(round, roundCache) }
  let impact = roundCache.get(path)
  if (!roundCache.has(path)) {
    impact = (round.events ?? []).filter((event): event is GrenadeImpact => event.type === 'grenade' && event.kind === path.kind)
      .map(event => ({ event, distance: Math.hypot(event.x - last.x, event.y - last.y), delta: Math.abs(event.t - last.t) }))
    .filter(candidate => candidate.delta <= 3 && candidate.distance <= 500)
      .sort((a, b) => (a.delta * 100 + a.distance) - (b.delta * 100 + b.distance))[0]?.event
    roundCache.set(path, impact)
  }
  const impactT = impact?.t ?? last.t
  const effectEnd = impact?.endT ?? impactT + (path.kind === 'smoke' ? 18 : path.kind === 'fire' ? 7 : .5)
  if (time > Math.max(last.t + 2, effectEnd) || time < points[0].t) return null
  const shown = points.slice(0,firstPointAfter(points,time)).map(point => ({ x: point.x, y: point.y }))
  if (time < last.t) {
    const next = firstPointAfter(points,time)
    if (next > 0) {
      const a = points[next - 1], b = points[next], f = THREE.MathUtils.clamp((time - a.t) / Math.max(.0001, b.t - a.t), 0, 1)
      shown.push({ x: THREE.MathUtils.lerp(a.x, b.x, f), y: THREE.MathUtils.lerp(a.y, b.y, f) })
    }
  }
  const source = path.throw ? { x: path.throw.x, y: path.throw.y } : { x: points[0].x, y: points[0].y }
  const projected = [source, ...shown].map(point => radarPoint(map, point.x, point.y)).filter((point): point is { x: number; y: number } => !!point)
  const landing = radarPoint(map, impact?.x ?? last.x, impact?.y ?? last.y)
  if (projected.length < 2 || !landing) return null
  return { projected, start: projected[0], current: projected.at(-1)!, landing, lineVisible: time <= last.t + 2, landingVisible: time >= impactT && time <= effectEnd }
}

function samplePlayers(round: Round | undefined, t: number): PlayerState[] {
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

// Zero-allocation variant of samplePlayers for the per-frame call sites
// (scene update, radar markers, audio listener): pooled PlayerState objects
// are overwritten in place instead of cloned, and the pose lookup reuses a
// scratch Map. Each call site owns a separate pool so concurrent users in
// the same frame never alias each other. React-render callers keep the
// allocating samplePlayers() — their arrays need per-render identity for
// memoization.
function samplePlayersInto(round: Round | undefined, t: number, out: PlayerState[], poses: Map<string, PlayerMotion>): PlayerState[] {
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
const scenePlayerScratch: PlayerState[] = []
const scenePoseScratch = new Map<string, PlayerMotion>()
// Previous-frame followed-player pose for the viewmodel motion metrics
// (frame-to-frame speed/turn rates, teleport-guarded by the >200u jump check).
let povMotionPrev = { key: '', t: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, vz: 0, air: false }
/** POV landing-dip spring (keyed by round|player so switches reset it). */
const povLand = { key: '', air: false, off: 0, vel: 0 }
/** Shortest signed angle between two degree values (a - b folded to -180..180). */
function shortestAngleDeg(diff: number): number {
  let a = diff % 360
  if (a > 180) a -= 360
  if (a < -180) a += 360
  return a
}
const radarPlayerScratch: PlayerState[] = []
const radarPoseScratch = new Map<string, PlayerMotion>()
const listenerPlayerScratch: PlayerState[] = []
const listenerPoseScratch = new Map<string, PlayerMotion>()
// Scratch for the playback step's discrete-HUD signature sample (separate
// from the listener scratch above — both fill inside the same frame).
const hudSigPlayers: PlayerState[] = []
const hudSigPoses = new Map<string, PlayerMotion>()

function motionFrameAt(round: Round | undefined, t: number): MotionFrame | undefined {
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
const projectileModelLoads = new Map<string, Promise<void>>()
function ensureProjectileModel(api: SceneApi, kind: string) {
  if (api.projectileModels.has(kind) || projectileModelLoads.has(kind)) return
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
      // Match the old marker ball's on-screen presence (bounding radius 6).
      mesh.scale.setScalar(6 / (geo.boundingSphere?.radius || 1))
      mesh.frustumCulled = false
      mesh.visible = false
      api.scene.add(mesh)
      api.projectileModels.set(kind, mesh)
    } catch { /* keep the sphere marker for this kind */ }
  })()
  projectileModelLoads.set(kind, load)
}

// World C4 bomb: the real /models/c4.glb body (+ its screen), loaded lazily
// like the projectile models. Until it resolves, the scene keeps a small dark
// box fallback so the dropped/planted bomb is never invisible. The C4's LED
// also gets the game's own glow sprite (c4_bomb_led_cookie) as an additive
// pulse synced with the beep acceleration.
let c4ModelLoad: Promise<void> | null = null
let c4GlowLoad: Promise<void> | null = null
function ensureBombModel(api: SceneApi) {
  if (c4ModelLoad) return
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
      api.bombMesh.add(group)
      api.bombMesh.userData.model = group
    } catch { /* keep the box fallback */ }
  })()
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
        api.bombMesh.add(sprite)
        api.bombGlow = sprite
      } catch { /* no LED visual without the texture */ }
    })()
  }
}

// Dropped defuse kit: the game's real w_eq_defuser model packed from the VPK
// into /models/defuser.glb; the procedural pouch stays as the loading fallback.
// The promise resolves to the template mesh (null = failed); it is cached so a
// remounted scene still gets its api.kitTemplate populated, and cleared on
// error so a transient load failure can retry on the next kit spawn.
let defuserModelLoad: Promise<THREE.Mesh | null> | null = null
function ensureDefuserModel(api: SceneApi) {
  if (api.kitTemplate) return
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
      api.kitTemplate = template
      // Paused frames don't tick updateSceneFrame; force a redraw so kits
      // already spawned as fallback pouches upgrade on the next frame.
      api.invalidate()
    }
  })
}

// Dropped defuse kit: a small recognizable pouch — olive body, dark straps,
// teal kit panel with a wire loop — rebuilt per ground item (few per round).
function makeDefuseKitMesh(template: THREE.Mesh | undefined): THREE.Group {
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

// CS2 weapon FOVs are quoted as horizontal at 4:3; three.js fov is vertical,
// and the 16:9 viewport widens horizontally from that 4:3 frame (0.75/1.33).
// Same mapping the viewmodel camera uses below. 90 -> 73.739, 40 -> 30.69,
// 15 -> 11.27, 45 -> 34.71.
function csHorizontalFovToVertical(fovDeg: number): number {
  return THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2) * 0.75))
}

// Scoped-weapon zoom semantics: snipers (awp/ssg08/scar20/g3sg1) have two
// scope stages (4:3 FOV 40 then 15); the AUG/SG556 has one ADS stage (45).
type ZoomWeaponClass = { maxStages: 0 | 1 | 2; sniper: boolean }
function weaponZoomClass(weapon: string | undefined): ZoomWeaponClass {
  // Normalize both raw item ids ('ssg08') and the parser's display names
  // ('SSG 08', 'SCAR-20', 'SG 553'): lowercase + strip separators.
  const w = (weapon ?? '').toLowerCase().replace(/[\s-]/g, '')
  if (w === 'awp' || w === 'ssg08' || w === 'scar20' || w === 'g3sg1') return { maxStages: 2, sniper: true }
  if (w === 'aug' || w === 'sg556' || w === 'sg553') return { maxStages: 1, sniper: false }
  return { maxStages: 0, sniper: false }
}
const isSniperWeapon = (weapon: string | undefined) => weaponZoomClass(weapon).sniper

// Per-player chronological scope-relevant events (zoom toggles increment the
// stage; equip/reload/death reset it), indexed once per round so timestamp
// lookups are O(events per player) and seeking/scrubbing stays deterministic.
function playerEventIndex(round: Round): Map<string, GameEvent[]> {
  const index = new Map<string, GameEvent[]>()
  for (const e of round.events) {
    // round.events is in demo order; keep it that way in each bucket.
    // Shots are indexed too: bolt-action rifles drop their scope at fire.
    if (e.type === 'shot' && e.steamId) {
      let list = index.get(e.steamId); if (!list) { list = []; index.set(e.steamId, list) }
      list.push(e)
    } else if (e.type === 'zoom' || e.type === 'equip' || e.type === 'reload') {
      if (!e.steamId) continue
      let list = index.get(e.steamId); if (!list) { list = []; index.set(e.steamId, list) }
      list.push(e)
    } else if (e.type === 'kill' && e.victimSteamId) {
      let list = index.get(e.victimSteamId); if (!list) { list = []; index.set(e.victimSteamId, list) }
      list.push(e)
    }
  }
  return index
}

// Zoom stage of `steamId` at demo time `t` holding `weapon`: walk that
// player's events up to t; equip/reload/death reset to 0, zoom toggles
// cycle 0 -> 1 -> .. -> maxStages -> 0, and a shot drops bolt-action rifles
// (AWP / SSG 08) to 0 — CS2 unscopes them on fire, while the auto-snipers
// (SCAR-20 / G3SG1) and the AUG/SG556 stay scoped. Anything else (or dead)
// is stage 0. `scoped` (CCSPlayerPawn.m_bIsScoped, when the demo exposes it)
// is authoritative over the event simulation: true keeps at least stage 1,
// false forces stage 0.
function playerZoomStage(playerEvents: GameEvent[], steamId: string, t: number, weapon: string | undefined, alive: boolean, scoped?: boolean): number {
  void steamId // events are already bucketed per player
  const cls = weaponZoomClass(weapon)
  if (!alive || cls.maxStages === 0) return 0
  if (scoped === false) return 0
  const boltAction = cls.sniper && (weapon ?? '').toLowerCase().replace(/[\s-]/g, '') !== 'scar20' && (weapon ?? '').toLowerCase().replace(/[\s-]/g, '') !== 'g3sg1'
  let stage = 0
  for (const e of playerEvents) {
    if (e.t > t) break
    if (e.type === 'zoom') stage = (stage + 1) % (cls.maxStages + 1)
    else if (e.type === 'shot' && boltAction) stage = 0
    else if (e.type !== 'shot') stage = 0
  }
  if (scoped === true) stage = Math.max(stage, 1)
  return stage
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
  if(mode==='free'&&api.lastMode!=='free'){api.camera.getWorldDirection(api.controls.target);api.controls.target.multiplyScalar(350).add(api.camera.position)}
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
    const prev = povMotionPrev
    const dtp = t - prev.t
    const jump = Math.hypot(followed.x - prev.x, followed.y - prev.y, followed.z - prev.z) > 200
    if (prev.key === mvKey && dtp > 0 && dtp <= 0.5 && !jump) {
      const airNow = !!followed.air
      motionPacket = {
        horizSpeed: Math.min(300, Math.hypot(followed.x - prev.x, followed.y - prev.y) / dtp),
        vz: (followed.z - prev.z) / dtp,
        air: airNow,
        duck: followed.duck ?? 0,
        dYaw: shortestAngleDeg(followed.yaw - prev.yaw) / dtp,
        dPitch: shortestAngleDeg((followed.pitch ?? 0) - prev.pitch) / dtp,
        zoomStage,
        landed: prev.air && !airNow,
      }
      povMotionPrev = { key: mvKey, t, x: followed.x, y: followed.y, z: followed.z, yaw: followed.yaw, pitch: followed.pitch ?? 0, vz: motionPacket.vz, air: airNow }
    } else {
      motionPacket = { horizSpeed: 0, vz: 0, air: !!followed.air, duck: followed.duck ?? 0, dYaw: 0, dPitch: 0, zoomStage, landed: false }
      povMotionPrev = { key: mvKey, t, x: followed.x, y: followed.y, z: followed.z, yaw: followed.yaw, pitch: followed.pitch ?? 0, vz: 0, air: !!followed.air }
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

const UtilityPanel=memo(function UtilityPanel({visibleThrows,selected,onWatch,playerMeta,filter,setFilter,roundFilter,setRoundFilter,replaySummary}: {visibleThrows:ThrowRow[];selected:ThrowRow|null;onWatch:(row:ThrowRow)=>void;playerMeta:(id:string|null)=>string;filter:string;setFilter:(value:string)=>void;roundFilter:string;setRoundFilter:(value:string)=>void;replaySummary:ReplaySummary|null}) {
  const demoTickRate=replaySummary?.demoTickRate??64
  return <aside className="utility-panel">
      <div className="panel-head"><h2>Utility throws</h2></div>
      <div className="filter-row"><select value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">All utility</option>{Object.keys(typeName).map(k=><option key={k} value={k}>{typeName[k]}</option>)}</select><select value={roundFilter} disabled={!replaySummary} onChange={e=>setRoundFilter(e.target.value)}><option value="current">This round</option><option value="all">All rounds</option>{replaySummary?.rounds.map(r=><option key={r.number} value={String(r.number)}>Round {r.number}</option>)}</select></div><div className="throw-list">{visibleThrows.map((row,i)=><button key={`${row.meta.number}-${row.index}-${i}`} className={`throw-card ${selected===row?'chosen':''}`} onClick={()=>onWatch(row)}><span className="throw-icon">*</span><span className="throw-main"><strong>{typeName[row.path.kind] ?? row.path.kind}</strong><small>{playerMeta(row.path.throwerSteamId)} · R{row.meta.number}</small></span><span className="throw-time">{row.path.points[0]?roundGameClock(row.meta,row.path.points[0].t,demoTickRate):'--:--'}</span></button>)}{!visibleThrows.length&&<div className="list-empty">{replaySummary?'No throws for this filter.':'Load a demo to populate throws.'}</div>}</div><div className="selected-summary"><div className="eyebrow">SELECTED THROW</div>{selected?<><strong>{typeName[selected.path.kind]} · Round {selected.meta.number}</strong><span>{playerMeta(selected.path.throwerSteamId)} · {selected.path.points.length} trajectory samples</span><button onClick={()=>onWatch(selected)}>WATCH THROW POV</button></>:<span>Choose a utility throw to inspect its recorded release view.</span>}</div>
  </aside>
})

// Mini radar, memoized: the 12 Hz playback clock re-render (setTime) used to
// rebuild this whole subtree — grenade trail math + SVG + one span per player
// — every tick. The player icons are repositioned imperatively at 30 Hz by
// the updateMarkers effect (data-player-id selectors), so the React tree only
// needs to re-render when the set of shown players, the round's grenade
// paths, or the floor level changes. `trailTime` only moves when a grenade
// is actually in flight; `playerKey` is the identity of the shown icons.
const MiniRadar=memo(function MiniRadar({map,radar,hasLower,showLower,paths,round,trailTime,players,playerKey,playerMeta,containerRef}: {map:string;radar:string;hasLower:boolean;showLower:boolean;paths:GrenadePath[];round:Round|undefined;trailTime:number;players:PlayerState[];playerKey:string;playerMeta:(id:string|null)=>string;containerRef:React.Ref<HTMLDivElement>}) {
  const shownPlayers=useMemo(()=>players.filter(p=>p.alive),[playerKey]) // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="mini-radar"><div className="mini-radar-head"><div className="mini-radar-map-title"><img className="mini-radar-map-icon" src={`/map_icons/map_icon_${map}.svg`} alt="" aria-hidden="true" onError={e=>{e.currentTarget.style.display='none'}}/><span>{map.replace('de_','').toUpperCase()}</span></div>{hasLower&&<span>{showLower?'LOWER':'UPPER'}</span>}</div><div className="mini-radar-map" ref={containerRef}><img src={radar} alt={`${map} radar`} draggable={false}/><svg className="radar-trails" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label="Utility trajectories">{paths.map((path,index)=>{if(!round)return null;const trail=radarTrail(path,trailTime,map,showLower,round);if(!trail)return null;const color=kindColor[path.kind]??'#fff';return <g key={`${path.kind}-${index}`}>{trail.lineVisible&&<><polyline points={trail.projected.map(p=>`${p.x*100},${p.y*100}`).join(' ')} fill="none" stroke={color} strokeWidth=".85" strokeLinejoin="round" strokeLinecap="round"/><circle cx={trail.start.x*100} cy={trail.start.y*100} r="1.3" fill={color}/></>}{trail.landingVisible?<><circle cx={trail.landing.x*100} cy={trail.landing.y*100} r="3.1" fill="none" stroke={color} strokeWidth=".7"/><circle cx={trail.landing.x*100} cy={trail.landing.y*100} r="1.7" fill={color}/></>:<circle cx={trail.current.x*100} cy={trail.current.y*100} r="1.2" fill={color}/>}</g>})}</svg>{shownPlayers.map(p=>{const point=radarPoint(map,p.x,p.y);const isOtherFloor=!!(radarCalibration[map]?.lower&&(p.z<radarCalibration[map]!.lower!.maxZ)!==showLower);if(!point||point.x<0||point.x>1||point.y<0||point.y>1||isOtherFloor)return null;const color=p.side==='CT'?'#78b9ed':'#f0ae69';return <span key={p.steamId} className="radar-player" data-player-id={p.steamId} title={`${playerMeta(p.steamId)} · ${p.side}`} style={{left:`${point.x*100}%`,top:`${point.y*100}%`,borderColor:color,color:color,transform:`translate(-50%,-50%) rotate(${90-p.yaw}deg)`}}><i style={{backgroundColor:color}}/></span>})}</div></div>
})

function App() {
  const [replaySummary, setReplaySummary] = useState<ReplaySummary | null>(null)
  const [activeRound, setActiveRound] = useState<Round | null>(null)
  const roundCacheRef = useRef<Map<number, Round>>(new Map())
  const cacheKeyRef = useRef('')
  const roundFetchGen = useRef(0)
  const activeRoundIndexRef = useRef(0)
  const inFlightRoundRef = useRef(new Map<number, Promise<Round | null>>())
  const cacheRound = (idx: number, round: Round) => {
    const cache = roundCacheRef.current
    if (cache.has(idx)) cache.delete(idx)
    cache.set(idx, round)
    while (cache.size > 4) {
      const evict = [...cache.keys()].find(k => k !== idx && k !== activeRoundIndexRef.current)
      if (evict === undefined) break
      cache.delete(evict)
    }
  }
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [progressPercent,setProgressPercent]=useState(0)
  const [vmPreload, setVmPreload] = useState<{done:number;total:number}|null>(null)
  const loadGeneration=useRef(0)
  const cancelPendingLoad=useRef<(()=>void)|null>(null)
  const errorDiagnostic=useRef<ErrorDiagnostic>({fileName:'(not available)',fileSize:null,fileLastModified:'(not available)',stage:'',progressPercent:0,errorName:'',errorStack:'',message:'',occurredAt:''})
  const reportError=useCallback((message:string,details:Partial<ErrorDiagnostic>={})=>{
    errorDiagnostic.current={...errorDiagnostic.current,...details,message,occurredAt:new Date().toISOString()}
    setError(message)
  },[])
  useEffect(()=>{
    const onError=(event:ErrorEvent)=>reportError(event.message||'Uncaught application error',{stage:'Window error',errorName:event.error?.name??'Error',errorStack:event.error?.stack??''})
    // Preserve the load phase the rejection interrupted: the old handler
    // overwrote the stage, hiding WHICH call rejected (e.g. a WebKitGTK
    // InvalidStateError from a fullscreen request during a long parse).
    const onRejection=(event:PromiseRejectionEvent)=>{const err=event.reason instanceof Error?event.reason:new Error(String(event.reason));const phase=errorDiagnostic.current.stage;reportError(err.message||'Unhandled promise rejection',{stage:`Unhandled promise rejection during: ${phase||'(no phase recorded)'}`,errorName:err.name,errorStack:err.stack??''})}
    window.addEventListener('error',onError)
    window.addEventListener('unhandledrejection',onRejection)
    return()=>{window.removeEventListener('error',onError);window.removeEventListener('unhandledrejection',onRejection)}
  },[reportError])
  const [selected, setSelected] = useState<ThrowRow | null>(null)
  const [playing, setPlaying] = useState(false)
  const [audioEnabled,setAudioEnabled]=useState(true)
  const [masterVolume,setMasterVolume]=useState(1)
  const playersById=useMemo(()=>{const map=new Map<string,PlayerMeta>();for(const p of replaySummary?.players??[])map.set(p.steamId,p);return map},[replaySummary])

  const audioEngine=useRef<DemoAudio|null>(null)
  if(!audioEngine.current){
    audioEngine.current=new DemoAudio()
    setMasterVolume(audioEngine.current.getMasterVolume())
  }
  const [time, setTime] = useState(0)
  // Playback transport refs: the seek slider + timecode follow the clock
  // through the imperative tick store (emitPlaybackTime) with no React
  // re-render; hudSigRef gates the 12 Hz setTime to discrete HUD changes
  // (hudTickSignature) so App/UtilityPanel/static chrome stop re-rendering
  // at 12 Hz during playback.
  const seekSliderRef=useRef<HTMLInputElement>(null)
  const timecodeRef=useRef<HTMLSpanElement>(null)
  const hudSigRef=useRef('')
  const [filter, setFilter] = useState('all')
  // 'current' follows the round being spectated; 'all' opts out.
  const [roundFilter, setRoundFilter] = useState('current')
  const [isDropping,setIsDropping]=useState(false)
  const dropDepth=useRef(0)
  // Tauri native layer: file dialog, drag-drop with real paths, native parse.
  const nativeApi=useRef<TauriInvoke|null>(null)
  const [nativeReady,setNativeReady]=useState(false)
  useEffect(()=>{
    void (async()=>{
      try{
        // Plain browser: the @tauri-apps package still imports, but there is
        // no Tauri runtime behind it — detect that before wiring anything.
        if(!(window as Window&{__TAURI_INTERNALS__?:unknown}).__TAURI_INTERNALS__)return
        const mod=await import('@tauri-apps/api/core')
        nativeApi.current=(cmd:string,args?:unknown)=>mod.invoke(cmd,args as never)
        setNativeReady(true)
        const {getCurrentWindow}=await import('@tauri-apps/api/window')
        await getCurrentWindow().onDragDropEvent(ev=>{
          const t=(ev.payload as {type:string;paths?:string[]}).type
          if(t==='enter'){dropDepth.current++;setIsDropping(true)}
          else if(t==='over'){/* keep overlay */}
          else if(t==='leave'){dropDepth.current=Math.max(0,dropDepth.current-1);if(!dropDepth.current)setIsDropping(false)}
          else if(t==='drop'){
            dropDepth.current=0;setIsDropping(false)
            const paths=(ev.payload as {paths?:string[]}).paths??[]
            const p=paths.find(x=>x.toLowerCase().endsWith('.dem'))
            if(p&&nativeApi.current){
              void (async()=>{
                try{
                  const info=await nativeApi.current!('demo_file_info',{path:p}) as {path:string;size:number;modifiedMs:number}|null
                  if(info){
                    const name=p.split('/').pop()??p
                    void loadNative({path:info.path,name,size:info.size,modifiedMs:info.modifiedMs})
                  }
                }catch(err){
                  reportError(err instanceof Error?err.message:String(err),{fileName:p,fileSize:null,fileLastModified:'(not available)',stage:'Dropped file stat',progressPercent:0,errorName:'StatFailed',errorStack:''})
                }
              })()
            }else{
              const dropped=paths[0]
              reportError('Drop a Counter-Strike 2 .dem file here.',{fileName:dropped?.split('/').pop()??'(unknown)',fileSize:null,fileLastModified:'(not available)',stage:'Dropped file validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''})
            }
          }
        })
      }catch{ /* plain browser dev run */ }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[])
  const [roundIndex, setRoundIndex] = useState(0)
  const [roundPickerOpen, setRoundPickerOpen] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [fpsEnabled,setFpsEnabled]=useState(false)
  const [fpsDisplay,setFpsDisplay]=useState({current:0,average:0})
  // Per-frame pass counters captured in render() (world + viewmodel passes
  // are two render() calls; renderer.info accumulates across both).
  const renderPassRef=useRef<{pass1:{calls:number;tris:number};pass2:{calls:number;tris:number}}>({pass1:{calls:0,tris:0},pass2:{calls:0,tris:0}})
  const fpsStatsRef=useRef<FpsStats>({enabled:false,startedAt:0,endedAt:0,sampleStart:0,sampleFrames:0,frames:0,current:0,average:0,min:Infinity,max:0,playingFrames:0,playingMs:0,pausedFrames:0,pausedMs:0,motionTickTransitions:0,repeatedPoseFrames:0,skippedMotionTicks:0,followedTransformChanges:0,playbackClockAdvances:0,playbackClockSameRenders:0,playbackTimelineDelta:0,lastClockTime:null,lastMotionRound:null,lastMotionTick:null,lastFollowId:"",lastFollowTransform:null,rafIntervals:[],stageMs:{scene:[],world:[],vm:[],labels:[],step:[],other:[]}})
  const [cameraMode, setCameraMode] = useState<'pov'|'follow'|'tactical'|'free'>('pov')
  // Surfaces revision: bumped when the map's .surfaces.bin.gz finishes loading
  // so soundCues recomputes — until then resolveSurface() returns null and
  // every footstep stays on the legacy concrete fallback instead of the real
  // per-surface soundevents.
  const [surfacesRev, setSurfacesRev] = useState(0)
  const [xrayEnabled, setXrayEnabled] = useState(false)
  const [topChromeVisible,setTopChromeVisible]=useState(true)
  const [bottomChromeVisible,setBottomChromeVisible]=useState(true)
  const topChromeTimer=useRef<number|undefined>(undefined)
  const bottomChromeTimer=useRef<number|undefined>(undefined)
  const clearTopChromeTimer=useCallback(()=>{if(topChromeTimer.current!==undefined){window.clearTimeout(topChromeTimer.current);topChromeTimer.current=undefined}},[])
  const clearBottomChromeTimer=useCallback(()=>{if(bottomChromeTimer.current!==undefined){window.clearTimeout(bottomChromeTimer.current);bottomChromeTimer.current=undefined}},[])
  const scheduleTopChromeHide=useCallback(()=>{clearTopChromeTimer();topChromeTimer.current=window.setTimeout(()=>setTopChromeVisible(false),1400)},[clearTopChromeTimer])
  const scheduleBottomChromeHide=useCallback(()=>{clearBottomChromeTimer();bottomChromeTimer.current=window.setTimeout(()=>setBottomChromeVisible(false),1400)},[clearBottomChromeTimer])
  const [followId, setFollowId] = useState('')
  const timeRef=useRef(0)
  const lookOffset=useRef({yaw:0,pitch:0})
  const movementKeys=useRef(new Set<string>())
  const togglePlayback=useCallback(()=>{
    if(playing){audioEngine.current?.stopAll();setPlaying(false)}
    else{void audioEngine.current?.resume().catch(error=>console.warn('[demo-audio] Could not start audio context',error));setPlaying(true)}
  },[playing])
  useEffect(()=>{audioEngine.current?.enable(audioEnabled)},[audioEnabled])
  useEffect(()=>{audioEngine.current?.setMasterVolume(masterVolume)},[masterVolume])
  // HUD overlays live in a "virtual fullscreen" layer (.hud-space): it is laid
  // out at the fullscreen frame's dimensions and scaled down as a whole, so the
  // windowed viewer is an exact miniature of the fullscreen HUD, icons included.
  useEffect(()=>{
    const frame=frameRef.current
    if(!frame)return
    const observer=new ResizeObserver(entries=>{
      const width=entries[0]?.contentRect.width||frame.clientWidth
      const zoom=Math.max(0.5,Math.min(1,width/1366))
      frame.style.setProperty('--hud-zoom',zoom.toFixed(4))
    })
    observer.observe(frame)
    return()=>observer.disconnect()
  },[])
  const inputRef = useRef<HTMLInputElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<HTMLDivElement>(null)
  const radarMapRef = useRef<HTMLDivElement>(null)
  const radarMarkersRef = useRef<(()=>void)|null>(null)
  const killfeedPositions = useRef(new Map<string, number>())
  const killfeedMounted = useRef(false)
  const killfeedContext = useRef<{ replaySummary:ReplaySummary|null; round:Round|null }>({replaySummary:null,round:null})
  const sceneApi = useRef<SceneApi | null>(null)
  const playbackStepRef=useRef<((now:number)=>void)|null>(null)
  const runtimeRef=useRef<SceneRuntime>({timeRef,cameraMode,followId,playing,speed,fpsEnabled,xrayEnabled,lookOffset,movementKeys,connectionHistory:new Map(),demoTickRate:64})

  const handleViewerPointerMove=(event:React.PointerEvent<HTMLDivElement>)=>{
    if(document.fullscreenElement!==viewerRef.current)return
    // Tight reveal zones: the bars must not pop up while the cursor is
    // nowhere near the edge (user request).
    const bounds=event.currentTarget.getBoundingClientRect(),topEdge=event.clientY-bounds.top<=44,bottomEdge=bounds.bottom-event.clientY<=32
    if(topEdge){setTopChromeVisible(true);clearTopChromeTimer()}else scheduleTopChromeHide()
    if(bottomEdge){setBottomChromeVisible(true);clearBottomChromeTimer()}else scheduleBottomChromeHide()
  }
  useEffect(()=>{
    const syncFullscreen=()=>{
      clearTopChromeTimer();clearBottomChromeTimer();setTopChromeVisible(true);setBottomChromeVisible(true)
      if(document.fullscreenElement===viewerRef.current){scheduleTopChromeHide();scheduleBottomChromeHide()}
    }
    document.addEventListener('fullscreenchange',syncFullscreen)
    return()=>{document.removeEventListener('fullscreenchange',syncFullscreen);clearTopChromeTimer();clearBottomChromeTimer()}
  },[])

  const throws = useMemo<ThrowRow[]>(() => {
    if (!replaySummary) return []
    return replaySummary.throws.map((t, index) => {
      const meta = replaySummary.rounds[t.roundIndex]
      return meta ? { roundIndex: t.roundIndex, meta, path: t.path, index } : null
    }).filter((t): t is ThrowRow => t !== null)
  }, [replaySummary])
  const spectatedRoundNumber=activeRound?.number
  const visibleThrows = useMemo(()=>{
    const roundMatch = roundFilter === 'all' ? () => true
      : roundFilter === 'current' ? (row: ThrowRow) => spectatedRoundNumber===undefined || row.meta.number === spectatedRoundNumber
      : (row: ThrowRow) => row.meta.number === Number(roundFilter)
    return throws.filter(row => (filter === 'all' || row.path.kind === filter) && roundMatch(row)).sort((a,b)=>a.meta.number-b.meta.number||(a.path.points[0]?.t??0)-(b.path.points[0]?.t??0)||a.index-b.index)
  },[throws,filter,roundFilter,spectatedRoundNumber])

  async function loadFile(file?: File) {
    if (!file) return
    if(!file.name.toLowerCase().endsWith('.dem')){reportError('Please choose a Counter-Strike 2 .dem file.',{fileName:file.name,fileSize:file.size,fileLastModified:file.lastModified?new Date(file.lastModified).toISOString():'(not available)',stage:'File validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''});return}
    const invoke=nativeApi.current
    if(!invoke){reportError('Demo parsing requires the desktop app.',{fileName:file.name,stage:'Initialization',errorName:'NativeApiMissing',errorStack:''});return}
    await loadNative({path:(file as any).path ?? file.name,name:file.name,size:file.size,modifiedMs:file.lastModified??0})
  }

  const fetchRound=useCallback(async (roundIndex:number):Promise<Round|null>=>{
    const cached=roundCacheRef.current.get(roundIndex)
    if(cached){ cacheRound(roundIndex,cached); return cached }
    const inflight=inFlightRoundRef.current.get(roundIndex)
    if(inflight) return inflight
    const invoke=nativeApi.current
    const key=cacheKeyRef.current
    if(!invoke||!key) return null
    const promise=(async()=>{
      const bytes=await invoke('cache_read_round',{key,roundIndex}) as ArrayBuffer|Uint8Array|number[]
      const arr=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes as ArrayBuffer)
      if(arr.byteLength===0) return null
      const round=decodeMsgpack(arr) as Round
      cacheRound(roundIndex,round)
      return round
    })().finally(()=>{ inFlightRoundRef.current.delete(roundIndex) })
    inFlightRoundRef.current.set(roundIndex,promise)
    return promise
  },[])

  async function applySummary(summary:ReplaySummary,generation:number,cacheKey:string){
    if(generation!==loadGeneration.current)return
    cacheKeyRef.current=cacheKey
    roundCacheRef.current=new Map()
    setReplaySummary(summary)
    setRoundIndex(0)
    setRoundFilter('current')
    setSelected(null)
    setFollowId('')
    setCameraMode('pov')
    lookOffset.current={yaw:0,pitch:0}
    timeRef.current=0
    setTime(0)
    setPlaying(false)
    setError('')
    // Load first round
    try{
      const round=await fetchRound(0)
      if(generation!==loadGeneration.current)return
      setActiveRound(round)
      const firstAlive=round?.frames.flatMap(frame=>frame.players).find(player=>player.alive)
      if(firstAlive) setFollowId(firstAlive.steamId)
      setProgressPercent(100)
      setProgress('')
    }catch(e){
      if(generation!==loadGeneration.current)return
      const err=e instanceof Error?e:new Error(String(e))
      reportError(`Failed to load round: ${err.message}`,{stage:'Round load',errorName:err.name,errorStack:err.stack??''})
    }
  }

  async function loadNative(info:{path:string;name:string;size:number;modifiedMs:number}) {
    const generation=++loadGeneration.current
    cancelPendingLoad.current?.()
    cancelPendingLoad.current=null
    errorDiagnostic.current={fileName:info.name,fileSize:info.size,fileLastModified:info.modifiedMs?new Date(info.modifiedMs).toISOString():'(not available)',stage:'Reading demo file',progressPercent:0,errorName:'',errorStack:'',message:'',occurredAt:''}
    const nav=navigator as Navigator&{deviceMemory?:number}
    const invoke=nativeApi.current
    if(!invoke){reportError('Native API is not available.',{stage:'Initialization',errorName:'NativeApiMissing',errorStack:''});return}
    setBusy(true); setError(''); setReplaySummary(null); setActiveRound(null); setSelected(null); setRoundIndex(0); setFollowId(''); setCameraMode('pov'); setPlaying(false); lookOffset.current={yaw:0,pitch:0}; timeRef.current=0; setTime(0); setProgressPercent(0); setProgress('Reading demo file')

    const cacheKey=cacheKeyFor(info.name,info.size,info.modifiedMs)
    let cancelled=false
    cancelPendingLoad.current=()=>{cancelled=true}
    try{
      // 1) Try cached summary
      setProgress('Checking cache\u2026')
      let summary:ReplaySummary|null=null
      try{
        const cached=await invoke('cache_read_summary',{key:cacheKey}) as ArrayBuffer|Uint8Array|number[]|null
        if(cancelled||generation!==loadGeneration.current)return
        if(cached){
          const arr=cached instanceof Uint8Array?cached:new Uint8Array(cached as ArrayBuffer)
          if(arr.length>0){
            summary=decodeMsgpack(arr) as ReplaySummary
          }
        }
      }catch(e){
        // Cache miss/corruption falls through to a fresh parse; log so a
        // poisoned cache entry is visible instead of silently re-parsing.
        console.warn('[demo] cached summary unreadable, parsing fresh',e)
      }

      if(!summary){
        // 2) Parse
        errorDiagnostic.current.stage='Native parse'
        setProgress('Parsing demo\u2026')
        let jobId=0
        try{
          jobId=await invoke('parse_demo_path',{path:info.path,cacheKey}) as number
        }catch(e){
          const err=e instanceof Error?e:new Error(String(e))
          throw new Error(`Parse start failed: ${err.message}`)
        }
        if(cancelled||generation!==loadGeneration.current){
          try{await invoke('parse_cancel',{job:jobId})}catch{}
          return
        }
        // Poll progress
        let done=false
        while(!done){
          if(cancelled||generation!==loadGeneration.current){
            try{await invoke('parse_cancel',{job:jobId})}catch{}
            return
          }
          await new Promise(r=>setTimeout(r,200))
          if(cancelled||generation!==loadGeneration.current){
            try{await invoke('parse_cancel',{job:jobId})}catch{}
            return
          }
          let prog:any=null
          try{ prog=await invoke('parse_progress',{job:jobId}) }catch{ prog=null }
          if(prog){
            // Rust sends [stage, tick, total, done] — the percent is tick/total
            // (stage: 0 = parsing, 1 = building replay, 2 = serializing).
            const [stage,current,total,isDone]=prog as [number,number,number,boolean]
            const percent=total>0?Math.min(100,Math.round(current/total*100)):0
            errorDiagnostic.current.stage=`Native parse (${current}/${total})`
            setProgressPercent(percent)
            setProgress(stage===0&&total>0?`${Math.round(current/1000)}k/${Math.round(total/1000)}k ticks`:stage===1?'Building replay\u2026':'Serializing replay\u2026')
            done=!!isDone
          }
        }
        // Wait for result (summary bytes)
        setProgress('Decoding summary\u2026')
        errorDiagnostic.current.stage='Decoding summary'
        const summaryBytes=await invoke('parse_wait',{job:jobId}) as ArrayBuffer|Uint8Array|number[]
        if(cancelled||generation!==loadGeneration.current)return
        const summaryArr=summaryBytes instanceof Uint8Array?summaryBytes:new Uint8Array(summaryBytes as ArrayBuffer)
        summary=decodeMsgpack(summaryArr) as ReplaySummary
      }

      if(cancelled||generation!==loadGeneration.current)return
      await applySummary(summary,generation,cacheKey)
    } catch (e) {
      if(generation===loadGeneration.current){
        const err=e instanceof Error?e:new Error(String(e))
        if(err.message!=='Demo parse cancelled.'){
          reportError(err.message,{stage:errorDiagnostic.current.stage||'Loading',errorName:err.name,errorStack:err.stack??'',progressPercent:errorDiagnostic.current.progressPercent})
        }
        setProgress('');setProgressPercent(0)
      }
    } finally {
      if(generation===loadGeneration.current){setBusy(false);cancelPendingLoad.current=null}
    }
  }

  async function nativePick(){
    const invoke=nativeApi.current
    if(!invoke){inputRef.current?.click();return}
    const info=await invoke('pick_demo_file') as {path:string;size:number;modifiedMs:number}|null
    if(!info)return
    const name=info.path.split('/').pop()??info.path
    if(!name.toLowerCase().endsWith('.dem')){reportError('Please choose a Counter-Strike 2 .dem file.',{fileName:name,fileSize:info.size,fileLastModified:'(not available)',stage:'File validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''});return}
    void loadNative({path:info.path,name,size:info.size,modifiedMs:info.modifiedMs})
  }

  function errorLogText(){
    const d=errorDiagnostic.current
    const nav=navigator as Navigator&{deviceMemory?:number}
    const tauriWindow=window as Window&{__TAURI_INTERNALS__?:unknown}
    return [
      'CS2 Demo Viewer Error Log',
      `App version: 0.1.0`,
      `Parser: source2-demo 0.5.11 (WebAssembly)`,
      `Occurred: ${d.occurredAt||new Date().toISOString()}`,
      `Error: ${d.message||error||'(unknown error)'}`,
      `Error type: ${d.errorName||'(not available)'}`,
      `File name: ${d.fileName}`,
      `File size: ${d.fileSize===null?'(not available)':`${d.fileSize} bytes`}`,
      `File last modified: ${d.fileLastModified}`,
      `Parser stage: ${d.stage||'(not available)'}`,
      `Parser progress: ${d.progressPercent}%`,
      `Runtime: ${tauriWindow.__TAURI_INTERNALS__?'Tauri WebView':'browser'}`,
      `User agent: ${nav.userAgent}`,
      `Platform: ${nav.platform}`,
      `Language: ${nav.language}`,
      `Hardware threads: ${nav.hardwareConcurrency??'(not available)'}`,
      `Device memory: ${nav.deviceMemory===undefined?'(not available)':`${nav.deviceMemory} GiB`}`,
      `Viewport: ${window.innerWidth}x${window.innerHeight}; screen ${screen.width}x${screen.height}; device pixel ratio ${devicePixelRatio}`,
      `Protocol: ${location.protocol}`,
      `Stack: ${d.errorStack||'(not available)'}`,
    ].join('\n')
  }

  async function copyErrorLog(button:HTMLButtonElement){
    const label=button.textContent??'COPY ERROR LOG'
    try{
      await navigator.clipboard.writeText(errorLogText())
      button.textContent='COPIED'
      window.setTimeout(()=>{if(button.isConnected)button.textContent=label},1200)
    }catch{
      const field=document.createElement('textarea')
      field.value=errorLogText();field.style.position='fixed';field.style.opacity='0';document.body.appendChild(field);field.select()
      const copied=document.execCommand('copy');field.remove()
      if(copied){button.textContent='COPIED';window.setTimeout(()=>{if(button.isConnected)button.textContent=label},1200)}
      else reportError('Could not copy the error log to the clipboard.',{stage:'Copy error log',errorName:'ClipboardError',errorStack:''})
    }
  }

  const watch=useCallback(async (row: ThrowRow)=>{
    const releaseTime=row.path.points[0]?.t??0
    setSelected(row)
    setRoundIndex(row.roundIndex)
    setFollowId(row.path.throwerSteamId ?? '')
    setCameraMode('pov')
    lookOffset.current={yaw:0,pitch:0}
    setPlaying(false)
    let round = roundCacheRef.current.get(row.roundIndex) ?? null
    if (!round) {
      try { round = await fetchRound(row.roundIndex) }
      catch (e) {
        const err = e instanceof Error ? e : new Error(String(e))
        reportError(`Round ${row.roundIndex + 1} could not be loaded: ${err.message}`, { stage: 'Throw watch', errorName: err.name, errorStack: err.stack ?? '' })
        return
      }
    }
    const roundStart = round?.frames[0]?.t ?? 0
    seekTo(Math.max(roundStart, releaseTime - 2))
  },[fetchRound])

  function stopReplay(){
    loadGeneration.current++
    cancelPendingLoad.current?.()
    cancelPendingLoad.current=null
    setBusy(false)
    setPlaying(false)
    audioEngine.current?.stopAll()
    setReplaySummary(null)
    setActiveRound(null)
    roundCacheRef.current=new Map()
    cacheKeyRef.current=''
    setSelected(null)
    setRoundIndex(0)
    setFollowId('')
    setCameraMode('pov')
    setFilter('all')
    setRoundFilter('all')
    setError('')
    setProgress('')
    setProgressPercent(0)
    timeRef.current=0
    setTime(0)
    fpsStatsRef.current.enabled=false
    fpsStatsRef.current.endedAt=performance.now()
    setFpsEnabled(false)
    lookOffset.current={yaw:0,pitch:0}
  }

  function seekTo(value:number){timeRef.current=value;setTime(value);clearLabelOcclusion()}

  const activeRoundIndex = selected?.roundIndex ?? roundIndex
  activeRoundIndexRef.current = activeRoundIndex
  useEffect(() => {
    if (!replaySummary) { setActiveRound(null); return }
    const idx = activeRoundIndex
    if (idx < 0 || idx >= replaySummary.rounds.length) { setActiveRound(null); return }
    const prefetchNext = () => {
      const next = idx + 1
      if (next < replaySummary.rounds.length && !roundCacheRef.current.has(next)) setTimeout(() => { fetchRound(next).catch(err=>console.warn('[demo] round prefetch failed',err)) }, 150)
    }
    const cached = roundCacheRef.current.get(idx)
    if (cached) { cacheRound(idx,cached); setActiveRound(cached); prefetchNext(); return }
    const gen = ++roundFetchGen.current
    const invoke = nativeApi.current
    const key = cacheKeyRef.current
    if (!invoke || !key) { setActiveRound(null); return }
    ;(async () => {
      try {
        const bytes = await invoke('cache_read_round', { key, roundIndex: idx }) as ArrayBuffer | Uint8Array | number[]
        if (roundFetchGen.current !== gen) return
        const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as ArrayBuffer)
        const round = decodeMsgpack(arr) as Round
        cacheRound(idx, round)
        setActiveRound(round)
        prefetchNext()
      } catch {
        if (roundFetchGen.current !== gen) return
        setActiveRound(null)
      }
    })()
  }, [replaySummary, activeRoundIndex, fetchRound])
  const soundCues=useMemo(()=>{
    if(!activeRound)return []
    // Side per player is constant within a round (halftime swaps happen
    // between rounds); the surface footstep soundevents are per team.
    const sides=new Map<string,Side>()
    for(const f of activeRound.frames){for(const p of f.players){if(!sides.has(p.steamId))sides.set(p.steamId,p.side)}}
    const cues=activeRound.events.flatMap(event=>{
      if(event.type==='shot'){
        const cue=gunSoundCue(event.t,event.weapon,{x:event.x,y:event.y,z:event.z},event.steamId,event.item)
        if(!cue)return []
        // 1:1 SoS path: the weapon's fire soundevent (SPECIAL1 when silenced,
        // SINGLE otherwise); the tick seeds the deterministic variant pick.
        return [{...cue,soundevent:weaponSoundevent(event.weapon,event.item),seed:event.tick}]
      }
      if(event.type==='kill'){
        // Headshot dink + death grunt straight from the game's feedback
        // soundevents; the involved players hear the attacker-feedback mix
        // when spectated in POV.
        const position={x:event.x,y:event.y,z:event.z}
        const local=cameraMode==='pov'&&((!!event.attackerSteamId&&event.attackerSteamId===followId)||event.victimSteamId===followId)
        return killSoundCue(event.t,event.headshot,position,local,event.attackerSteamId??event.victimSteamId??undefined)
      }
      if(event.type==='grenade'){
        const cue=grenadeSoundCue(event.t,event.kind,'detonate',{x:event.x,y:event.y,z:event.z})
        return cue?[cue]:[]
      }
      if(event.type==='jump'){
        const position={x:event.x,y:event.y,z:event.z}
        const local=!!event.steamId&&event.steamId===followId
        // Placeholder clips (footstep takes) until proper jump/land assets are
        // added; the followed player hears their own takeoff/landing quieter.
        const cue=event.land
          ?landCue(event.t,position,event.steamId,local?1.5:undefined)
          :jumpCue(event.t,position,event.steamId,local?0.9:undefined)
        return [cue]
      }
      if(event.type==='footstep'){
        const position={x:event.x,y:event.y,z:event.z}
        const side=event.steamId?sides.get(event.steamId):undefined
        if(event.steamId&&event.steamId===followId){
          // In the game you hear your own footsteps, just quieter than other
          // players' — play the followed player's steps as a quieter self sound.
          return [footstepCue(event.t,position,event.steamId,1.8,side)]
        }
        return [footstepCue(event.t,position,event.steamId,undefined,side)]
      }
      if(event.type==='equip'){
        const local=!!event.steamId&&event.steamId===followId
        // In POV the followed player's draw foley comes from the .vnmclip
        // CNmSoundEvents (frame-perfect) — skip the legacy hardcoded draw so
        // it doesn't double-play. Remote players keep the legacy cue.
        if(cameraMode==='pov'&&local&&event.weapon&&WEAPON_VIEWMODELS[event.weapon])return []
        const position={x:event.x,y:event.y,z:event.z}
        // Remote draws without a usable position cannot be placed in the world.
        if(!local&&(position.x===0&&position.y===0&&position.z===0))return []
        // Sequence-capable: USP-S plays the real slide rack, AK-47 foley +
        // charging handle; everything else falls back to the single clip.
        return handlingCues(event.t,'equip',event.weapon,event.steamId,local?undefined:position,local)
      }
      if(event.type==='reload'){
        const local=!!event.steamId&&event.steamId===followId
        // Same POV dedupe for reload: the reload clip's Clipin/Clipout/
        // BoltPull events carry the real choreography now.
        if(cameraMode==='pov'&&local&&event.weapon&&WEAPON_VIEWMODELS[event.weapon])return []
        const position={x:event.x,y:event.y,z:event.z}
        if(!local&&(position.x===0&&position.y===0&&position.z===0))return []
        // Sequence-capable: AK-47 mag-out -> mag-in -> bolt pull; USP-S clip
        // out -> clip in; everything else falls back to the single clip.
        return handlingCues(event.t,'reload',event.weapon,event.steamId,local?undefined:position,local)
      }
      if(event.type==='pickup'){
        // Bought/drawn weapons already play their draw via item_equip within a
        // moment; only play a pickup foley when no matching equip follows closely.
        const hasEquipNearby=activeRound.events.some(other=>
          other.type==='equip'
          &&other.steamId===event.steamId
          &&other.weapon===event.weapon
          &&other.t>=event.t
          &&other.t-event.t<0.3)
        if(hasEquipNearby)return []
        const local=!!event.steamId&&event.steamId===followId
        const position={x:event.x,y:event.y,z:event.z}
        if(!local&&(position.x===0&&position.y===0&&position.z===0))return []
  return handlingCues(event.t,'pickup',event.weapon,event.steamId,local?undefined:position,local)
      }
      return []
    })
    for(const path of activeRound.grenadePaths){
      const release=path.points[0]
      if(!release||!path.throw)continue
      const cue=grenadeSoundCue(release.t,path.kind,'throw',path.throw,path.throwerSteamId??undefined)
      if(cue)cues.push(cue)
    }
    // C4 audio: the demo carries no beep events (event-scan verified), so
    // the beep schedule is synthesized from the plant -> detonation delta
    // (that delta IS the bomb's timer), with the game's own _10sec fast
    // beeps for the final 10 seconds.
    const plantedEvent=activeRound.events.find(e=>e.type==='bomb_planted')
    const defusedEvent=activeRound.events.find(e=>e.type==='bomb_defused')
    const explodedEvent=activeRound.events.find(e=>e.type==='bomb_exploded')
    // The plant foley (c4.plant + keypad) belongs to the plant MOTION, not to
    // the planted confirmation: schedule it at the non-aborted
    // bomb_beginplant and drop the whole sequence when an abort lands
    // before the bomb actually plants.
    const plantStart=plantedEvent
      ?activeRound.events.filter(e=>e.type==='plant_start'&&!e.abort&&e.t<plantedEvent.t).at(-1)
      :undefined
    const plantAborted=plantStart&&plantedEvent
      ?activeRound.events.some(e=>e.type==='plant_start'&&e.abort&&e.t>plantStart.t&&e.t<plantedEvent.t)
      :false
    const plantedKey=plantedEvent?activeRound.bomb.find(k=>k.state==='planted'&&k.x!=null):undefined
    if(plantedEvent&&plantedKey&&plantedKey.x!=null&&plantedKey.y!=null){
      const bombPos={x:plantedKey.x,y:plantedKey.y,z:plantedKey.z??0}
      // The 2026 demos (mir.dem) never emit bomb_exploded; the bomb keyframe
      // switching to 'gone' at detonation is the fallback timestamp.
      const goneT=activeRound.bomb.find(k=>k.state==='gone'&&k.t>plantedEvent.t)?.t
      const endT=explodedEvent?explodedEvent.t:(defusedEvent?defusedEvent.t:(goneT??plantedEvent.t+40))
      if(plantStart&&!plantAborted){
        // POV on the planter: their own plant_c4 viewmodel animation already
        // plays the keypad + initiate through anim-events.json, so the world
        // cue keeps only c4.plant (no double foley).
        const planterId=plantStart.type==='plant_start'?plantStart.steamId:undefined
        const localPlanter=cameraMode==='pov'&&!!planterId&&planterId===followId
        cues.push(...c4PlantCue(plantStart.t,bombPos,localPlanter))
      }else{
        // Older demos without a usable plant_start: the same anim-event
        // rhythm anchored at the arm time (best available alignment).
        cues.push(...c4PlantCue(plantedEvent.t,bombPos))
      }
      // The plant itself is confirmed by c4.plantquiet at the bomb_planted
      // stamp (authored vol 0.4, flat to ~85u → 0 at ~299u) — the planter's
      // POV viewmodel only carries the arm/keypad tracks, so this is the
      // audible "bomb is planted" foley for everyone at the site.
      cues.push(c4PlantedCue(plantedEvent.t,bombPos))
      // The beep/acceleration curve and the 10s/2s milestones key off the
      // REAL bomb timer — planted+40s, or a proven earlier explosion. A
      // defused round's 'gone' keyframe is the DEFUSER picking the bomb up at
      // the defuse time, NOT the timer expiring: keying the curve off it made
      // beeps accelerate toward the defuse and fire the 10s/2s stings even
      // with e.g. 25s still on the clock. `endT` stays the round-end cutoff —
      // a defuse stops the schedule without accelerating toward itself.
      const detonationT=explodedEvent?.t??(defusedEvent?plantedEvent.t+40:(goneT??plantedEvent.t+40))
      cues.push(...c4BeepSchedule(plantedEvent.t,detonationT,bombPos,endT))
      // Detonation still plays when bomb_exploded is absent (2026 demos):
      // fall back to the 'gone' keyframe, but not when the round was defused.
      const explodeT=explodedEvent?.t??(!defusedEvent?goneT:undefined)
      if(explodeT!==undefined)cues.push(...c4ExplosionCue(explodeT,bombPos))
      for(const defuse of activeRound.defuses){
        if(defuse.startT>endT)continue
        cues.push(c4DefuseCue(defuse.startT,bombPos,false))
        if(defuse.defused)cues.push(c4DefuseCue(defuse.endT,bombPos,true))
      }
    }
    return cues.sort((a,b)=>a.t-b.t)
  },[activeRound,followId,cameraMode,surfacesRev])
  // Bullet-impact markers: damage events with an amount, shown as floating
  // "−HP" sprites on the victim's model when the playhead crosses them.
  const damageEffects=useMemo(()=>{
    if(!activeRound)return []
    return activeRound.events.filter((event):event is Extract<GameEvent,{type:'damage'}>=>
      event.type==='damage'&&(event.amount??0)>0&&!!event.victim)
  },[activeRound])
  const damageMarkersRef=useRef<{sprite:THREE.Sprite;mesh:THREE.Mesh;until:number}[]>([])
  function spawnDamageMarker(event:Extract<GameEvent,{type:'damage'}>){
    const api=sceneApi.current
    const mesh=api?.playerMeshes.get(event.victim!)
    if(!api||!mesh)return
    const text=`-${event.amount}`
    const font='700 64px Arial, sans-serif'
    const canvas=document.createElement('canvas');canvas.width=180;canvas.height=90
    const ctx=canvas.getContext('2d')!
    ctx.textAlign='center';ctx.textBaseline='middle';ctx.font=font
    ctx.shadowColor='rgba(0,0,0,0.9)';ctx.shadowBlur=8
    ctx.fillStyle=event.noScope?'#ffd257':'#ff5a5a'
    ctx.fillText(text,90,45)
    const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace
    const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,transparent:true,depthTest:false,depthWrite:false}))
    sprite.scale.set(0.06,0.03,1);sprite.position.set(0,42,0);sprite.renderOrder=12
    mesh.add(sprite)
    damageMarkersRef.current.push({sprite,mesh,until:performance.now()+1100})
  }
  function pruneDamageMarkers(now:number){
    const markers=damageMarkersRef.current
    for(let i=markers.length-1;i>=0;i--){
      const m=markers[i]
      if(now<m.until)continue
      m.mesh.remove(m.sprite);m.sprite.material.map?.dispose();m.sprite.material.dispose()
      markers.splice(i,1)
    }
  }
  useEffect(()=>{sceneApi.current?.invalidate()},[replaySummary,activeRound,selected,time,cameraMode,followId,playing,fpsEnabled,xrayEnabled])
  useEffect(()=>{
    const api=sceneApi.current
    if(!api) return
    const names=new Map<string,{name:string;compColor?:number}>()
    for(const p of replaySummary?.players??[]) names.set(p.steamId,{name:p.name??'Player',compColor:p.compColor})
    api.labelNames=names
  },[replaySummary])
  const roundEnd=activeRound?.frames.at(-1)?.t ?? activeRound?.postEndTick ?? 1
  const freezeDuration=activeRound&&replaySummary?Math.max(0,(activeRound.startTick-activeRound.freezeStartTick)/replaySummary.demoTickRate):15
  // Transport subscription: every rendered playback frame updates the seek
  // slider + timecode directly from the tick store. While the user drags the
  // slider (:active) the store stands down so the thumb never fights the
  // pointer; paused frames never tick (React renders the seeked value).
  useEffect(()=>{
    const update=(t:number)=>{
      const slider=seekSliderRef.current
      if(slider&&!slider.matches(':active'))slider.value=String(Math.min(t,roundEnd))
      const code=timecodeRef.current
      if(code)code.textContent=`${formatClock(t)} / ${formatClock(roundEnd)}`
    }
    playbackTickListeners.add(update)
    update(timeRef.current)
    return()=>{playbackTickListeners.delete(update)}
  },[roundEnd])
  const liveElapsed=Math.max(0,time-freezeDuration)
  const decisionTime=activeRound&&replaySummary?(activeRound.decidedTick-activeRound.freezeStartTick)/replaySummary.demoTickRate:Infinity
  // Single forward scan over the round's time-sorted event list, stopping at
  // \`time\`: replaces three full-list .filter()/.find() scans per render tick.
  const bombTimeline=useMemo(()=>{
    const result={plantedAt:undefined as number|undefined,defusedAt:undefined as number|undefined,bombEnded:false}
    if(!activeRound)return result
    for(const e of activeRound.events){
      if(e.t>time)break
      if(e.type==='bomb_planted')result.plantedAt=e.t
      else if(e.type==='bomb_defused'){if(result.plantedAt!==undefined&&e.t>=result.plantedAt)result.defusedAt=e.t;result.bombEnded=true}
      else if(e.type==='bomb_exploded'){if(result.plantedAt!==undefined&&e.t>=result.plantedAt)result.bombEnded=true}
    }
    return result
  },[activeRound,time])
  const plantedAt=bombTimeline.plantedAt
  const defusedAt=bombTimeline.defusedAt
  const bombDefused=defusedAt!==undefined
  const bombEnded=bombTimeline.bombEnded
  const bombRemaining=plantedAt===undefined?0:Math.max(0,40-(time-plantedAt))
  const bombActive=plantedAt!==undefined&&!bombEnded&&bombRemaining>0
  const clockPhase=time<freezeDuration?'FREEZETIME':time>=decisionTime?'ROUND END':bombActive?'BOMB':'LIVE'
  const clockSeconds=clockPhase==='FREEZETIME'?Math.max(0,Math.ceil(freezeDuration-time)):clockPhase==='BOMB'?bombRemaining:clockPhase==='LIVE'?Math.max(0,115-liveElapsed):0
  const bombProgress=bombActive?Math.max(0,Math.min(100,bombRemaining/40*100)):bombDefused&&plantedAt!==undefined?Math.max(0,Math.min(100,(40-(defusedAt!-plantedAt))/40*100)):0
  const clockText=formatClock(clockSeconds)
  // Latest C4 keyframe at or before t — the keyframe list is tick-ordered,
  // so scan forward and stop instead of filtering the whole list per render.
  const bombState=useMemo(()=>{let last:BombKeyframe|undefined;for(const frame of activeRound?.bomb??[]){if(frame.t>time)break;last=frame}return last},[activeRound,time])
  // T win by C4 detonation — for the broadcast win banner. Prefer the
  // parser's m_eRoundWinReason ('1' = TargetBombed). 2026 demos that omit
  // bomb_exploded events fall back to (planted, never defused, and the bomb
  // keyframes show it gone or the 40s fuse elapsed). reason '9' (T
  // elimination AFTER a plant) must NOT trip this: bombEnded stays false
  // there, so the fuse-elapsed check is the only trigger and it lines up
  // with the detonation in post-round.
  const explodedAtOrBefore=useMemo(()=>{for(const e of activeRound?.events??[]){if(e.t>time)break;if(e.type==='bomb_exploded'&&plantedAt!==undefined&&e.t>=plantedAt)return true}return false},[activeRound,time,plantedAt])
  const tBombDetonated=activeRound?.reason==='1'||(activeRound?.reason==null&&plantedAt!==undefined&&!bombDefused&&(explodedAtOrBefore||bombState?.state==='gone'||time>=plantedAt+40))

  // Active defuse attempt: the bar runs from startT over the kit duration
  // (5s with kit, 10s without) and stops at the actual end when aborted.
  const activeDefuse=activeRound?.defuses.find(d=>time>=d.startT&&time<d.endT)
  const defuseDuration=activeDefuse?(activeDefuse.hasKit?5:10):0
  const defuseProgress=activeDefuse?Math.min(100,(time-activeDefuse.startT)/defuseDuration*100):0
  const defuseDone=activeDefuse?Math.min(1,(time-activeDefuse.startT)/defuseDuration)>=1&&activeDefuse.defused:false
  // Live countdown for the defuse cell: time until the attempt finishes
  // (real end when aborted early, full duration otherwise), 0.00s format.
  const defuseTimeLeft=activeDefuse?Math.max(0,(activeDefuse.defused?activeDefuse.endT:activeDefuse.startT+defuseDuration)-time):0
  // CS2 flips the scoreboard the instant the round is decided (defuse,
  // elimination, explosion) — the parser's score snapshot is taken at the
  // round's START, so add the decided round's point as soon as the decision
  // time passes: CT 0 | 0 T flips to 1 - 0 immediately on the defuse.
  const roundWinnerNow=time>=decisionTime?activeRound?.winner??null:null
  const displayScoreCt=activeRound?String(activeRound.scoreCt+(roundWinnerNow==='CT'?1:0)):'--'
  const displayScoreT=activeRound?String(activeRound.scoreT+(roundWinnerNow==='T'?1:0)):'--'
  const hudPlayerId=followId||selected?.path.throwerSteamId||''
  const crosshairCode=playersById.get(hudPlayerId)?.crosshairCode
  const livePlayers=samplePlayers(activeRound??undefined,time)
  const hudPlayer=livePlayers.find(p=>p.steamId===hudPlayerId)
  // POV scope + flash state. Same deterministic zoom-stage walk the render
  // loop uses (playerEventIndex is memoized per round), evaluated here for
  // the HUD overlays.
  const povEventIndex=useMemo(()=>activeRound?playerEventIndex(activeRound):new Map<string,GameEvent[]>(),[activeRound])
  const povZoomStage=hudPlayer?playerZoomStage(povEventIndex.get(hudPlayerId)??[],hudPlayerId,time,hudPlayer.weapon,hudPlayer.alive, hudPlayer.scoped):0
  const sniperScoped=cameraMode==='pov'&&povZoomStage>0&&isSniperWeapon(hudPlayer?.weapon)
  // CS2-style movement inaccuracy on the scope: the reticle blurs with the
  // followed player's velocity, sampled from the 64 Hz motion stream around
  // the playback time. Crisp below ~20 u/s; ramps ~1→10px up to run speed;
  // running or airborne blurs ~13px and softens the dots.
  const scopeMotion=useMemo(()=>{
    if(!activeRound||!hudPlayerId)return null
    const motion=activeRound.motion
    if(!motion||motion.length<2)return null
    let lo=0,hi=motion.length
    while(lo<hi){const mid=(lo+hi)>>>1;if(motion[mid].t<=time)lo=mid+1;else hi=mid}
    const i2=Math.min(motion.length-1,Math.max(1,lo))
    const f2=motion[i2],f1=motion[i2-1]
    if(f2.t<=f1.t)return null
    const p1=f1.players.find(p=>p.steamId===hudPlayerId),p2=f2.players.find(p=>p.steamId===hudPlayerId)
    if(!p1||!p2)return null
    const dt=f2.t-f1.t
    return {vh:Math.hypot(p2.x-p1.x,p2.y-p1.y)/dt,vz:(p2.z-p1.z)/dt}
  },[activeRound,hudPlayerId,time])
  let scopeBlurPx=0,scopeOpacity=1
  if(scopeMotion){
    const {vh,vz}=scopeMotion
    // Crouching sharpens the scope like the game (ducked inaccuracy is a
    // fraction of standing); full duck keeps the reticle nearly crisp even
    // while moving.
    const duck=hudPlayer?.duck??0
    const duckScale=1-0.75*Math.min(1,duck)
    if(Math.abs(vz)>25){scopeBlurPx=13*duckScale;scopeOpacity=duck>0.5?.75:.55}
    else if(vh>150){scopeBlurPx=13*duckScale;scopeOpacity=duck>0.5?.8:.6}
    else if(vh>20){scopeBlurPx=(1+(vh-20)/130*9)*duckScale;scopeOpacity=1}
  }
  const scopeStyle={'--scope-blur':`${scopeBlurPx.toFixed(2)}px`,'--scope-opacity':scopeOpacity} as React.CSSProperties
  const povBlind=cameraMode==='pov'&&hudPlayer?.alive
    ? activeRound?.blinds.filter(b=>b.steamId===hudPlayerId&&time>=b.t&&time<b.t+b.duration).at(-1)
    : undefined
  const povFlashOpacity=povBlind?Math.max(0,Math.min(1,(povBlind.t+povBlind.duration-time)/1.6)):0
  const radarCal=replaySummary?radarCalibration[replaySummary.map]:undefined
  const radarFocus=livePlayers.find(p=>p.steamId===hudPlayerId&&p.alive)??livePlayers.find(p=>p.alive)
  const radarLower=!!(radarCal?.lower&&radarFocus&&radarFocus.z<radarCal.lower.maxZ)
  const activeRadar=radarCal?(radarLower?radarCal.lower!.radar:radarCal.radar):undefined
  // Cheap signature of the radar icon set; changes only when a player
  // spawns/dies/leaves, not on every 12 Hz playback re-render.
  const radarPlayerKey=livePlayers.map(p=>`${p.steamId}:${p.side}:${p.alive?1:0}`).join('|')
  // Stable identity for the MiniRadar players prop: the rendered icon set is
  // keyed by radarPlayerKey (positions are updated imperatively at 30 Hz),
  // so a new array identity per 12 Hz tick would defeat the memo for no
  // visual benefit.
  const radarPlayers=useMemo(()=>livePlayers,[radarPlayerKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const orderForBroadcast=(team:PlayerState[])=>[...team].sort((a,b)=>{const ca=playersById.get(a.steamId)?.compColor,cb=playersById.get(b.steamId)?.compColor;return (ca==null||ca<0?99:ca)-(cb==null||cb<0?99:cb)})
  const currentDemoTick=Math.floor((activeRound?.freezeStartTick??0)+time*(replaySummary?.demoTickRate??64))
  const playerHistory=useMemo(()=>{const history=new Map<string,{tick:number;state:PlayerState}[]>();for(const frame of activeRound?.frames??[])for(const state of frame.players){const samples=history.get(state.steamId)??[];samples.push({tick:frame.tick,state});history.set(state.steamId,samples)}return history},[activeRound])
  const connectionHistory=useMemo(()=>{const history=new Map<string,PlayerConnectionEvent[]>();for(const event of replaySummary?.connections??[]){const events=history.get(event.steamId)??[];events.push(event);history.set(event.steamId,events)}for(const events of history.values())events.sort((a,b)=>a.tick-b.tick);return history},[replaySummary])
  runtimeRef.current={round:activeRound??undefined,row:selected??undefined,timeRef,cameraMode,followId,playing,speed,fpsEnabled,xrayEnabled,lookOffset,movementKeys,connectionHistory,demoTickRate:replaySummary?.demoTickRate??64}
  // Cheap signature of what the side-mapping actually depends on (steamId,
  // side, alive, connection state): lets the memo below skip rebuilding its
  // maps on 12 Hz ticks where nothing relevant changed.
  const sideMappingSig=useMemo(()=>{let sig='';for(const state of livePlayers){const connection=latestAtOrBefore(connectionHistory.get(state.steamId),currentDemoTick);sig+=`${state.steamId}:${state.side}:${state.alive?1:0}:${connection?.connected===false?0:1};`}return sig},[livePlayers,connectionHistory,currentDemoTick])
  const currentSideByTeamStart=useMemo(()=>{
    const counts:Record<'CT'|'T',{CT:number;T:number}>={CT:{CT:0,T:0},T:{CT:0,T:0}}
    for(const state of livePlayers){
      const connection=latestAtOrBefore(connectionHistory.get(state.steamId),currentDemoTick)
      if(connection?.connected===false)continue
      const initialSide=playersById.get(state.steamId)?.startSide
      if(initialSide)counts[initialSide][state.side]++
    }
    const mapping=new Map<'CT'|'T','CT'|'T'>()
    for(const initialSide of ['CT','T'] as const){
      const sideCounts=counts[initialSide]
      if(sideCounts.CT!==sideCounts.T)mapping.set(initialSide,sideCounts.CT>sideCounts.T?'CT':'T')
    }
    return mapping
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[sideMappingSig,replaySummary,connectionHistory])
  // Signature of every value the roster cells display (health, gun, money,
  // armor, kit, grenades, alive/side, disconnect state, bomb carrier). The
  // roster rebuild (10 clones) + the CT/T sorts below then skip on 12 Hz
  // ticks where no displayed value changed — most ticks during a round.
  const rosterSig=useMemo(()=>{
    let sig=''
    for(const state of livePlayers){
      const connection=latestAtOrBefore(connectionHistory.get(state.steamId),currentDemoTick)
      sig+=`${state.steamId}:${state.side}:${state.alive?1:0}:${state.health}:${state.weapon}:${state.primary??''}:${state.money}:${state.equipValue}:${state.armor}:${state.helmet?1:0}:${state.defuser?1:0}:${state.grenades?.length??0}:${connection?.connected===false?0:1};`
    }
    return `${bombState?.state??''}:${bombState?.carrierSteamId??''}|${sig}`
  },[livePlayers,connectionHistory,currentDemoTick,bombState])
  const rosterPlayers=useMemo<HudPlayerState[]>(()=>{
    if(!replaySummary)return livePlayers
    const roster:HudPlayerState[]=[]
    const shown=new Set<string>()
    for(const state of livePlayers){
      const connection=latestAtOrBefore(connectionHistory.get(state.steamId),currentDemoTick)
      if(connection?.connected===false)continue
      roster.push(state);shown.add(state.steamId)
    }
    for(const player of replaySummary.players){
      if(shown.has(player.steamId))continue
      const connection=latestAtOrBefore(connectionHistory.get(player.steamId),currentDemoTick)
      const history=playerHistory.get(player.steamId)??[]
      const last=latestAtOrBefore(history,connection&&!connection.connected?connection.tick:currentDemoTick)
      const future=history[0]
      // Some demos only expose a player's first pawn sample after they join. Keep
      // the stable roster slot visible before that sample instead of omitting them.
      const initialSide=player.startSide==='CT'||player.startSide==='T'?player.startSide:'CT'
      const placeholder:PlayerState={steamId:player.steamId,x:0,y:0,z:0,yaw:0,pitch:0,health:0,alive:false,side:initialSide,weapon:'',primary:'',money:0,equipValue:0,armor:0}
      const stateSample=last??future
      const explicitlyDisconnected=connection?.connected===false||!last
      const initialSideForMapping=player.startSide==='CT'||player.startSide==='T'?player.startSide:undefined
      const currentSide=initialSideForMapping?currentSideByTeamStart.get(initialSideForMapping):undefined
      const baseState=stateSample?.state??placeholder
      const displayedSide=explicitlyDisconnected?(currentSide??baseState.side):baseState.side
      roster.push({...baseState,side:displayedSide,health:explicitlyDisconnected?0:baseState.health,alive:explicitlyDisconnected?false:baseState.alive,disconnected:explicitlyDisconnected})
    }
    return roster
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[rosterSig,replaySummary,playerHistory,connectionHistory,currentSideByTeamStart])
  const ctRoster=useMemo(()=>orderForBroadcast(rosterPlayers.filter(p=>p.side==='CT')),[rosterPlayers,playersById]) // eslint-disable-line react-hooks/exhaustive-deps
  const tRoster=useMemo(()=>orderForBroadcast(rosterPlayers.filter(p=>p.side==='T')),[rosterPlayers,playersById]) // eslint-disable-line react-hooks/exhaustive-deps
  const roundKdaBefore=useMemo(()=>{const result=new Map<string,{kills:number;deaths:number}>();if(!replaySummary)return result;const idx=activeRoundIndex;for(let ri=0;ri<idx&&ri<(replaySummary.roundKda?.length??0);ri++){const delta=replaySummary.roundKda[ri]??{};for(const [steamId,d] of Object.entries(delta)){const prev=result.get(steamId)??{kills:0,deaths:0};prev.kills+=d.kills;prev.deaths+=d.deaths;result.set(steamId,prev)}}return result},[replaySummary,activeRoundIndex])
  // Kill times for the active round, sorted (events are tick-ordered): the
  // K/D table only changes when a kill lands, so a binary-searched kill
  // count gates the map rebuild instead of re-scanning all events per tick.
  const roundKillTimes=useMemo(()=>{const out:number[]=[];for(const e of activeRound?.events??[])if(e.type==='kill')out.push(e.t);return out},[activeRound])
  const killCountNow=(()=>{let lo=0,hi=roundKillTimes.length;while(lo<hi){const mid=(lo+hi)>>>1;if(roundKillTimes[mid]<=time)lo=mid+1;else hi=mid}return lo})()
  const roundKda=useMemo(()=>{const result=new Map([...roundKdaBefore].map(([id,kd])=>[id,{...kd}]));if(!activeRound)return result;for(const e of activeRound.events){if(e.type!=='kill'||e.t>time)continue;if(e.attackerSteamId){const s=result.get(e.attackerSteamId)??{kills:0,deaths:0};s.kills++;result.set(e.attackerSteamId,s)}const d=result.get(e.victimSteamId)??{kills:0,deaths:0};d.deaths++;result.set(e.victimSteamId,d)}return result
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[roundKdaBefore,activeRound,killCountNow])
  useEffect(()=>{
    if(!playing||!activeRound||!replaySummary)return
    // Cached marker nodes: querySelectorAll over the radar subtree every tick
    // at 30 Hz cost real GC/CPU; the icon set only changes when the React
    // tree re-renders MiniRadar (playerKey), so refresh the cache then and
    // reuse the elements between renders. playerKey is in the dep array, so
    // the interval restarts (and re-reads the DOM) whenever it changes.
    const iconCache=new Map<string,HTMLElement>()
    const refreshCache=()=>{
      iconCache.clear()
      radarMapRef.current?.querySelectorAll<HTMLElement>('.radar-player[data-player-id]').forEach(icon=>{
        iconCache.set(icon.dataset.playerId??'',icon)
      })
    }
    refreshCache()
    const updateMarkers=()=>{
      const players=samplePlayersInto(activeRound,timeRef.current,radarPlayerScratch,radarPoseScratch)
      const byId=new Map(players.map(player=>[player.steamId,player]))
      const focus=players.find(player=>player.steamId===hudPlayerId&&player.alive)??players.find(player=>player.alive)
      const lower=!!(radarCalibration[replaySummary.map]?.lower&&focus&&focus.z<radarCalibration[replaySummary.map]!.lower!.maxZ)
      for(const [steamId,icon] of iconCache){
        const player=byId.get(steamId)
        const point=player?radarPoint(replaySummary.map,player.x,player.y):null
        const otherFloor=!!(radarCalibration[replaySummary.map]?.lower&&player&&(player.z<radarCalibration[replaySummary.map]!.lower!.maxZ)!==lower)
        if(!player?.alive||!point||point.x<0||point.x>1||point.y<0||point.y>1||otherFloor){icon.style.display='none';continue}
        icon.style.display='grid';icon.style.left=`${point.x*100}%`;icon.style.top=`${point.y*100}%`;icon.style.transform=`translate(-50%,-50%) rotate(${90-player.yaw}deg)`
      }
    }
    updateMarkers()
    // Invoked from the render rAF at ~30 Hz (see render()); no own interval.
    radarMarkersRef.current=updateMarkers
    return()=>{radarMarkersRef.current=null}
  },[playing,activeRound,replaySummary,hudPlayerId,radarPlayerKey])
  const renderRosterPlayer=(p:HudPlayerState,side:'left'|'right')=>{
    const kd=roundKda.get(p.steamId)??{kills:0,deaths:0}
    const health=p.alive?Math.max(0,Math.min(100,p.health)):0
    const gun=rosterGun(p)
    const gunIcon=equipmentIcon(gun)
    const hasBomb=bombState?.state==='carried'&&bombState.carrierSteamId===p.steamId
    const activeBlind=p.disconnected?undefined:activeRound?.blinds.filter(blind=>blind.steamId===p.steamId&&time>=blind.t&&time<blind.t+blind.duration).at(-1)
    const flashOpacity=activeBlind?Math.min(.68,.68*(1-(time-activeBlind.t)/activeBlind.duration)):0
    return <button type="button" onClick={()=>{if(!p.disconnected){setFollowId(p.steamId);setCameraMode('pov')}}} className={`roster-player ${side} ${p.disconnected?'disconnected':p.alive?'':'dead'} ${flashOpacity>0?'flash-blinded':''} ${p.steamId===hudPlayerId?'selected':''}`} style={{'--health-fill':`${p.disconnected?0:health}%`,'--flash-opacity':flashOpacity} as React.CSSProperties} key={p.steamId}>
      <span className="roster-name-row"><b>{playerMeta(p.steamId)}</b></span>
      <span className="roster-weapon-slot">{!p.disconnected&&p.alive&&gunIcon&&<img className="equipment-weapon-icon" src={gunIcon} alt={gun} title={gun}/>}</span>
      <span className="roster-health">{p.disconnected?<img src="/icons/cs2/disconnect.svg" alt="Disconnected" title="Disconnected"/>:health}</span>
      <span className="roster-kd" aria-label={`${kd.kills} kills, ${kd.deaths} deaths`}>
        {!p.disconnected&&<>
        <img className="roster-kd-icon" src="/icons/cs2/domination.svg" alt="Kills" title="Kills"/><b>{kd.kills}</b>
        <img className="roster-kd-icon" src="/icons/cs2/icon_suicide.svg" alt="Deaths" title="Deaths"/><b>{kd.deaths}</b>
        </>}
      </span>
      <span className="roster-money">{!p.disconnected&&`$${Math.max(0,p.money).toLocaleString('en-US')}`}</span>
      <span className="roster-utility-slot">{p.alive&&(p.grenades??[]).map((g,i)=>{const src=equipmentIcon(g);return src?<img key={`${g}-${i}`} src={src} alt={g} title={g}/>:null})}</span>
      <span className="roster-armor-icon-slot">{p.alive&&p.armor>0&&<img className="roster-armor-icon" src={p.helmet?'/icons/cs2/armor_helmet.svg':'/icons/cs2/armor.svg'} alt={p.helmet?'Kevlar and helmet':'Kevlar'} title={p.helmet?'Kevlar and helmet':'Kevlar'}/>}</span>
      <span className="roster-kit-slot">{side==='left'&&p.alive&&p.defuser&&<img src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}</span>
      <span className="roster-bomb-slot">{side==='right'&&p.alive&&hasBomb&&<img src="/icons/cs2/c4.svg" alt="Bomb" title="Bomb"/>}</span>
    </button>
  }
  const sideAtTick=(steamId:string|null|undefined,tick:number):'CT'|'T'|undefined=>{
    if(!steamId)return undefined
    return latestAtOrBefore(playerHistory.get(steamId),tick)?.state.side??playersById.get(steamId)?.startSide
  }
  // Killfeed window: one forward scan over the time-sorted event list.
  const recentKills=useMemo(()=>{const out:KillEvent[]=[];if(!activeRound)return out;for(const e of activeRound.events){if(e.t>time)break;if(e.type==='kill'&&e.t>=time-7)out.push(e)}return out},[activeRound,time]).map(event=>({kind:'kill' as const,id:`kill:${event.tick}:${event.attackerSteamId??''}:${event.victimSteamId}`,t:event.t,event}))
  const recentDisconnects=(replaySummary?.connections??[]).filter(event=>!event.connected&&activeRound&&event.tick>=activeRound.freezeStartTick&&event.tick<=currentDemoTick&&event.tick>=currentDemoTick-(replaySummary?.demoTickRate??64)*7).map(event=>({kind:'disconnect' as const,id:`disconnect:${event.tick}:${event.steamId}`,t:(event.tick-(activeRound?.freezeStartTick??0))/(replaySummary?.demoTickRate??64),steamId:event.steamId,tick:event.tick}))
  const recentFeed=[...recentKills,...recentDisconnects].filter(item=>item.t<=time&&item.t>=time-7).sort((a,b)=>b.t-a.t).slice(0,4).map(item=>({...item,opacity:Math.max(0,Math.min(1,(7-(time-item.t))/1.35))}))
  const killfeedSignature=recentFeed.map(item=>item.id).join('|')
  useLayoutEffect(()=>{
    const feed=frameRef.current?.querySelector<HTMLElement>('.killfeed')
    if(!feed)return
    if(killfeedContext.current.replaySummary!==replaySummary||killfeedContext.current.round!==activeRound){
      killfeedPositions.current.clear()
      killfeedMounted.current=false
      killfeedContext.current={replaySummary,round:activeRound}
    }
    const entries=Array.from(feed.querySelectorAll<HTMLElement>('[data-kill-id]'))
    const nextPositions=new Map<string,number>()
    const animate=killfeedMounted.current&&!window.matchMedia('(prefers-reduced-motion: reduce)').matches
    for(const entry of entries){
      const id=entry.dataset.killId
      if(!id)continue
      const top=entry.getBoundingClientRect().top
      nextPositions.set(id,top)
      const oldTop=killfeedPositions.current.get(id)
      if(!animate)continue
      if(oldTop!==undefined){
        const delta=oldTop-top
        if(Math.abs(delta)>1)entry.animate([{transform:`translateY(${delta}px)`},{transform:'translateY(0)'}],{duration:260,easing:'cubic-bezier(.2,.75,.25,1)'})
      }else{
        entry.animate([{opacity:0,transform:'translateY(-7px)'},{opacity:1,transform:'translateY(0)'}],{duration:220,easing:'ease-out'})
      }
    }
    killfeedPositions.current=nextPositions
    killfeedMounted.current=true
  },[killfeedSignature,replaySummary,activeRound])
  function stepFrame(direction:number) { const frames=activeRound?.frames ?? [];const t=timeRef.current;const ix=frames.findIndex(f=>f.t>t+.001);const index=direction>0?(ix<0?frames.length-1:ix):frames.filter(f=>f.t<t-.001).length-1;if(frames[index])seekTo(frames[index].t) }
  async function gotoRound(next:number) {
    if(!replaySummary)return
    next=Math.min(replaySummary.rounds.length-1,Math.max(0,next))
    setRoundIndex(next)
    if(roundFilter!=='all')setRoundFilter('current')
    const meta=replaySummary.rounds[next]
    const row=throws.find(x=>x.meta.number===meta.number)
    setSelected(row??null)
    setPlaying(false)
    let round:Round|null=null
    try{
      round = await fetchRound(next)
    }catch(e){
      const err=e instanceof Error?e:new Error(String(e))
      reportError(`Round ${meta?.number??next} could not be loaded: ${err.message}`,{stage:'Round switch',errorName:err.name,errorStack:err.stack??''})
      seekTo(0)
      return
    }
    if(!round){ seekTo(0); return }
    seekTo(round.frames[0]?.t??0)
    // Keep spectating the player we were watching: they carry across rounds
    // (a grenade-throw row only redirects when the previous follow is gone
    // from the round — dead or disconnected — so an auto-next-round never
    // jumps teams and never flips the viewmodel's side).
    const prior=row?.path.throwerSteamId??followId
    const carried=prior?round.frames[0]?.players.find(player=>player.steamId===prior):undefined
    if(carried&&carried.alive){ setFollowId(carried.steamId); setCameraMode('pov') }
    else { const firstAlive=round.frames.flatMap(frame=>frame.players).find(player=>player.alive); setFollowId(firstAlive?.steamId??replaySummary.players[0]?.steamId??''); setCameraMode('pov') }
  }
  function changeRound(direction:number) { gotoRound(roundIndex+direction) }
  // WebKitGTK rejects exitFullscreen()/requestFullscreen() with
  // InvalidStateError when the document isn't activatable (e.g. pressed
  // while a large demo parse keeps the view busy) — a benign user action,
  // so log to console instead of surfacing the error banner.
  async function toggleFullscreen(){
    const target=viewerRef.current
    if(!target)return
    try{
      if(document.fullscreenElement)await document.exitFullscreen()
      else await target.requestFullscreen()
    }catch(err){console.warn('[app] fullscreen toggle rejected',err)}
  }

  useEffect(()=>{
    const handler=(event:KeyboardEvent)=>{
      const target=event.target as HTMLElement|null
      const tag=target?.tagName
      // Range sliders (seek/volume) must NOT swallow shortcuts: only real
      // text entry blocks the global keybindings.
      const inputType=tag==='INPUT'?(target as HTMLInputElement).type:''
      const isTextEntry=(tag==='INPUT'&&!['range','button','checkbox','radio','file'].includes(inputType))||tag==='TEXTAREA'||Boolean(target?.isContentEditable)
      if(isTextEntry)return
      // Tab must never move focus onto any UI control.
      if(event.key==='Tab'){event.preventDefault();event.stopPropagation();if(document.activeElement instanceof HTMLElement)document.activeElement.blur();return}
      const key=event.key.toLowerCase()
      // A focused button/slider/dropdown would otherwise re-fire on Space or
      // nudge on Arrow keys — release focus whenever a shortcut is handled.
      const releaseFocus=()=>{const el=document.activeElement;if(el instanceof HTMLButtonElement||el instanceof HTMLSelectElement||(el instanceof HTMLInputElement&&el.type==='range'))el.blur()}
      if(event.code==='Space'||key===' '){event.preventDefault();event.stopPropagation();releaseFocus();if(!event.repeat)togglePlayback();return}
      if(key==='f'){event.preventDefault();event.stopPropagation();releaseFocus();if(!event.repeat)void toggleFullscreen();return}
      if(key==='x'){event.preventDefault();event.stopPropagation();releaseFocus();if(!event.repeat){setXrayEnabled(v=>!v);clearLabelOcclusion()}return}
      if(cameraMode==='free'&&['w','a','s','d','shift'].includes(key)){movementKeys.current.add(key);event.preventDefault();event.stopPropagation();return}
      if(key==='arrowup'||key==='arrowdown'){event.preventDefault();event.stopPropagation();releaseFocus();const rt=runtimeRef.current;const list=(replaySummary?.players??[]).filter(p=>samplePlayers(rt.round,rt.timeRef.current).find(s=>s.steamId===p.steamId)?.alive);if(list.length){const cur=list.findIndex(p=>p.steamId===followId);const next=cur<0?0:(cur+(key==='arrowup'?1:-1)+list.length)%list.length;setFollowId(list[next].steamId);if(cameraMode!=='pov')setCameraMode('pov')}}
      else if(key==='arrowleft'||key==='arrowright'){event.preventDefault();event.stopPropagation();releaseFocus();if(event.shiftKey)changeRound(key==='arrowleft'?-1:1);else seekTo(Math.max(0,Math.min(roundEnd,timeRef.current+(key==='arrowleft'?-5:5))))}
      else if(key===','){event.preventDefault();event.stopPropagation();releaseFocus();stepFrame(-1)}
      else if(key==='.'){event.preventDefault();event.stopPropagation();releaseFocus();stepFrame(1)}
      else if(key==='-'||key==='_'){event.preventDefault();event.stopPropagation();releaseFocus();setSpeed(value=>Math.max(.25,value/2))}
      else if(key==='='||key==='+'){event.preventDefault();event.stopPropagation();releaseFocus();setSpeed(value=>Math.min(8,value*2))}
      else if(key==='v'){event.preventDefault();event.stopPropagation();releaseFocus();setCameraMode('pov')}
      else if(key==='c'){event.preventDefault();event.stopPropagation();releaseFocus();setCameraMode('free')}
      else if(key>='1'&&key<='9'){event.preventDefault();event.stopPropagation();releaseFocus();const player=replaySummary?.players[Number(key)-1];if(player){setFollowId(player.steamId);setCameraMode('pov')}}
    }
    const release=()=>movementKeys.current.clear()
    const up=(event:KeyboardEvent)=>movementKeys.current.delete(event.key.toLowerCase())
    // Clicked controls never keep focus: Space/Arrow keyups would re-trigger
    // them. (Selects are excluded here so their dropdown stays open.)
    const pointerUp=()=>{requestAnimationFrame(()=>{const el=document.activeElement;if(el instanceof HTMLButtonElement||(el instanceof HTMLInputElement&&el.type==='range'))el.blur()})}
    // Changing a select/slider returns focus to the page immediately.
    const onChange=(event:Event)=>{const el=event.target as HTMLElement|null;if(el instanceof HTMLSelectElement||(el instanceof HTMLInputElement&&el.type==='range'))el.blur()}
    window.addEventListener('keydown',handler,true)
    window.addEventListener('keyup',up)
    window.addEventListener('pointerup',pointerUp)
    window.addEventListener('change',onChange,true)
    window.addEventListener('blur',release)
    return()=>{window.removeEventListener('keydown',handler,true);window.removeEventListener('keyup',up);window.removeEventListener('pointerup',pointerUp);window.removeEventListener('change',onChange,true);window.removeEventListener('blur',release)}
  },[replaySummary,roundEnd,cameraMode,togglePlayback,followId])

  useEffect(() => {
    if (!canvasRef.current) return
    const host = canvasRef.current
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
      hudViewport = { w, h } // the label badge sprites' ortho frustum
      sceneApi.current?.invalidate()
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
    ensureBombModel(api)
    // Warm the defuser kit model too, so the first dropped kit never waits on
    // a network fetch that starts only when a CT with a kit dies.
    ensureDefuserModel(api)
    sceneApi.current = api
    // Weapon viewmodels: the manager attaches loaded models to the camera
    // itself (camera must be in the scene graph for children to render).
    const viewmodels = new ViewmodelManager()
    // Frame-perfect CNmSoundEvents (.vnmclip m_events) -> POV foley audio.
    // Only the followed player's clips while POV + playing; the soundevents
    // runtime applies each event's authored volume, so no cue-table gain.
    viewmodels.setSoundHandler((soundevent) => {
      const rt = runtimeRef.current
      if (rt.playing && rt.cameraMode === 'pov') audioEngine.current?.playSoundevent(soundevent, { local: true })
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
    setVmPreload({ done: 0, total: Object.keys(WEAPON_VIEWMODELS).length })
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
      setVmPreload({ done: d, total: grandTotal })
      emitEvent('vm-preload-progress',{done:d,total:grandTotal,phase:'load'})
    }, lowRam).then(() => {
      // Bytes are in RAM; now actually parse/build each viewmodel, still
      // behind the splash. Throttled in warmupAll so the UI stays live.
      return viewmodels.warmupAll((d) => {
        const done=loadTotal+d
        setVmPreload({ done, total: grandTotal })
        emitEvent('vm-preload-progress',{done,total:grandTotal,phase:'build'})
      },lowRam)
    }).finally(() => {
      setVmPreload(null)
      emitEvent('vm-preload-progress',{done:grandTotal,total:grandTotal,phase:'build'})
      emitEvent('vm-preload-done')
    })
    let pointerId=-1,startX=0,startY=0
    const onDown=(e:PointerEvent)=>{if(runtimeRef.current.cameraMode!=='pov'||e.button!==0)return;pointerId=e.pointerId;startX=e.clientX;startY=e.clientY;renderer.domElement.setPointerCapture(e.pointerId);e.preventDefault()}
    const onUp=(e:PointerEvent)=>{if(pointerId===e.pointerId){const clicked=Math.hypot(e.clientX-startX,e.clientY-startY)<6;pointerId=-1;if(renderer.domElement.hasPointerCapture(e.pointerId))renderer.domElement.releasePointerCapture(e.pointerId);if(clicked){const rect=renderer.domElement.getBoundingClientRect(),pointer=new THREE.Vector2((e.clientX-rect.left)/rect.width*2-1,-((e.clientY-rect.top)/rect.height)*2+1),picker=new THREE.Raycaster();picker.setFromCamera(pointer,camera);const hit=picker.intersectObjects([...api.playerMeshes.values()],true).find(item=>item.object.visible);if(hit){for(const[id,root]of api.playerMeshes){if(hit.object===root||root.children.includes(hit.object as THREE.Object3D)){setFollowId(id);setCameraMode('pov');break}}}}}}
    renderer.domElement.style.touchAction='none';renderer.domElement.addEventListener('pointerdown',onDown);renderer.domElement.addEventListener('pointerup',onUp);renderer.domElement.addEventListener('pointercancel',onUp)
    let lastMarkerAt=0
    const render = () => {
      const runtimeProbe=runtimeRef.current
      // Decide the loop continuation FIRST and hold a non-zero api.raf for
      // the whole frame: OrbitControls.update() fires its 'change' event
      // mid-render (damping reacts to the manual WASD camera move), and an
      // invalidate() seeing raf==0 there would spawn a SECOND parallel
      // render loop — every WASD frame rendered twice, the free camera's
      // stutter. Schedule-first makes invalidate() a no-op mid-frame.
      const keepLooping=runtimeProbe.playing||(runtimeProbe.cameraMode==='free'&&runtimeProbe.movementKeys.current.size>0)
      if(keepLooping)api.raf=requestAnimationFrame(render)
      else api.raf=0
      const now=performance.now(),dt=Math.min(.05,(now-api.lastFrameAt)/1000),runtime=runtimeRef.current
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
      const stats=fpsStatsRef.current
      const measure=runtime.fpsEnabled&&stats.enabled
      // Advance playback first (merged loop): time, audio cues, damage
      // markers, kill-cam handoff. updateSceneFrame below then samples the
      // post-advance clock in the same frame. Timed as its own stage —
      // before this was measured, ~19 ms/frame hid inside it (audio
      // listener sampling, cue scans, HUD signature).
      const tStep=measure?performance.now():0
      playbackStepRef.current?.(now)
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
      if(now-lastMarkerAt>=33){lastMarkerAt=now;radarMarkersRef.current?.()}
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
      if(runtime.fpsEnabled)renderPassRef.current={pass1:{calls:pass1Calls,tris:pass1Tris},pass2:{calls:infoNow.calls-pass1Calls,tris:infoNow.triangles-pass1Tris}}
      if(measure){stats.frames++;stats.sampleFrames++;if(stats.rafIntervals.length<480)stats.rafIntervals.push(frameMs);if(runtime.playing){stats.playingFrames++;stats.playingMs+=frameMs;const clockTime=runtime.timeRef.current;if(stats.lastClockTime===null)stats.lastClockTime=clockTime;else if(clockTime>stats.lastClockTime){stats.playbackClockAdvances++;stats.playbackTimelineDelta+=clockTime-stats.lastClockTime;stats.lastClockTime=clockTime}else if(clockTime===stats.lastClockTime)stats.playbackClockSameRenders++}else{stats.pausedFrames++;stats.pausedMs+=frameMs;stats.lastClockTime=null}const sampleMs=now-stats.sampleStart;if(sampleMs>=500){stats.current=stats.sampleFrames*1000/sampleMs;stats.average=stats.frames*1000/Math.max(1,now-stats.startedAt);stats.min=Math.min(stats.min,stats.current);stats.max=Math.max(stats.max,stats.current);stats.sampleFrames=0;stats.sampleStart=now;setFpsDisplay({current:stats.current,average:stats.average})}}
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
    audioEngine.current?.setOccluder((from,to)=>{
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
    return () => { cancelAnimationFrame(api.raf);audioEngine.current?.setOccluder(null);observer.disconnect();renderer.domElement.removeEventListener('pointerdown',onDown);renderer.domElement.removeEventListener('pointerup',onUp);renderer.domElement.removeEventListener('pointercancel',onUp);controls.dispose();disposeSilhouetteRig(sil);renderer.dispose();host.removeChild(renderer.domElement);api.kitTemplate?.geometry.dispose();(api.kitTemplate?.material as THREE.Material|undefined)?.dispose();api.kitTemplate=null;api.kitMeshes.clear();defuserModelLoad=null;sceneApi.current=null }
  }, [])

  // Refill the per-player viewmodel settings whenever a replaySummary loads.
  useEffect(() => {
    vmPlayerSettings.clear()
    for (const p of replaySummary?.players ?? []) {
      if (p.viewmodelFov && p.viewmodelOffset) vmPlayerSettings.set(p.steamId, { fov: p.viewmodelFov, offset: p.viewmodelOffset })
    }
  }, [replaySummary])

  // Ground-surface footstep data follows the replay map.
  useEffect(() => {
    void setAudioMap(replaySummary?.map ?? null)?.then(() => setSurfacesRev(v => v + 1))
  }, [replaySummary])

  useEffect(() => {
    const api = sceneApi.current
    if (!api || !replaySummary) return
    // Dispose the whole map object recursively (the packed .glb is one
    // merged mesh, the fallback geometry a single Mesh — handle both).
    const disposeMap = (object: THREE.Object3D) => {
      object.traverse(child => {
        const mesh = child as THREE.Mesh
        if (!mesh.isMesh) return
        ;(mesh.geometry as THREE.BufferGeometry & { boundsTree?: MeshBVH }).boundsTree = undefined
        mesh.geometry.dispose()
        const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
        for (const m of mats) {
          (m as THREE.MeshLambertMaterial).map?.dispose() // texture GPU memory too
          m.dispose()
        }
      })
    }
    if (api.collisionMesh) { api.scene.remove(api.collisionMesh); api.collisionMesh.geometry.dispose(); (api.collisionMesh.material as THREE.Material).dispose(); api.collisionMesh = null }
    if (api.mesh) { const old=api.mesh;api.scene.remove(old);disposeMap(old);api.mesh = null }
    let cancelled = false
    const finishMap = (object: THREE.Object3D) => {
      if (cancelled) { disposeMap(object); api.collisionMesh?.geometry.dispose(); return }
      api.scene.add(object)
      api.mesh = object
      // The query-only collision mesh (never rendered) rides along.
      if (api.collisionMesh) api.scene.add(api.collisionMesh)
      // Tighten the camera far plane to the loaded map's bounds: the default
      // 12000 covers maps several times this size and wastes depth precision.
      api.scene.updateMatrixWorld(true)
      const mapBounds = new THREE.Box3().setFromObject(object)
      if (!mapBounds.isEmpty()) {
        const far = THREE.MathUtils.clamp(mapBounds.getSize(new THREE.Vector3()).length() * 1.15 + 500, 4000, 12000)
        api.camera.far = far; api.camera.updateProjectionMatrix()
        api.vmCamera.far = far; api.vmCamera.updateProjectionMatrix()
      }
      // Pre-compile shader programs for both passes NOW (map load + splash
      // warmup done): without this, the first shot of a firefight pays the
      // program-link stall. compile() walks material variants only — cheap
      // against a built scene, and a no-op for already-compiled programs.
      try {
        api.renderer.compile(api.scene, api.camera)
        api.renderer.compile(api.vmScene, api.vmCamera)
      } catch (e) { console.warn('shader warmup failed', e) }
      api.invalidate()
    }
    // Packed .glb first (scripts/pack-maps.mjs — viewer-space coordinates
    // baked at pack time, game units × 39.3701 with axes verified against
    // the mesh.bin.gz grid and demo player coordinates). Falls back to the
    // colored mesh.bin.gz when the export GLB wasn't packed for this map.
    const loadGlb = async (): Promise<THREE.Object3D> => {
      const response = await fetch(`/maps/${replaySummary.map}.glb`)
      if (!response.ok) throw new Error('no .glb map asset')
      const buffer = await response.arrayBuffer()
      const gltf = await new Promise<GLTF>((resolve, reject) =>
        makeGltfLoader().parse(buffer, '', resolve, reject))
      const object = gltf.scene
      // The packed GLB carries real tiled albedo textures (WebP) per material.
      // GLTFLoader gives MeshStandardMaterial; lighting is baked per-vertex
      // into a color attribute (mapChunks.bakeVertexLighting) and the map
      // draws with MeshBasicMaterial (zero per-fragment lighting). Meshes
      // that can't be baked (multi-material groups) keep Lambert with the
      // hemi + sun lights. Translucent decal materials (bombsite
      // letters, graffiti, road markings) keep alpha blending + no depth
      // writes; alpha-tested foliage/grates keep their MASK cutoff.
      // Facing: keep the export's own culling (opaque geometry is FrontSide);
      // forcing DoubleSide made the GPU shade every backface of 1M+ tris.
      object.updateMatrixWorld(true)
      const bakeLights = findMapLights(api.scene)
      // Solid collision: merge every opaque mesh into ONE invisible mesh with
      // a single MeshBVH, so label + audio occlusion rays traverse one BVH
      // instead of looping over 240+ child meshes per query. Transparent,
      // alpha-tested (decals/graffiti/glass/foliage) geometry is excluded —
      // it neither blocks sound nor meaningfully occludes labels.
      object.traverse(child => {
        const mesh = child as THREE.Mesh
        if (!mesh.isMesh) return
        const out = convertMapMaterial(mesh, bakeLights)
        // Audio occluder = opaque geometry only (decals, glass and foliage
        // must not block sound).
        mesh.userData.audioOccluder = !out.transparent && !(out.alphaTest > 0)
        // No per-sub-mesh BVH: label + audio rays only ever query the merged
        // collision mesh below, so per-sub-mesh BVHs were dead weight (and
        // expensive: one BVH build per sub-mesh at load).
        mesh.raycast = acceleratedRaycast
      })
      // Merge solid world geometry into one collision mesh (world space —
      // matrixWorld applies the meshopt decode scale/offset nodes).
      let totalVerts = 0, totalIdx = 0
      const baseGeo = new Map<THREE.BufferGeometry, { pos: THREE.BufferAttribute; idx: ArrayLike<number>; matrix: THREE.Matrix4 }>()
      const collect = (root: THREE.Object3D) => {
        root.traverse(child => {
          const mesh = child as THREE.Mesh
          if (!mesh.isMesh || !mesh.userData.audioOccluder) return
          const geo = mesh.geometry as THREE.BufferGeometry
          if (baseGeo.has(geo)) return
          const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined
          if (!posAttr) return
          const idx = geo.index?.array ?? (() => { const a = new Uint32Array(posAttr.count); for (let i = 0; i < a.length; i++) a[i] = i; return a })()
          baseGeo.set(geo, { pos: posAttr, idx, matrix: mesh.matrixWorld })
          totalVerts += posAttr.count
          totalIdx += idx.length
        })
      }
      collect(object)
      const merged = new THREE.BufferGeometry()
      if (totalVerts > 0) {
        const positions = new Float32Array(totalVerts * 3)
        const indices = totalVerts < 65536 ? new Uint16Array(totalIdx) : new Uint32Array(totalIdx)
        let vOff = 0, iOff = 0
        const v = new THREE.Vector3()
        for (const { pos, idx, matrix } of baseGeo.values()) {
          for (let i = 0; i < pos.count; i++) {
            v.fromBufferAttribute(pos, i).applyMatrix4(matrix)
            positions[(vOff + i) * 3] = v.x
            positions[(vOff + i) * 3 + 1] = v.y
            positions[(vOff + i) * 3 + 2] = v.z
          }
          const use32 = indices instanceof Uint32Array
          for (let i = 0; i < idx.length; i++) {
            indices[iOff + i] = use32 ? idx[i] + vOff : (idx[i] as number) + vOff
          }
          vOff += pos.count
          iOff += idx.length
        }
        merged.setAttribute('position', new THREE.BufferAttribute(positions, 3))
        merged.setIndex(new THREE.BufferAttribute(indices, 1))
      }
      // DoubleSide: the merged positions keep their export winding, and a
      // FrontSide BVH lets audio/label rays pass through walls seen from
      // their back side (leaving through the far wall of a building).
      const collision = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide }))
      collision.visible = false
      collision.name = 'map-collision'
      ;(merged as THREE.BufferGeometry & { boundsTree?: MeshBVH }).boundsTree = new MeshBVH(merged)
      collision.raycast = acceleratedRaycast
      api.collisionMesh = collision
      // Split the joined map meshes into spatial chunks LAST: the collision
      // merge above keyed vertices by whole-mesh geometry, which chunking
      // would duplicate. Chunking replaces large meshes with per-cell meshes
      // that share the source attributes; it also tags detail-only meshes
      // (MASK material / merged small props) for the per-frame distance cull.
      const chunks = chunkMapMeshes(object)
      api.detailCullMeshes = chunks.detail
      // Coarse-grid PVS over the structural chunks (conservative BVH cell
      // occlusion — hides only whole-rooms-behind-walls, never a sightline).
      api.pvs = new ChunkPvs(collision, chunks.structural)
      object.traverse(o => { o.matrixAutoUpdate = false })
      return object
    }
    loadGlb().then(finishMap).catch(() => {
      const src = `/maps/${replaySummary.map}.mesh.bin.gz`
      void fetch(src).then(async response => {
      if (!response.ok) throw new Error('No 3D map asset')
      let buffer = await response.arrayBuffer()
      if (new Uint8Array(buffer,0,2)[0] === 0x1f) buffer = await new Response(new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
      const view = new DataView(buffer), headerLength = view.getUint32(4,true), header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,8,headerLength)))
      let offset = (8 + headerLength + 3) & ~3
      const positions = new Int16Array(buffer,offset,header.nv * 3); offset = (offset + positions.byteLength + 3) & ~3
      const sourceIndices = new Uint32Array(buffer,offset,header.ni)
      const colors = new Uint8Array(buffer,offset + sourceIndices.byteLength,header.nv * 3)
      // Keep the exported triangle index buffer intact. Color-based filtering,
      // duplicate-face removal, and topology simplification can delete valid
      // surfaces or merge across map material boundaries, causing visible holes,
      // stray colored faces, and unstable depth overlap.
      const indices = sourceIndices
      const pos = new Float32Array(header.nv*3), col = new Float32Array(header.nv*3)
      for (let i=0;i<header.nv;i++) { pos[i*3]=positions[i*3]; pos[i*3+1]=positions[i*3+2]; pos[i*3+2]=-positions[i*3+1]; for (let c=0;c<3;c++){const v=colors[i*3+c]/255;col[i*3+c]=v<=.04045?v/12.92:((v+.055)/1.055)**2.4} }
      // Restore the known-good whole-map geometry; keep the lightweight material.
      let geometry = new THREE.BufferGeometry(); geometry.setAttribute('position',new THREE.BufferAttribute(pos,3)); geometry.setAttribute('color',new THREE.BufferAttribute(col,3)); geometry.setIndex(new THREE.BufferAttribute(indices,1))
      // BVH-accelerated raycast for the 2D label occlusion checks: without it
      // every label raycast walks the whole triangle soup and the frame rate
      // collapses when x-ray (which bypasses the raycast) is off.
      ;(geometry as THREE.BufferGeometry & { boundsTree?: MeshBVH }).boundsTree = new MeshBVH(geometry)
      const map = new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide})); map.frustumCulled=true
      map.raycast = acceleratedRaycast
      finishMap(map)
    }).catch(() => { /* Keep a navigable scene and the 2D minimap if no geometry exists for this map. */ })
    })
    return () => { cancelled=true }
  }, [replaySummary])

  useEffect(() => {
    const api=sceneApi.current;if(!api)return
    for(const object of [...api.trajectories.children]){
      api.trajectories.remove(object)
      const line=object as THREE.Line
      line.geometry.dispose()
      ;(line.material as THREE.Material).dispose()
    }
    for(const smoke of api.smokes){api.scene.remove(smoke.mesh);smoke.mesh.geometry.dispose();(smoke.mesh.material as THREE.Material).dispose()}
    api.smokes=[]
    // In-flight grenade pool clones ride the old round's scene — drop them.
    for(const mesh of api.projectilePool.values())api.scene.remove(mesh)
    api.projectilePool.clear()
    // Defuse-kit meshes belong to the round's ground items; rebuild them fresh.
    // Template instances share the cached defuser GLB geometry/material — only
    // dispose the fallback pouches' own buffers.
    for(const mesh of api.kitMeshes.values()){
      api.scene.remove(mesh)
      mesh.traverse(o=>{const m=o as THREE.Mesh;if(!m.isMesh)return;if(api.kitTemplate&&m.geometry===api.kitTemplate.geometry)return;m.geometry.dispose();(m.material as THREE.Material).dispose()})
    }
    api.kitMeshes.clear()
    for(const path of activeRound?.grenadePaths??[]){
      if(path.points.length<2)continue
      const geo=new THREE.BufferGeometry().setFromPoints(path.points.map(p=>new THREE.Vector3(p.x,p.z,-p.y)))
      const line=new THREE.Line(geo,new THREE.LineBasicMaterial({color:kindColor[path.kind]??'#ffffff',transparent:true,opacity:.95}))
      line.userData.startTime=path.points[0].t
      line.userData.endTime=path.points[path.points.length-1].t
      line.userData.times=path.points.map(p=>p.t)
      line.frustumCulled=true
      api.trajectories.add(line)
    }
    const smokeEvents=activeRound?.events.filter(event=>event.type==='grenade'&&event.kind==='smoke')??[]
    for(const event of smokeEvents){if(event.type!=='grenade')continue;const material=new THREE.MeshBasicMaterial({color:'#8d969b',side:THREE.DoubleSide});const dome=new THREE.Mesh(new THREE.SphereGeometry(200,24,14,0,Math.PI*2,0,Math.PI/2),material);dome.position.set(event.x,event.z,-event.y);dome.renderOrder=3;api.scene.add(dome);api.smokes.push({mesh:dome,start:event.t,end:event.endT})}
    const roundPlayers=new Map<string,PlayerState>()
    for(const frame of activeRound?.frames??[])for(const state of frame.players)if(!roundPlayers.has(state.steamId))roundPlayers.set(state.steamId,state)
    const live=new Set(roundPlayers.keys())
    for(const state of roundPlayers.values()){
      let mesh=api.playerMeshes.get(state.steamId)
      if(!mesh){
        const material=new THREE.MeshLambertMaterial({color:state.side==='CT'?'#75a9e7':'#e9a05e'})
        const bodyGeo=new THREE.CapsuleGeometry(10,38,4,8)
        const headGeo=new THREE.SphereGeometry(8,12,8)
        const headingGeo=new THREE.BoxGeometry(15,3,5)
        mesh=new THREE.Mesh(bodyGeo,material); mesh.visible=false; mesh.userData.side=state.side
        const head=new THREE.Mesh(headGeo,material); head.position.set(0,35,0); mesh.add(head)
        const heading=new THREE.Mesh(headingGeo,material); heading.position.set(15,7,0); mesh.add(heading)
        api.playerMeshes.set(state.steamId,mesh); api.playerGroup.add(mesh)
      }
      if(mesh.userData.side!==state.side){
        mesh.userData.side=state.side
        ;(mesh.material as THREE.MeshStandardMaterial).color.set(state.side==='CT'?'#75a9e7':'#e9a05e')
      }
      createSilhouetteMeshes(state.steamId, state.side, mesh, api.sil)
    }
    for(const[id,mesh]of api.playerMeshes)if(!live.has(id)){
      api.playerGroup.remove(mesh)
      mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose()
      removeSilhouetteMeshes(id, api.sil)
      for(const child of mesh.children)if((child as THREE.Mesh).isMesh)(child as THREE.Mesh).geometry.dispose()
      api.playerMeshes.delete(id)
    }
  },[replaySummary,activeRound,roundIndex])

  useEffect(() => {
    if(!playing||!activeRound)return
    const hudPlayerId=followId||selected?.path.throwerSteamId||''
    hudSigRef.current='' // force one render on (re)install so stale sigs never pin a stale HUD
    let last=performance.now(),uiTick=0
    const end=activeRound.frames.at(-1)?.t??time
    let cueIndex=soundCues.findIndex(cue=>cue.t>timeRef.current)
    if(cueIndex<0)cueIndex=soundCues.length
    let effectIndex=damageEffects.findIndex(event=>event.t>timeRef.current)
    if(effectIndex<0)effectIndex=damageEffects.length
    let lastPlaybackTime=timeRef.current
    const watchedDeaths=cameraMode==='pov'&&followId?activeRound.events.filter((event):event is KillEvent=>event.type==='kill'&&event.victimSteamId===followId&&!!event.attackerSteamId).sort((a,b)=>a.t-b.t):[]
    let deathIndex=watchedDeaths.findIndex(event=>event.t>timeRef.current)
    if(deathIndex<0)deathIndex=watchedDeaths.length
    const step=(now:number)=>{
      const dt=Math.max(0,(now-last)/1000);last=now
      const current=timeRef.current,next=current+dt*speed
      if(next>=end){timeRef.current=end;setTime(end);setPlaying(false);return}
      const soughtBackward=current<lastPlaybackTime-.05
      const soughtForward=current-lastPlaybackTime>dt*speed+.15
      if(soughtBackward||soughtForward){
        cueIndex=soundCues.findIndex(cue=>cue.t>current);if(cueIndex<0)cueIndex=soundCues.length
        effectIndex=damageEffects.findIndex(event=>event.t>current);if(effectIndex<0)effectIndex=damageEffects.length
        for(const m of damageMarkersRef.current){m.mesh.remove(m.sprite);m.sprite.material.map?.dispose();m.sprite.material.dispose()}
        damageMarkersRef.current=[]
      }
      else if(audioEnabled){
        // Listener ear for spatial pan + wall occlusion. POV: the followed
        // player's eye (+64u above their feet z). Other camera modes: the
        // camera pose converted back to CS2 space (x, -z, y) so audio stays
        // anchored to what the viewer sees, with yaw from the camera forward.
        let listener:{x:number;y:number;yaw:number;z?:number}|undefined
        if(cameraMode==='pov'){
          const listenerState=samplePlayersInto(activeRound,current,listenerPlayerScratch,listenerPoseScratch).find(player=>player.steamId===followId)
          listener=listenerState?{x:listenerState.x,y:listenerState.y,yaw:listenerState.yaw,z:listenerState.z+64-18*(listenerState.duck??0)}:undefined
        }else{
          const cam=sceneApi.current?.camera
          if(cam){
            cam.getWorldDirection(audioDir)
            listener={x:cam.position.x,y:-cam.position.z,z:cam.position.y,yaw:Math.atan2(-audioDir.z,audioDir.x)*180/Math.PI}
          }
        }
        while(cueIndex<soundCues.length&&soundCues[cueIndex].t<=next){
          if(soundCues[cueIndex].t>current)void audioEngine.current?.play(soundCues[cueIndex],listener)?.catch?.((err:unknown)=>console.warn('[demo-audio] cue failed',err))
          cueIndex++
        }
        while(effectIndex<damageEffects.length&&damageEffects[effectIndex].t<=next){
          const event=damageEffects[effectIndex]
          if(event.t>current)spawnDamageMarker(event)
          effectIndex++
        }
        pruneDamageMarkers(now)
      }
      lastPlaybackTime=next
      while(deathIndex<watchedDeaths.length&&watchedDeaths[deathIndex].t<=current)deathIndex++
      const death=watchedDeaths[deathIndex]
      if(death&&death.t<=next){
        deathIndex++
        const killerId=death.attackerSteamId!
        window.setTimeout(()=>{if(timeRef.current>=death.t&&cameraMode==='pov'&&followId===death.victimSteamId){setFollowId(killerId);setCameraMode('pov')}},1000)
      }
      timeRef.current=next
      // Transport first: the seek slider + timecode follow every rendered
      // frame through the imperative tick store — no React re-render.
      emitPlaybackTime(next)
      // React re-render only when the discrete HUD signature changed
      // (roster values, clock text, bomb/defuse bars, killfeed, POV scope
      // and flash overlays, radar trails). A quiet stretch of gameplay —
      // running, holding an angle — never touches the React tree now.
      if(now-uiTick>=83){
        uiTick=now
        const sig=hudTickSignature(activeRound,next,samplePlayersInto(activeRound,next,hudSigPlayers,hudSigPoses),{
          hudPlayerId,cameraMode,demoTickRate:replaySummary?.demoTickRate??64,freezeDuration,decisionTime,
          killTimes:roundKillTimes,povEvents:povEventIndex.get(hudPlayerId),connectionHistory,
        })
        if(sig!==hudSigRef.current){hudSigRef.current=sig;setTime(next)}
      }
    }
    // The step is driven by the scene effect's render rAF (single loop); no
    // rAF scheduling of our own.
    playbackStepRef.current=step
    timeRef.current=timeRef.current||time
    return()=>{playbackStepRef.current=null;audioEngine.current?.stopAll()}
  },[playing,activeRound,speed,followId,cameraMode,soundCues,damageEffects,audioEnabled,selected,roundKillTimes,povEventIndex,connectionHistory])

  async function copy(text: string, button?: HTMLButtonElement) {
    try {
      await navigator.clipboard.writeText(text)
      if (button) {
        const label = button.textContent ?? ''
        button.textContent = 'COPIED'
        window.setTimeout(() => { if (button.isConnected) button.textContent = label }, 1200)
      }
    } catch { reportError('Clipboard access was blocked by the browser.',{stage:'Clipboard write',errorName:'ClipboardError',errorStack:''}) }
  }
  function toggleFpsMonitor() {
    if(fpsStatsRef.current.enabled){fpsStatsRef.current.enabled=false;fpsStatsRef.current.endedAt=performance.now();setFpsEnabled(false);return}
    const now=performance.now()
    fpsStatsRef.current={enabled:true,startedAt:now,endedAt:0,sampleStart:now,sampleFrames:0,frames:0,current:0,average:0,min:Infinity,max:0,playingFrames:0,playingMs:0,pausedFrames:0,pausedMs:0,motionTickTransitions:0,repeatedPoseFrames:0,skippedMotionTicks:0,followedTransformChanges:0,playbackClockAdvances:0,playbackClockSameRenders:0,playbackTimelineDelta:0,lastClockTime:null,lastMotionRound:null,lastMotionTick:null,lastFollowId:'',lastFollowTransform:null,rafIntervals:[],stageMs:{scene:[],world:[],vm:[],labels:[],step:[],other:[]}}
    setFpsDisplay({current:0,average:0});setFpsEnabled(true)
  }
  function rafCadenceLines(stats:FpsStats):string {
    // Median frame interval of the RAW rAF callbacks. The GPU render is cheap
    // (see draw calls below); if the median sits near 33.3 ms while the scene
    // is trivial, the WebView/OS is throttling rAF itself — macOS Low Power
    // Mode pins WKWebView rAF at 30Hz, and macOS 13-15 also cap WKWebView at
    // 60Hz regardless of display refresh.
    const iv=[...stats.rafIntervals].sort((a,b)=>a-b)
    if(!iv.length)return 'Raw rAF cadence: no frames sampled'
    const med=iv[Math.floor(iv.length/2)],p10=iv[Math.floor(iv.length*.1)]
    const lines=[`Raw rAF cadence: median ${med.toFixed(1)} ms / p10 ${p10.toFixed(1)} ms over ${iv.length} intervals`]
    if(med>24)lines.push('  ⚠ rAF is throttled well below 60Hz while the GPU is nearly idle → WebView/OS cap, not render cost. On macOS check Low Power Mode (pins WKWebView rAF at 30Hz); macOS 13-15 also cap WKWebView at 60Hz — the bundled tauri-plugin-macos-fps lifts that cap.')
    return lines.join('\n')
  }
  function copyFpsLog(button:HTMLButtonElement) {
    const stats=fpsStatsRef.current,now=performance.now(),elapsedMs=Math.max(0,(stats.endedAt||now)-stats.startedAt)
    const average=stats.frames&&elapsedMs>0?stats.frames*1000/elapsedMs:stats.average
    const motion=activeRound?.motion??[]
    const motionSpan=motion.length>1?motion[motion.length-1].t-motion[0].t:0
    const motionRate=motionSpan>0?(motion.length-1)/motionSpan:0
    const motionTickGap=motion.length>1?(motion[motion.length-1].tick-motion[0].tick)/(motion.length-1):0
    let uniqueMotionTimes=motion.length?1:0
    for(let i=1;i<motion.length;i++)if(motion[i].t!==motion[i-1].t)uniqueMotionTimes++
    const uniqueMotionTimeRate=motionSpan>0?(uniqueMotionTimes-1)/motionSpan:0
    const followedId=followId||selected?.path.throwerSteamId||''
    const followedMotion=motion.flatMap(frame=>{const player=frame.players.find(item=>item.steamId===followedId);return player?[{t:frame.t,x:player.x,y:player.y,z:player.z,yaw:player.yaw,pitch:player.pitch}]:[]})
    let sourceTransformChanges=0
    for(let i=1;i<followedMotion.length;i++){
      const previous=followedMotion[i-1],current=followedMotion[i]
      if(previous.x!==current.x||previous.y!==current.y||previous.z!==current.z||previous.yaw!==current.yaw||previous.pitch!==current.pitch)sourceTransformChanges++
    }
    const followedSpan=followedMotion.length>1?followedMotion[followedMotion.length-1].t-followedMotion[0].t:0
    const sourceTransformRate=followedSpan>0?sourceTransformChanges/followedSpan:0
    const render=sceneApi.current?.renderer.info.render
    const gl=sceneApi.current?.renderer.getContext()
    const debugInfo=gl?.getExtension('WEBGL_debug_renderer_info') as {UNMASKED_RENDERER_WEBGL:number}|null
    const gpu=gl?(debugInfo?String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)):String(gl.getParameter(gl.RENDERER))):'unavailable'
    const lines=[
      'CS2 Demo Viewer FPS Log',
      `Map: ${replaySummary?.map??'No demo loaded'}`,
      `Average FPS: ${average.toFixed(2)}`,
      `Current FPS: ${stats.current.toFixed(2)}`,
      `Min / max sampled FPS: ${Number.isFinite(stats.min)?stats.min.toFixed(2):'--'} / ${stats.max?stats.max.toFixed(2):'--'}`,
      `Frames measured: ${stats.frames}`,
      `Measurement duration: ${(elapsedMs/1000).toFixed(2)} s`,
      `Playback average FPS: ${stats.playingMs? (stats.playingFrames*1000/stats.playingMs).toFixed(2):'--'} (${stats.playingFrames} frames, ${(stats.playingMs/1000).toFixed(2)} s)`,
      `Playback clock updates seen by renderer: ${stats.playingMs?(stats.playbackClockAdvances*1000/stats.playingMs).toFixed(2):'--'} per second; same-time renders ${stats.playingFrames?((stats.playbackClockSameRenders/stats.playingFrames)*100).toFixed(1):'0.0'}%; timeline rate ${stats.playingMs?(stats.playbackTimelineDelta/(stats.playingMs/1000)).toFixed(3):'--'}x`,
      `Parsed motion samples (active round): ${motion.length} frames over ${motionSpan.toFixed(2)} s (${motionRate.toFixed(2)} samples/s; ${uniqueMotionTimes} unique timestamps at ${uniqueMotionTimeRate.toFixed(2)}/s; ${motion.length-uniqueMotionTimes} duplicate timestamps; average gap ${motionTickGap.toFixed(2)} demo ticks; demo tick rate ${replaySummary?.demoTickRate??'--'} Hz)`,
      `Followed-player changes in parsed motion: ${sourceTransformChanges} across ${followedMotion.length} samples (${sourceTransformRate.toFixed(2)} changes/s)`,
      `Playback motion ticks presented: ${stats.playingMs?(stats.motionTickTransitions*1000/stats.playingMs).toFixed(2):'--'} per second (${stats.motionTickTransitions} distinct ticks)`,
      `Playback repeated pose renders: ${stats.repeatedPoseFrames} (${stats.playingFrames?((stats.repeatedPoseFrames/stats.playingFrames)*100).toFixed(1):'0.0'}% of playback frames)`,
      `Raw motion ticks skipped between rendered poses: ${stats.skippedMotionTicks}`,
      `Followed-player transform changes: ${stats.followedTransformChanges}`,
      `Paused average FPS: ${stats.pausedMs? (stats.pausedFrames*1000/stats.pausedMs).toFixed(2):'--'} (${stats.pausedFrames} frames, ${(stats.pausedMs/1000).toFixed(2)} s)`,
      rafCadenceLines(stats),
      ...stageLines(stats),
      `Camera: ${cameraMode}; playback: ${playing?'playing':'paused'} at ${speed}x`,
      `Canvas: ${canvasRef.current?.clientWidth??0}x${canvasRef.current?.clientHeight??0}; device pixel ratio: ${window.devicePixelRatio}`,
      `WebGL renderer: ${gpu}`,
      `Last frame world pass: ${renderPassRef.current.pass1.calls} draw calls, ${renderPassRef.current.pass1.tris} triangles`,
      `Last frame viewmodel pass: ${renderPassRef.current.pass2.calls} draw calls, ${renderPassRef.current.pass2.tris} triangles`,
      `Last frame total: ${renderPassRef.current.pass1.calls+renderPassRef.current.pass2.calls} draw calls, ${renderPassRef.current.pass1.tris+renderPassRef.current.pass2.tris} triangles`,
    ].join('\n')
    void copy(lines,button)
  }
  const playerMeta = useCallback((steamId: string | null) => playersById.get(steamId??'')?.name ??'--',[playersById])
  const throwPos = selected?.path.throw
  const copyPos = throwPos ?? (hudPlayer ? {x:hudPlayer.x,y:hudPlayer.y,z:hudPlayer.z,pitch:hudPlayer.pitch??0,yaw:hudPlayer.yaw} : undefined)
  const setposCommand=copyPos?`setpos ${copyPos.x.toFixed(6)} ${copyPos.y.toFixed(6)} ${copyPos.z.toFixed(6)};setang ${copyPos.pitch.toFixed(6)} ${copyPos.yaw.toFixed(6)} 0`:''

  return <main className={`app-shell${replaySummary ? ' has-replay' : ' empty-app'}`} onDragEnter={e=>{e.preventDefault();dropDepth.current++;setIsDropping(true)}} onDragOver={e=>{e.preventDefault();e.dataTransfer.dropEffect='copy'}} onDragLeave={e=>{e.preventDefault();dropDepth.current=Math.max(0,dropDepth.current-1);if(!dropDepth.current)setIsDropping(false)}} onDrop={e=>{e.preventDefault();dropDepth.current=0;setIsDropping(false);const file=Array.from(e.dataTransfer.files).find(f=>f.name.toLowerCase().endsWith('.dem'));if(file)void loadFile(file);else{const dropped=e.dataTransfer.files[0];reportError('Drop a Counter-Strike 2 .dem file here.',{fileName:dropped?.name??'(unknown)',fileSize:dropped?.size??null,fileLastModified:dropped?.lastModified?new Date(dropped.lastModified).toISOString():'(not available)',stage:'Dropped file validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''})}}}>
    {isDropping&&<div className="drop-overlay"><div><strong>Drop CS2 demo to open</strong><span>Files are read locally in your browser.</span></div></div>}
    {vmPreload&&<div className="drop-overlay vm-preload" style={{pointerEvents:'auto'}}><div className="parsing-state"><h2>Preparing weapon models</h2><div className="parse-track"><div style={{width:`${Math.round(vmPreload.done/Math.max(1,vmPreload.total)*100)}%`}}/></div><span>{vmPreload.done} / {vmPreload.total} loaded</span></div></div>}
    <header className="topbar"><div className="brand"><span className="brand-wordmark">CS2</span><span className="brand-title">Demo Viewer</span></div><input ref={inputRef} type="file" accept=".dem" hidden onChange={e=>{void loadFile(e.currentTarget.files?.[0]);e.currentTarget.value=""}}/></header>
    <section className="body-grid">
      <aside className="sidebar"><div className="nav-item active">Demo Viewer</div></aside>
      <section className="content"><div className="page-head"><div><div className="eyebrow">MAP: {(replaySummary?.map??'').replace(/^de_/i,'').toUpperCase() || '--'}</div><h1>{replaySummary ? `${replaySummary.finalCtName || 'CT'} vs ${replaySummary.finalTName || 'T'}` : 'Review every throw in 3D.'}{replaySummary&&<span className="head-score">{replaySummary.finalScoreCt} : {replaySummary.finalScoreT}</span>}</h1>{!replaySummary&&<p>Open a CS2 .dem file to inspect player POV, grenade paths and lineups.</p>}</div></div>
        {error && <div className="error-banner"><span>{error}</span><button type="button" className="error-log-copy" onClick={e=>void copyErrorLog(e.currentTarget)}>COPY ERROR LOG</button></div>}
        <div className="viewer-grid">
          <div className={`viewer-column${topChromeVisible?'':' top-chrome-hidden'}${bottomChromeVisible?'':' bottom-chrome-hidden'}`} ref={viewerRef} onPointerMove={handleViewerPointerMove}>
            <div className="replay-tools">
              <select aria-label="Camera mode" value={cameraMode} onChange={e=>setCameraMode(e.target.value as typeof cameraMode)}><option value="pov">Player POV</option><option value="follow">Third-Person</option><option value="tactical">Top-Down</option><option value="free">Free camera</option></select>
              <span className="camera-hint">{cameraMode==='pov'?'Recorded aim':'Free camera to move'}</span>
              {replaySummary&&<details className="fps-menu"><summary>{fpsEnabled?`FPS ${fpsDisplay.current.toFixed(0)}`:'FPS'}</summary><div className="fps-menu-panel"><strong>Frame rate monitor</strong><span>Live {fpsDisplay.current.toFixed(1)} FPS · Average {fpsDisplay.average.toFixed(1)} FPS</span><button type="button" className={fpsEnabled?'active':''} aria-pressed={fpsEnabled} onClick={toggleFpsMonitor}>{fpsEnabled?'Stop monitoring':'Start monitoring'}</button><button type="button" disabled={!fpsStatsRef.current.frames} onClick={e=>copyFpsLog(e.currentTarget)}>Copy FPS log</button></div></details>}
              {replaySummary&&<div className="trajectory-legend" aria-label="Grenade trajectory colors"><span><i style={{backgroundColor:kindColor.smoke}}/>Smoke</span><span><i style={{backgroundColor:kindColor.fire}}/>Fire</span><span><i style={{backgroundColor:kindColor.he}}/>HE</span><span><i style={{backgroundColor:kindColor.flash}}/>Flash</span><span><i style={{backgroundColor:kindColor.decoy}}/>Decoy</span></div>}
              {replaySummary&&<button type="button" className={`sound-toggle${audioEnabled?' active':''}`} aria-pressed={audioEnabled} title="Play recorded gunfire and grenade sounds in sync with the demo" onClick={()=>{const next=!audioEnabled;setAudioEnabled(next);if(next)void audioEngine.current?.resume().catch(error=>console.warn('[demo-audio] Could not start audio context',error))}}>{audioEnabled?'SOUND ON':'SOUND OFF'}</button>}
              {replaySummary&&<input type="range" className="master-volume" min={0} max={1} step={0.01} value={masterVolume} aria-label="Master volume" title={`Master volume: ${(masterVolume*100).toFixed(0)}%`} style={{accentColor:'#52ddbc',width:90}} onChange={event=>setMasterVolume(Number(event.target.value))} onDoubleClick={()=>setMasterVolume(1)} />}
              <div className="copy-actions toolbar-copy-actions"><button disabled={!copyPos} data-preview={setposCommand} title="Copies position and view-angle commands: setpos + setang" onClick={e=>copyPos&&void copy(setposCommand,e.currentTarget)}>COPY SETPOS</button>{(replaySummary||busy)&&<button type="button" className="stop-replay-btn" onClick={stopReplay}>{busy?'CANCEL LOAD':'STOP REPLAY'}</button>}</div>
            </div>
            
            <div className="viewer-frame" ref={frameRef}><div ref={canvasRef} className="scene-host"></div>
              {povFlashOpacity>0.005&&<div className="pov-flash-overlay" style={{opacity:povFlashOpacity}} aria-hidden="true"/>}
              {sniperScoped&&<div className="pov-scope-overlay" aria-hidden="true" style={scopeStyle}><div className="pov-scope-lines"><span className="scope-dot" style={{left:'calc(50% - 4cqh)',top:'50%'}}/><span className="scope-dot" style={{left:'calc(50% + 4cqh)',top:'50%'}}/><span className="scope-dot" style={{left:'50%',top:'calc(50% - 4cqh)'}}/><span className="scope-dot" style={{left:'50%',top:'calc(50% + 4cqh)'}}/></div></div>}
            <div className="hud-space">
              {replaySummary&&activeRadar&&<MiniRadar map={replaySummary.map} radar={activeRadar} hasLower={!!radarCal?.lower} showLower={radarLower} paths={activeRound?.grenadePaths??EMPTY_GRENADE_PATHS} round={activeRound??undefined} trailTime={activeTrailTime(activeRound??undefined,time)} players={radarPlayers} playerKey={radarPlayerKey} playerMeta={playerMeta} containerRef={radarMapRef}/>}
              {cameraMode==='pov'&&!sniperScoped&&<RecordedCrosshair code={crosshairCode}/>}
              {replaySummary&&<><div className="cs-hud">
                <div className="broadcast-team"><span className="team-name">{activeRound?.ctName||'CT'}</span><b>{displayScoreCt}</b></div>
                <div className="round-clock">
                  {clockPhase==='BOMB'&&<img className="clock-bomb-icon" src="/icons/cs2/planted_c4.svg" alt="Bomb planted"/>}
                  <strong className={clockPhase==='BOMB'?'bomb-timer':undefined}>{clockText}</strong>
                  {clockPhase!=='BOMB'&&<span className={`phase-tag ${clockPhase.toLowerCase().replace(' ','-')}`}>{clockPhase}</span>}
                  {clockPhase!=='BOMB'&&<small>ROUND {activeRound?.number??'--'}</small>}
                </div>
                <div className="broadcast-team right"><b>{displayScoreT}</b><span className="team-name">{activeRound?.tName||'T'}</span></div>
                {/* Planted C4 fuse bar: full-width strip attached under the scoreboard. */}
                {(bombActive||bombDefused)&&<div className={`bomb-status${bombDefused?' defused':''}`}><div className={`bomb-progress${bombDefused?' defused':''}`} aria-label={bombDefused?'Bomb defused':`Bomb time remaining ${formatClock(clockSeconds)}`}><i style={{width:`${bombProgress}%`}}/></div></div>}
                {/* CS2 defuse indicator: full scoreboard-width cyan bar beneath the fuse strip. */}
                {activeDefuse&&<div className="defuse-status" aria-label={activeDefuse.hasKit?'Defusing with a defuse kit':'Defusing without a defuse kit'}>
                  <div className="defuse-head">
                    {activeDefuse.hasKit&&<img src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}
                    <span className="defuse-name">{playerMeta(activeDefuse.steamId)}</span>
                    <span className="defuse-label">— DEFUSING</span>
                    <span className="defuse-time">{defuseTimeLeft.toFixed(1)}s</span>
                  </div>
                  <div className="defuse-progress"><i style={{width:`${defuseDone?100:defuseProgress}%`}}/></div>
                </div>}
                {/* Full-width broadcast WIN banner: one outcome at a time.
                    CT defusal keeps the defuser icon; T detonation carries the
                    planted-C4 icon in the same left slot; elimination/time
                    wins are centered with no icon. */}
                {bombDefused&&<div className="round-win-banner defused"><img src="/icons/cs2/defuser.svg" alt=""/><span>COUNTER-TERRORISTS WIN · BOMB DEFUSED</span></div>}
                {!bombDefused&&roundWinnerNow==='CT'&&<div className="round-win-banner ct-win"><span>COUNTER-TERRORISTS WIN</span></div>}
                {!bombDefused&&roundWinnerNow==='T'&&(tBombDetonated
                  ? <div className="round-win-banner t-win"><img src="/icons/cs2/planted_c4.svg" alt=""/><span>TERRORISTS WIN</span></div>
                  : <div className="round-win-banner t-win"><span>TERRORISTS WIN</span></div>)}
              </div>
              {/* CS2's classic center defuse bar: only when the POV follows the defusing player. */}
              {cameraMode==='pov'&&activeDefuse&&followId===activeDefuse.steamId&&<div className="pov-defuse-bar">
                <img src="/icons/cs2/defuser.svg" alt=""/>
                <span className="pov-defuse-label">{activeDefuse.hasKit?'Defusing with a Defuse Kit':'Defusing...'}</span>
                <span className="pov-defuse-time">{'0:'+String(Math.max(0,Math.ceil(defuseTimeLeft))).padStart(2,'0')}</span>
                <div className="pov-defuse-progress"><i style={{width:`${defuseDone?100:defuseProgress}%`}}/></div>
              </div>}
                <div className="broadcast-rosters"><div className="roster-side ct-roster"><div className="roster-title">{activeRound?.ctName||'CT'}</div>{ctRoster.map(p=>renderRosterPlayer(p,'left'))}</div><div className="roster-side t-roster"><div className="roster-title">{activeRound?.tName||'T'}</div>{tRoster.map(p=>renderRosterPlayer(p,'right'))}</div></div>
                <div className="killfeed">{recentFeed.map(item=>{
                  if(item.kind==='disconnect')return <div key={item.id} data-kill-id={item.id} style={{opacity:item.opacity}}><span style={{'--feed-team-color':sideAtTick(item.steamId,item.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(item.steamId)}</span><b className="killfeed-weapon"><img src="/icons/cs2/disconnect.svg" alt="Disconnected" title="Disconnected"/></b></div>
                  const event=item.event
                  const worldDeath=event.weapon.toLowerCase()==='world'||!event.attackerSteamId||event.attackerSteamId===event.victimSteamId
                  if(worldDeath)return <div key={item.id} data-kill-id={item.id} style={{opacity:item.opacity}}><span style={{'--feed-team-color':sideAtTick(event.victimSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.victimSteamId)}</span><KillfeedIcon file="icon_suicide" label="World death"/></div>
                  const weaponIcon=equipmentIcon(event.weapon)
                  return <div key={item.id} data-kill-id={item.id} style={{opacity:item.opacity}}>
                    {event.revenge&&<KillfeedIcon file="revenge" label="Revenge"/>}{event.dominated&&<KillfeedIcon file="domination" label="Domination"/>}{event.attackerBlind&&<KillfeedIcon file="blind_kill" label="Attacker blinded"/>}
                    <span style={{'--feed-team-color':sideAtTick(event.attackerSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.attackerSteamId)}</span>
                    {event.assisterSteamId&&event.assisterSteamId!==event.attackerSteamId&&<span className="killfeed-assist"><i>+</i>{event.assistedFlash&&<KillfeedIcon file="flashbang_assist" label="Flash assist"/>}<span style={{'--feed-team-color':sideAtTick(event.assisterSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.assisterSteamId)}</span></span>}
                    {weaponIcon&&<b className="killfeed-weapon"><img src={weaponIcon} alt={event.weapon} title={event.weapon}/></b>}
                    {event.noScope&&<KillfeedIcon file="noscope" label="No scope"/>}{event.thruSmoke&&<KillfeedIcon file="smoke_kill" label="Smoke kill"/>}{event.penetrated&&<KillfeedIcon file="penetrate" label="Wall penetration"/>}{event.headshot&&<KillfeedIcon file="icon_headshot" label="Headshot"/>}
                    <span style={{'--feed-team-color':sideAtTick(event.victimSteamId,event.tick)==='CT'?'#6f9ce6':'#eabe54'} as React.CSSProperties}>{playerMeta(event.victimSteamId)}</span>
                  </div>
                })}</div>
                {hudPlayer&&<div className={`spectator-player-card ${hudPlayer.side==='T'?'side-t':'side-ct'}`}><div className="focus-player"><small>Spectating:</small><strong>{playerMeta(hudPlayerId)}</strong><span className="spectator-weapon" title="Held weapon and carried equipment">{equipmentIcon(rosterWeapon(hudPlayer))&&<img className="spectator-active-weapon" src={equipmentIcon(rosterWeapon(hudPlayer))!} alt={rosterWeapon(hudPlayer)}/>}{hudPlayer.helmet&&<img className="spectator-item-icon" src="/icons/cs2/armor_helmet.svg" alt="Helmet" title="Helmet"/>}{hudPlayer.defuser&&<img className="spectator-item-icon" src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}{bombState?.state==='carried'&&bombState.carrierSteamId===hudPlayerId&&<img className="spectator-item-icon" src="/icons/cs2/c4.svg" alt="Bomb" title="Bomb"/>}</span></div><div><small>HEALTH</small><strong>{hudPlayer.health}</strong></div><div><small>AMMO</small><strong>{hudPlayer.ammo??'--'}/{hudPlayer.reserve??'--'}</strong></div></div>}
              </>}
            </div>
              {!replaySummary&&<div className="empty-state">{busy?<div className="parsing-state"><h2>Parsing demo</h2><div className={`parse-track${progressPercent?'':' indeterminate'}`}><div style={progressPercent?{width:`${progressPercent}%`}:undefined}/></div><p>{progress||'Reading demo file'}</p><span>{progressPercent?`${progressPercent}%`:'working…'}</span></div>:<button className="load-btn" onClick={()=>{if(nativeReady)void nativePick();else inputRef.current?.click()}}>Choose .dem file</button>}</div>}
            </div>
            <div className="transport">{replaySummary&&<button className="skip-freeze" disabled={time>=freezeDuration} title="Skip the remaining freezetime" onClick={()=>seekTo(freezeDuration)}>SKIP FREEZE</button>}<button title="Back five seconds" aria-label="Back five seconds" onClick={()=>seekTo(Math.max(0,timeRef.current-5))}>&#8592;</button><button className="play-control" aria-label={playing?'Pause':'Play'} onClick={togglePlayback}>{playing?<span aria-hidden="true">&#x23F8;</span>:<span aria-hidden="true">&#x25B6;</span>}</button><button title="Forward five seconds" aria-label="Forward five seconds" onClick={()=>seekTo(Math.min(roundEnd,timeRef.current+5))}>&#8594;</button><div className="seek"><input ref={seekSliderRef} type="range" min={activeRound?.frames[0]?.t??0} max={roundEnd} step=".01" value={Math.min(timeRef.current,roundEnd)} onChange={e=>seekTo(Number(e.target.value))}/></div><span ref={timecodeRef} className="timecode" title="Round clock. Timeline position is in seconds since freeze time started.">{formatClock(timeRef.current)} / {formatClock(roundEnd)}</span><select aria-label="Playback speed" value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[.25,.5,1,1.5,2,4,8].map(v=><option key={v} value={v}>{v}x</option>)}</select>{replaySummary&&<div className="round-transport-controls"><button title="Previous round" aria-label="Previous round" onClick={()=>changeRound(-1)}>◀</button><button className="round-picker-toggle" title="Pick a round" aria-expanded={roundPickerOpen} onClick={()=>setRoundPickerOpen(o=>!o)}>R{activeRound?.number??'--'} / {replaySummary.rounds.length}</button><button title="Next round" aria-label="Next round" onClick={()=>changeRound(1)}>▶</button>{roundPickerOpen&&<div className="round-picker" role="menu" aria-label="Select a round">{replaySummary.rounds.map((r,i)=>(<button key={r.number} role="menuitem" className={i===roundIndex?'active':''} title={`Round ${r.number}`} onClick={()=>{setRoundPickerOpen(false);gotoRound(i)}}>R{r.number}</button>))}</div>}</div>}<button className="fullscreen-btn" title="Fullscreen" aria-label="Fullscreen" onClick={()=>void toggleFullscreen()}>⛶</button></div>
          </div>
          <UtilityPanel visibleThrows={visibleThrows} selected={selected} onWatch={watch} playerMeta={playerMeta} filter={filter} setFilter={setFilter} roundFilter={roundFilter} setRoundFilter={setRoundFilter} replaySummary={replaySummary}/>
        </div>
      </section>
    </section>
  </main>
}

export default App
