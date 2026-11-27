import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { crosshairDrawing, decodeCrosshair, fitCrosshair } from '@setposgg/cs2-crosshair'
import { crosshairToCanvas } from '@setposgg/cs2-crosshair/renderers'
import type { Replay, Round, GrenadePath, PlayerState, PlayerConnectionEvent, KillEvent, MotionFrame, GameEvent } from './schema'
import { radarCalibration, radarPoint } from './mapCalibration'
import { decodeMsgpack, splitReplayBlob } from './msgpack'
import { ViewmodelManager, viewmodelRuntime, WEAPON_VIEWMODELS, VIEWMODEL_CAMERA_FOV } from './viewmodel'
import { initKTX2, makeGltfLoader } from './viewmodelArms'

// ---- parse cache (Tauri) ----------------------------------------------------
// The parsed replay (MessagePack) + voice blob live on disk keyed by the demo
// file's identity; re-opening the same demo skips parsing entirely. Bump
// SCHEMA_TAG whenever the Replay format changes so stale entries stop matching.
const SCHEMA_TAG='replay2-msgpack-4'
const cacheKeyFor=(name:string,size:number,modified:number)=>`${SCHEMA_TAG}|${name}|${size}|${modified}`
type TauriInvoke=(cmd:string,args?:unknown)=>Promise<unknown>
async function readCache(invoke:TauriInvoke,key:string):Promise<null|{replay:ArrayBuffer;voice:ArrayBuffer}>{
  try{
    const keyBytes=new TextEncoder().encode(key)
    const payload=new Uint8Array(4+keyBytes.length)
    new DataView(payload.buffer).setUint32(0,keyBytes.length,true)
    payload.set(keyBytes,4)
    const data=await invoke('cache_read', payload.buffer) as ArrayBuffer
    if(data&&data.byteLength>4){
      const dv=new DataView(data)
      const replayLen=dv.getUint32(0,true)
      if(replayLen>4&&replayLen<data.byteLength)return {replay:data.slice(4,4+replayLen),voice:data.slice(4+replayLen)}
    }
  }catch{}
  return null
}
async function storeCacheKey(invoke:TauriInvoke,key:string,replayBin:Uint8Array,voice:Uint8Array){
  // On-disk layout (after cache_write strips the key header):
  //   [u32 replayLen LE][replay MessagePack][voice]
  // The u32 replayLen field is REQUIRED — readCache uses it to split the
  // two blobs; without it the first MessagePack bytes read as a huge length
  // and every cache hit silently fell through to a fresh parse.
  try{
    const keyBytes=new TextEncoder().encode(key)
    const blob=new Uint8Array(4+keyBytes.length+4+replayBin.length+voice.length)
    const dv=new DataView(blob.buffer)
    dv.setUint32(0,keyBytes.length,true)
    blob.set(keyBytes,4)
    dv.setUint32(4+keyBytes.length,replayBin.length,true)
    blob.set(replayBin,8+keyBytes.length)
    blob.set(voice,8+keyBytes.length+replayBin.length)
    await invoke('cache_write',blob.buffer)
  }catch{}
}
import { DemoAudio, gunSoundCue, grenadeSoundCue, footstepCue, jumpCue, landCue, handlingCues, c4PlantCue, c4BeepSchedule, c4DefuseCue, c4ExplosionCue } from './demoAudio'

const KNIFE_ACTIVE = new Set(['Faca','Bayonet Knife','Bowie Knife','Butterfly Knife','Classic Knife','Falchion Knife','Flip Knife','Gut Knife','Huntsman Knife','Karambit','Kukri Knife','M9 Bayonet','Navaja Knife','Nomad Knife','Paracord Knife','Shadow Daggers','Skeleton Knife','Stiletto Knife','Survival Knife','Talon Knife','Ursus Knife'])
function rosterWeapon(player: PlayerState) { return KNIFE_ACTIVE.has(player.weapon)?'Knife':(player.weapon||player.primary||'--') }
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
    'widowmaker':'knife_skeleton',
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
const tagWorldPosition = new THREE.Vector3()
type ThrowRow = { round: Round; path: GrenadePath; index: number }
type HudPlayerState = PlayerState & { disconnected?: boolean }
type SmokeCloud = { mesh: THREE.Mesh; start: number; end: number }
type GrenadeImpact = Extract<Round['events'][number], { type: 'grenade' }>
type ErrorDiagnostic = { fileName:string; fileSize:number|null; fileLastModified:string; stage:string; progressPercent:number; errorName:string; errorStack:string; message:string; occurredAt:string }
type FpsStats = { enabled:boolean; startedAt:number; endedAt:number; sampleStart:number; sampleFrames:number; frames:number; current:number; average:number; min:number; max:number; playingFrames:number; playingMs:number; pausedFrames:number; pausedMs:number; motionTickTransitions:number; repeatedPoseFrames:number; skippedMotionTicks:number; followedTransformChanges:number; playbackClockAdvances:number; playbackClockSameRenders:number; playbackTimelineDelta:number; lastClockTime:number|null; lastMotionRound:number|null; lastMotionTick:number|null; lastFollowId:string; lastFollowTransform:string|null }
// Per-player viewmodel settings (steamId -> fov + offsets), refilled whenever
// a replay loads; the render loop applies the followed player's own framing.
const vmPlayerSettings = new Map<string, { fov: number; offset: [number, number, number] }>()

type SceneApi = { scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; controls: OrbitControls; mesh: THREE.Object3D | null; player: THREE.Mesh; playerGroup: THREE.Group; playerMeshes: Map<string, THREE.Mesh>; trajectories: THREE.Group; projectile: THREE.Mesh; projectileModels: Map<string, THREE.Mesh>; smokes: SmokeCloud[]; raf: number; lastFrameAt:number; lastMode:string; invalidate:()=>void; viewmodel: ViewmodelManager | null; vmCamera: THREE.PerspectiveCamera }
type SceneRuntime = { round?: Round; row?: ThrowRow; timeRef: React.MutableRefObject<number>; cameraMode: string; followId: string; playing: boolean; fpsEnabled:boolean; lookOffset:React.MutableRefObject<{yaw:number;pitch:number}>; movementKeys:React.MutableRefObject<Set<string>>; connectionHistory:Map<string,PlayerConnectionEvent[]>; demoTickRate:number }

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
const radarImpactCache = new WeakMap<Round, WeakMap<GrenadePath, GrenadeImpact | undefined>>()
function formatClock(seconds:number){const n=Math.max(0,Math.floor(seconds));return`${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`}
function roundGameClock(round:Round,t:number,replay:Replay|null){const rate=replay?.demoTickRate??64,freeze=Math.max(0,(round.startTick-round.freezeStartTick)/rate);return formatClock(t<freeze?freeze-t:115-(t-freeze))}

function makeNameTag(name: string, side: 'CT' | 'T') {
  const text = name || 'Player'
  const font = '700 62px Arial, sans-serif'
  const measureCanvas = document.createElement('canvas')
  const measureContext = measureCanvas.getContext('2d')!
  measureContext.font = font
  const width = Math.min(512, Math.max(112, Math.ceil(measureContext.measureText(text).width + 52)))
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = 112
  const ctx = canvas.getContext('2d')!
  const boxWidth = width - 12
  ctx.fillStyle = 'rgba(8, 13, 19, 0.88)'; ctx.beginPath(); ctx.roundRect(6, 13, boxWidth, 82, 16); ctx.fill()
  ctx.strokeStyle = side === 'CT' ? '#78b9ed' : '#f0ae69'; ctx.lineWidth = 5; ctx.beginPath(); ctx.roundRect(6, 13, boxWidth, 82, 16); ctx.stroke()
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = font; ctx.fillStyle = '#fff'; ctx.fillText(text, width / 2, 55, boxWidth - 36)
  const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false }))
  const baseWidth = .044 * width / canvas.height
  sprite.scale.set(baseWidth, .044, 1); sprite.position.set(0, 48, 0); sprite.renderOrder = 10
  sprite.userData.baseWidth = baseWidth
  return sprite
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
    impact = round.events.filter((event): event is GrenadeImpact => event.type === 'grenade' && event.kind === path.kind)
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
  return states.map(state=>{const pose=byId.get(state.steamId);return pose?{...state,x:pose.x,y:pose.y,z:pose.z,yaw:pose.yaw,pitch:pose.pitch,alive:pose.alive}:state})
}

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

function updateSceneFrame(api: SceneApi, runtime: SceneRuntime,dt:number) {
  const t=runtime.timeRef.current,players=samplePlayers(runtime.round,t)
  const demoTick=Math.floor((runtime.round?.freezeStartTick??0)+t*runtime.demoTickRate)
  for(const mesh of api.playerMeshes.values())mesh.visible=false
  for(const state of players){const mesh=api.playerMeshes.get(state.steamId);if(mesh){const connection=latestAtOrBefore(runtime.connectionHistory.get(state.steamId),demoTick);if(connection?.connected===false)continue;mesh.visible=state.alive;if(mesh.userData.side!==state.side){(mesh.material as THREE.MeshStandardMaterial).color.set(state.side==='CT'?'#75a9e7':'#e9a05e');mesh.userData.side=state.side}mesh.position.set(state.x,state.z+29,-state.y);mesh.rotation.y=THREE.MathUtils.degToRad(state.yaw)}}
  for(const object of api.trajectories.children){const line=object as THREE.Line;line.visible=t>=line.userData.startTime&&t<=line.userData.endTime+4}
  const row=runtime.row
  for(const smoke of api.smokes){const age=t-smoke.start,remaining=smoke.end-t;smoke.mesh.visible=age>=0&&remaining>0;if(smoke.mesh.visible)smoke.mesh.scale.setScalar(Math.min(1,Math.max(.01,age/1.1)))}
  let flight: { x:number;y:number;z:number } | null = null
  if(row&&row.path.points.length){const points=row.path.points,first=points[0],last=points[points.length-1];if(t>=first.t&&t<last.t){let next=firstPointAtOrAfter(points,t);if(next>=points.length)next=points.length-1;const a=points[Math.max(0,next-1)],b=points[next],f=THREE.MathUtils.clamp((t-a.t)/Math.max(.0001,b.t-a.t),0,1);flight={x:THREE.MathUtils.lerp(a.x,b.x,f),y:THREE.MathUtils.lerp(a.z,b.z,f),z:-THREE.MathUtils.lerp(a.y,b.y,f)}}}
  if(flight){
    // Prefer the real grenade model for this throw kind; the marker sphere
    // only shows while that model is still loading.
    ensureProjectileModel(api, row!.path.kind)
    const model = api.projectileModels.get(row!.path.kind)
    for (const [kind, mesh] of api.projectileModels) mesh.visible = kind === row!.path.kind
    if (model) {
      api.projectile.visible = false
      model.visible = true
      model.position.set(flight.x, flight.y, flight.z)
      model.rotation.set(t * 2.7, t * 1.9, t * 1.3)
    } else {
      api.projectile.visible = true
      api.projectile.position.set(flight.x, flight.y, flight.z)
    }
  } else {
    api.projectile.visible = false
    for (const mesh of api.projectileModels.values()) mesh.visible = false
  }
  const id=runtime.followId||row?.path.throwerSteamId||'',followed=players.find(p=>p.steamId===id),mode=runtime.cameraMode
  api.controls.enabled=mode==='free'
  if(mode==='pov'&&followed){const origin=new THREE.Vector3(followed.x,followed.z+64,-followed.y),exact=row?.path.throwerSteamId===id&&row.path.throw&&row.path.points[0]&&Math.abs(t-row.path.points[0].t)<.12?row.path.throw:undefined,pitch=THREE.MathUtils.clamp(THREE.MathUtils.degToRad(exact?.pitch??followed.pitch??0),-1.48,1.48),yaw=THREE.MathUtils.degToRad(exact?.yaw??followed.yaw),dir=new THREE.Vector3(Math.cos(pitch)*Math.cos(yaw),-Math.sin(pitch),-Math.cos(pitch)*Math.sin(yaw));api.camera.position.copy(origin);api.camera.lookAt(origin.clone().add(dir));api.controls.target.copy(origin.clone().add(dir.multiplyScalar(128)))}
  if(mode==='follow'&&followed){const yaw=THREE.MathUtils.degToRad(followed.yaw),target=new THREE.Vector3(followed.x,followed.z+34,-followed.y);api.camera.position.set(followed.x-Math.cos(yaw)*170,followed.z+125,-followed.y+Math.sin(yaw)*170);api.camera.lookAt(target);api.controls.target.copy(target)}
  if(mode==='tactical'){const target=followed?new THREE.Vector3(followed.x,0,-followed.y):new THREE.Vector3(0,0,0);api.camera.position.set(target.x+500,850,target.z+500);api.camera.lookAt(target);api.controls.target.copy(target)}
  if(mode==='free'&&api.lastMode!=='free'){api.camera.getWorldDirection(api.controls.target);api.controls.target.multiplyScalar(350).add(api.camera.position)}
  if(mode==='free'){const forward=api.camera.getWorldDirection(new THREE.Vector3()).normalize();const right=forward.clone().cross(new THREE.Vector3(0,1,0)).normalize(),move=new THREE.Vector3();const keys=runtime.movementKeys.current;if(keys.has('w'))move.add(forward);if(keys.has('s'))move.sub(forward);if(keys.has('d'))move.add(right);if(keys.has('a'))move.sub(right);if(move.lengthSq()){move.normalize().multiplyScalar((keys.has('shift')?900:360)*dt);api.camera.position.add(move);api.controls.target.add(move)}}
  // First-person weapon viewmodels. The manager decides which registered
  // weapon (if any) the followed player is holding and drives its clips.
  api.viewmodel?.update(t,dt,{mode,weapon:followed?.weapon,alive:!!followed?.alive,round:runtime.round,followId:runtime.followId||runtime.row?.path.throwerSteamId||'',side:followed?.side})
  // Render with the followed player's OWN viewmodel settings (the game
  // replicates viewmodel_fov + offsets on the pawn). Baseline = the Classic
  // preset (fov 68, offset 2.5/0/-1.5) which the rig's shipped transform is
  // calibrated to; other settings apply as deltas from it. FOV mapping: CS's
  // viewmodel_fov is horizontal at 4:3, three.js fov is vertical.
  const vmMeta = vmPlayerSettings.get(id)
  if (vmMeta && api.vmCamera.fov !== vmMeta.fov) {
    const csHalf = THREE.MathUtils.degToRad(vmMeta.fov) / 2
    const vfov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(csHalf) * 0.75))
    if (Math.abs(api.vmCamera.fov - vfov) > 0.05) { api.vmCamera.fov = vfov; api.vmCamera.updateProjectionMatrix() }
  }
  if (vmMeta?.offset) {
    const [vx, vy, vz] = vmMeta.offset
    const px = 2.0 + (vx - 2.5), py = -2.4 + (vz + 1.5), pz = -vy
    const rt = viewmodelRuntime
    if (Math.abs(rt.position.x - px) > 0.001 || Math.abs(rt.position.y - py) > 0.001 || Math.abs(rt.position.z - pz) > 0.001) {
      rt.position.set(px, py, pz)
    }
  }
  for(const mesh of api.playerMeshes.values()){if(!mesh.visible)continue;const tag=mesh.children.find(child=>child.userData.isNameTag) as THREE.Sprite|undefined;if(!tag)continue;mesh.getWorldPosition(tagWorldPosition);const distance=api.camera.position.distanceTo(tagWorldPosition),factor=THREE.MathUtils.clamp(.72+(distance-180)/1900*.55,.72,1.27);tag.scale.set((Number(tag.userData.baseWidth)||.2)*factor,.044*factor,1)}
  api.lastMode=mode
}

const UtilityPanel=memo(function UtilityPanel({visibleThrows,selected,onWatch,playerMeta,filter,setFilter,roundFilter,setRoundFilter,replay}: {visibleThrows:ThrowRow[];selected:ThrowRow|null;onWatch:(row:ThrowRow)=>void;playerMeta:(id:string|null)=>string;filter:string;setFilter:(value:string)=>void;roundFilter:string;setRoundFilter:(value:string)=>void;replay:Replay|null}) {
  return <aside className="utility-panel">
      <div className="panel-head"><h2>Utility throws</h2></div>
      <div className="filter-row"><select value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">All utility</option>{Object.keys(typeName).map(k=><option key={k} value={k}>{typeName[k]}</option>)}</select><select value={roundFilter} disabled={!replay} onChange={e=>setRoundFilter(e.target.value)}><option value="all">All rounds</option>{replay?.rounds.map(r=><option key={r.number} value={r.number}>Round {r.number}</option>)}</select></div><div className="throw-list">{visibleThrows.map((row,i)=><button key={`${row.round.number}-${row.index}-${i}`} className={`throw-card ${selected===row?'chosen':''}`} onClick={()=>onWatch(row)}><span className="throw-icon">*</span><span className="throw-main"><strong>{typeName[row.path.kind] ?? row.path.kind}</strong><small>{playerMeta(row.path.throwerSteamId)} · R{row.round.number}</small></span><span className="throw-time">{row.path.points[0]?roundGameClock(row.round,row.path.points[0].t,replay):'--:--'}</span></button>)}{!visibleThrows.length&&<div className="list-empty">{replay?'No throws for this filter.':'Load a demo to populate throws.'}</div>}</div><div className="selected-summary"><div className="eyebrow">SELECTED THROW</div>{selected?<><strong>{typeName[selected.path.kind]} · Round {selected.round.number}</strong><span>{playerMeta(selected.path.throwerSteamId)} · {selected.path.points.length} trajectory samples</span><button onClick={()=>onWatch(selected)}>WATCH THROW POV</button></>:<span>Choose a utility throw to inspect its recorded release view.</span>}</div>
  </aside>
})

function App() {
  const [replay, setReplay] = useState<Replay | null>(null)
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
    const onRejection=(event:PromiseRejectionEvent)=>{const err=event.reason instanceof Error?event.reason:new Error(String(event.reason));reportError(err.message||'Unhandled promise rejection',{stage:'Unhandled promise rejection',errorName:err.name,errorStack:err.stack??''})}
    window.addEventListener('error',onError)
    window.addEventListener('unhandledrejection',onRejection)
    return()=>{window.removeEventListener('error',onError);window.removeEventListener('unhandledrejection',onRejection)}
  },[reportError])
  const [selected, setSelected] = useState<ThrowRow | null>(null)
  const [playing, setPlaying] = useState(false)
  const [audioEnabled,setAudioEnabled]=useState(true)
  const [masterVolume,setMasterVolume]=useState(1)
  const audioEngine=useRef<DemoAudio|null>(null)
  if(!audioEngine.current){
    audioEngine.current=new DemoAudio()
    setMasterVolume(audioEngine.current.getMasterVolume())
  }
  const [time, setTime] = useState(0)
  const [filter, setFilter] = useState('all')
  const [roundFilter, setRoundFilter] = useState('all')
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
  // Weapon viewmodel tuning: sliders open from the WEAPON POV button; COPY
  // POV emits the exact VIEWMODEL_TRANSFORM snippet to paste into code.
  const [vmTune, setVmTune] = useState<{x:number;y:number;z:number;s:number;rx:number;ry:number;rz:number}|null>(null)
  const [fpsEnabled,setFpsEnabled]=useState(false)
  const [fpsDisplay,setFpsDisplay]=useState({current:0,average:0})
  const fpsStatsRef=useRef<FpsStats>({enabled:false,startedAt:0,endedAt:0,sampleStart:0,sampleFrames:0,frames:0,current:0,average:0,min:Infinity,max:0,playingFrames:0,playingMs:0,pausedFrames:0,pausedMs:0,motionTickTransitions:0,repeatedPoseFrames:0,skippedMotionTicks:0,followedTransformChanges:0,playbackClockAdvances:0,playbackClockSameRenders:0,playbackTimelineDelta:0,lastClockTime:null,lastMotionRound:null,lastMotionTick:null,lastFollowId:"",lastFollowTransform:null})
  const [cameraMode, setCameraMode] = useState<'pov'|'follow'|'tactical'|'free'>('pov')
  const [topChromeVisible,setTopChromeVisible]=useState(true)
  const [bottomChromeVisible,setBottomChromeVisible]=useState(true)
  const topChromeTimer=useRef<number|undefined>(undefined)
  const bottomChromeTimer=useRef<number|undefined>(undefined)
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
  const killfeedPositions = useRef(new Map<string, number>())
  const killfeedMounted = useRef(false)
  const killfeedContext = useRef<{ replay:Replay|null; round:Round|undefined }>({replay:null,round:undefined})
  const sceneApi = useRef<SceneApi | null>(null)
  const runtimeRef=useRef<SceneRuntime>({timeRef,cameraMode,followId,playing,fpsEnabled,lookOffset,movementKeys,connectionHistory:new Map(),demoTickRate:64})

  const clearTopChromeTimer=()=>{if(topChromeTimer.current!==undefined){window.clearTimeout(topChromeTimer.current);topChromeTimer.current=undefined}}
  const clearBottomChromeTimer=()=>{if(bottomChromeTimer.current!==undefined){window.clearTimeout(bottomChromeTimer.current);bottomChromeTimer.current=undefined}}
  const scheduleTopChromeHide=()=>{
    clearTopChromeTimer()
    topChromeTimer.current=window.setTimeout(()=>{
      topChromeTimer.current=undefined
      if(document.fullscreenElement!==viewerRef.current)return
      setTopChromeVisible(false)
    },500)
  }
  const scheduleBottomChromeHide=()=>{
    clearBottomChromeTimer()
    bottomChromeTimer.current=window.setTimeout(()=>{
      bottomChromeTimer.current=undefined
      if(document.fullscreenElement!==viewerRef.current)return
      setBottomChromeVisible(false)
    },500)
  }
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

  const throws = useMemo<ThrowRow[]>(() => replay?.rounds.flatMap(round => round.grenadePaths.map((path, index) => ({ round, path, index }))) ?? [], [replay])
  const visibleThrows = useMemo(()=>throws.filter(row => (filter === 'all' || row.path.kind === filter) && (roundFilter === 'all' || row.round.number === Number(roundFilter))).sort((a,b)=>a.round.number-b.round.number||(a.path.points[0]?.t??0)-(b.path.points[0]?.t??0)||a.index-b.index),[throws,filter,roundFilter])

  async function loadFile(file?: File) {
    if (!file) return
    if(!file.name.toLowerCase().endsWith('.dem')){reportError('Please choose a Counter-Strike 2 .dem file.',{fileName:file.name,fileSize:file.size,fileLastModified:file.lastModified?new Date(file.lastModified).toISOString():'(not available)',stage:'File validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''});return}
    const generation=++loadGeneration.current
    cancelPendingLoad.current?.()
    cancelPendingLoad.current=null
    errorDiagnostic.current={fileName:file.name,fileSize:file.size,fileLastModified:file.lastModified?new Date(file.lastModified).toISOString():'(not available)',stage:'Reading demo file',progressPercent:0,errorName:'',errorStack:'',message:'',occurredAt:''}
    setBusy(true); setError(''); setReplay(null); setSelected(null); setRoundIndex(0); setFollowId(''); setCameraMode('pov'); setPlaying(false); lookOffset.current={yaw:0,pitch:0}; timeRef.current=0; setTime(0); setProgressPercent(0); setProgress('Reading demo file')
    try {
      const buffer = await file.arrayBuffer()
      if(generation!==loadGeneration.current)return
      // Full-native parsing: the demo parser lives in the desktop app's Rust
      // backend (src-tauri parse_demo_path). A plain browser cannot parse
      // .dem files anymore — the WebAssembly fallback was removed.
      throw new Error('Demo parsing runs in the desktop app. Open this demo in the CS2 Demo Viewer desktop app (AppImage).')
    } catch (e) { if(generation===loadGeneration.current){const err=e instanceof Error?e:new Error(String(e));reportError(err.message,{stage:errorDiagnostic.current.stage||'Demo parsing',progressPercent:errorDiagnostic.current.progressPercent,errorName:err.name,errorStack:err.stack??''});setProgress('');setProgressPercent(0)} }
    finally { if(generation===loadGeneration.current){setBusy(false);cancelPendingLoad.current=null} }
  }

  function applyParsed(parsed:Replay,generation:number){
    if(generation!==loadGeneration.current)return
    const firstAlive = parsed.rounds.flatMap(round => round.frames).flatMap(frame => frame.players).find(player => player.alive)
    setFollowId(firstAlive?.steamId ?? parsed.players[0]?.steamId ?? '')
    setCameraMode('pov')
    setReplay(parsed)
    setProgress('');setProgressPercent(100)
  }

  async function loadNative(info:{path:string;name:string;size:number;modifiedMs:number}) {
    const generation=++loadGeneration.current
    cancelPendingLoad.current?.()
    cancelPendingLoad.current=null
    errorDiagnostic.current={fileName:info.name,fileSize:info.size,fileLastModified:info.modifiedMs?new Date(info.modifiedMs).toISOString():'(not available)',stage:'Reading demo file',progressPercent:0,errorName:'',errorStack:'',message:'',occurredAt:''}
    setBusy(true); setError(''); setReplay(null); setSelected(null); setRoundIndex(0); setFollowId(''); setCameraMode('pov'); setPlaying(false); lookOffset.current={yaw:0,pitch:0}; timeRef.current=0; setTime(0); setProgressPercent(0); setProgress('Reading demo file')
    const invoke=nativeApi.current
    if(!invoke){setBusy(false);return}
    try {
      // Content-addressed key when available: same demo bytes hit the same
      // cache entry even after the file was copied/moved/re-downloaded
      // (the old name|size|mtime key missed on any timestamp change).
      let cacheKey=cacheKeyFor(info.name,info.size,info.modifiedMs)
      try{const contentKey=await invoke('demo_cache_key',{path:info.path});if(typeof contentKey==='string'&&contentKey)cacheKey=contentKey}catch{/* fall back to the stat key */}
      // Give React a beat to unmount the previous replay (dispose the 3D scene
      // and drop the old replay graph) before the big allocations below.
      await new Promise(r=>setTimeout(r,30))
      // Cache loads have no parse progress to poll — say what's happening
      // instead of a dead 0% bar. (readCache transfers ~281 MB, then the
      // MessagePack decode builds the graph — both take ~10-20 s together.)
      // Register a cancel hook BEFORE the fetch so CANCEL LOAD works on the
      // cache path too; the parse branch below replaces it with its own.
      let cacheCancelled=false
      cancelPendingLoad.current=()=>{cacheCancelled=true}
      setProgress('Loading cached replay…')
      const cached=await readCache(invoke,cacheKey)
      if(cacheCancelled)throw new Error('Demo loading cancelled')
      let parsed:Replay
      if(cached){
        errorDiagnostic.current.stage='Decoding replay'
        setProgress('Decoding replay…')
        parsed=decodeMsgpack(new Uint8Array(cached.replay)) as unknown as Replay
      }else{
        parsed=await new Promise<Replay>((resolve,reject)=>{
          const jobIdPromise=invoke('parse_demo_path',{path:info.path}) as Promise<number>
          let pollTimer=0
          let settled=false
          const finish=(cb:()=>void)=>{ if(settled)return; settled=true; if(cancelPendingLoad.current===cancel)cancelPendingLoad.current=null; window.clearInterval(pollTimer); cb() }
          const cancel=()=>{ void invoke('parse_cancel',{job:jobIdRef.current}).catch(()=>{}); finish(()=>reject(new Error('Demo loading cancelled'))) }
          const jobIdRef={current:0}
          cancelPendingLoad.current=cancel
          void (async()=>{
            try{
              const jobId=await jobIdPromise
              jobIdRef.current=jobId
              pollTimer=window.setInterval(()=>{ void (async()=>{ try{ const p=await invoke('parse_progress',{job:jobId}) as [number,number,number,boolean]; const [stage,tick,total]=p; if(total){const pct=Math.round(tick/total*100);errorDiagnostic.current.stage='Parsing demo';errorDiagnostic.current.progressPercent=pct;setProgressPercent(pct);setProgress(`Parsing demo: ${pct}%`)} else if(stage>=1&&stage<3){errorDiagnostic.current.stage=stage>=2?'Serializing replay':'Building replay';errorDiagnostic.current.progressPercent=99;setProgressPercent(99);setProgress('Finishing demo...')} }catch{} })() },250)
              const blob=await invoke('parse_wait',{job:jobId}) as ArrayBuffer
              const {replayBin,voice}=splitReplayBlob(blob)
              // Decode FIRST — the cache write would otherwise hold replayBin,
              // voice AND a merged ~281 MB copy in memory during the decode,
              // which is exactly when RAM is tightest.
              resolve(decodeMsgpack(replayBin) as unknown as Replay)
              void storeCacheKey(invoke,cacheKey,replayBin,voice)
            }catch(err){ finish(()=>reject(err instanceof Error?err:new Error(String(err)))) }
          })()
        })
      }
      applyParsed(parsed,generation)
    } catch (e) { if(generation===loadGeneration.current){const err=e instanceof Error?e:new Error(String(e));reportError(err.message,{stage:errorDiagnostic.current.stage||'Demo parsing',progressPercent:errorDiagnostic.current.progressPercent,errorName:err.name,errorStack:err.stack??''});setProgress('');setProgressPercent(0)} }
    finally { if(generation===loadGeneration.current){setBusy(false);cancelPendingLoad.current=null} }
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

  const watch=useCallback((row: ThrowRow)=>{
    const releaseTime=row.path.points[0]?.t??0
    const roundStart=row.round.frames[0]?.t??0
    setSelected(row); setRoundIndex(Math.max(0,replay?.rounds.findIndex(r=>r.number===row.round.number) ?? 0)); setFollowId(row.path.throwerSteamId ??''); setCameraMode('pov');lookOffset.current={yaw:0,pitch:0}; seekTo(Math.max(roundStart,releaseTime-2)); setPlaying(false)
  },[replay])

  function stopReplay(){
    loadGeneration.current++
    cancelPendingLoad.current?.()
    cancelPendingLoad.current=null
    setBusy(false)
    setPlaying(false)
    audioEngine.current?.stopAll()
    setReplay(null)
    setSelected(null)
    setRoundIndex(0)
    setFollowId('')
    setCameraMode('pov')
    setFilter('all')
    setRoundFilter('all')
    setVmTune(null)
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

  function seekTo(value:number){timeRef.current=value;setTime(value)}

  const activeRound=selected?.round ?? replay?.rounds[roundIndex]
  const soundCues=useMemo(()=>{
    if(!activeRound)return []
    const cues=activeRound.events.flatMap(event=>{
      if(event.type==='shot'){
        const cue=gunSoundCue(event.t,event.weapon,{x:event.x,y:event.y,z:event.z},event.steamId,event.item)
        return cue?[cue]:[]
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
        if(event.steamId&&event.steamId===followId){
          // In the game you hear your own footsteps, just quieter than other
          // players' — play the followed player's steps as a quieter self sound.
          return [footstepCue(event.t,position,event.steamId,1.8)]
        }
        return [footstepCue(event.t,position,event.steamId)]
      }
      if(event.type==='equip'){
        const local=!!event.steamId&&event.steamId===followId
        const position={x:event.x,y:event.y,z:event.z}
        // Remote draws without a usable position cannot be placed in the world.
        if(!local&&(position.x===0&&position.y===0&&position.z===0))return []
        // Sequence-capable: USP-S plays the real slide rack, AK-47 foley +
        // charging handle; everything else falls back to the single clip.
        return handlingCues(event.t,'equip',event.weapon,event.steamId,local?undefined:position,local)
      }
      if(event.type==='reload'){
        const local=!!event.steamId&&event.steamId===followId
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
    const plantedKey=plantedEvent?activeRound.bomb.find(k=>k.state==='planted'&&k.x!=null):undefined
    if(plantedEvent&&plantedKey&&plantedKey.x!=null&&plantedKey.y!=null){
      const bombPos={x:plantedKey.x,y:plantedKey.y,z:plantedKey.z??0}
      // The 2026 demos (mir.dem) never emit bomb_exploded; the bomb keyframe
      // switching to 'gone' at detonation is the fallback timestamp.
      const goneT=activeRound.bomb.find(k=>k.state==='gone'&&k.t>plantedEvent.t)?.t
      const endT=explodedEvent?explodedEvent.t:(defusedEvent?defusedEvent.t:(goneT??plantedEvent.t+40))
      cues.push(...c4PlantCue(plantedEvent.t,bombPos))
      cues.push(...c4BeepSchedule(plantedEvent.t,endT,bombPos))
      if(explodedEvent)cues.push(...c4ExplosionCue(explodedEvent.t,bombPos))
      for(const defuse of activeRound.defuses){
        if(defuse.startT>endT)continue
        cues.push(c4DefuseCue(defuse.startT,bombPos,false))
        if(defuse.defused)cues.push(c4DefuseCue(defuse.endT,bombPos,true))
      }
    }
    return cues.sort((a,b)=>a.t-b.t)
  },[activeRound,followId])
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
  useEffect(()=>{sceneApi.current?.invalidate()},[replay,activeRound,selected,time,cameraMode,followId,playing,fpsEnabled])
  const roundEnd=activeRound?.frames.at(-1)?.t ?? activeRound?.postEndTick ?? 1
  const freezeDuration=activeRound&&replay?Math.max(0,(activeRound.startTick-activeRound.freezeStartTick)/replay.demoTickRate):15
  const liveElapsed=Math.max(0,time-freezeDuration)
  const decisionTime=activeRound&&replay?(activeRound.decidedTick-activeRound.freezeStartTick)/replay.demoTickRate:Infinity
  const plantedAt=activeRound?.events.filter(e=>e.type==='bomb_planted'&&e.t<=time).at(-1)?.t
  const defusedAt=plantedAt===undefined?undefined:activeRound?.events.find(e=>e.type==='bomb_defused'&&e.t>=plantedAt&&e.t<=time)?.t
  const bombDefused=defusedAt!==undefined
  const bombEnded=plantedAt!==undefined&&activeRound?.events.some(e=>(e.type==='bomb_defused'||e.type==='bomb_exploded')&&e.t>=plantedAt&&e.t<=time)
  const bombRemaining=plantedAt===undefined?0:Math.max(0,40-(time-plantedAt))
  const bombActive=plantedAt!==undefined&&!bombEnded&&bombRemaining>0
  const clockPhase=time<freezeDuration?'FREEZETIME':time>=decisionTime?'ROUND END':bombActive?'BOMB':'LIVE'
  const clockSeconds=clockPhase==='FREEZETIME'?Math.max(0,Math.ceil(freezeDuration-time)):clockPhase==='BOMB'?bombRemaining:clockPhase==='LIVE'?Math.max(0,115-liveElapsed):0
  const bombProgress=bombActive?Math.max(0,Math.min(100,bombRemaining/40*100)):bombDefused&&plantedAt!==undefined?Math.max(0,Math.min(100,(40-(defusedAt!-plantedAt))/40*100)):0
  const clockText=formatClock(clockSeconds)
  const bombState=activeRound?.bomb.filter(frame=>frame.t<=time).at(-1)
  const hudPlayerId=followId||selected?.path.throwerSteamId||''
  const crosshairCode=replay?.players.find(player=>player.steamId===hudPlayerId)?.crosshairCode
  const livePlayers=samplePlayers(activeRound,time)
  const hudPlayer=livePlayers.find(p=>p.steamId===hudPlayerId)
  const radarCal=replay?radarCalibration[replay.map]:undefined
  const radarFocus=livePlayers.find(p=>p.steamId===hudPlayerId&&p.alive)??livePlayers.find(p=>p.alive)
  const radarLower=!!(radarCal?.lower&&radarFocus&&radarFocus.z<radarCal.lower.maxZ)
  const activeRadar=radarCal?(radarLower?radarCal.lower!.radar:radarCal.radar):undefined
  const orderForBroadcast=(team:PlayerState[])=>[...team].sort((a,b)=>{const ca=replay?.players.find(x=>x.steamId===a.steamId)?.compColor,cb=replay?.players.find(x=>x.steamId===b.steamId)?.compColor;return (ca==null||ca<0?99:ca)-(cb==null||cb<0?99:cb)})
  const currentDemoTick=Math.floor((activeRound?.freezeStartTick??0)+time*(replay?.demoTickRate??64))
  const playerHistory=useMemo(()=>{const history=new Map<string,{tick:number;state:PlayerState}[]>();for(const round of replay?.rounds??[])for(const frame of round.frames)for(const state of frame.players){const samples=history.get(state.steamId)??[];samples.push({tick:frame.tick,state});history.set(state.steamId,samples)}return history},[replay])
  const connectionHistory=useMemo(()=>{const history=new Map<string,PlayerConnectionEvent[]>();for(const event of replay?.connections??[]){const events=history.get(event.steamId)??[];events.push(event);history.set(event.steamId,events)}for(const events of history.values())events.sort((a,b)=>a.tick-b.tick);return history},[replay])
  runtimeRef.current={round:activeRound,row:selected??undefined,timeRef,cameraMode,followId,playing,fpsEnabled,lookOffset,movementKeys,connectionHistory,demoTickRate:replay?.demoTickRate??64}
  const currentSideByTeamStart=useMemo(()=>{
    const counts:Record<'CT'|'T',{CT:number;T:number}>={CT:{CT:0,T:0},T:{CT:0,T:0}}
    for(const state of livePlayers){
      const connection=latestAtOrBefore(connectionHistory.get(state.steamId),currentDemoTick)
      if(connection?.connected===false)continue
      const initialSide=replay?.players.find(player=>player.steamId===state.steamId)?.startSide
      if(initialSide)counts[initialSide][state.side]++
    }
    const mapping=new Map<'CT'|'T','CT'|'T'>()
    for(const initialSide of ['CT','T'] as const){
      const sideCounts=counts[initialSide]
      if(sideCounts.CT!==sideCounts.T)mapping.set(initialSide,sideCounts.CT>sideCounts.T?'CT':'T')
    }
    return mapping
  },[livePlayers,replay,connectionHistory,currentDemoTick])
  const rosterPlayers=useMemo<HudPlayerState[]>(()=>{
    if(!replay)return livePlayers
    const roster:HudPlayerState[]=[]
    const shown=new Set<string>()
    for(const state of livePlayers){
      const connection=latestAtOrBefore(connectionHistory.get(state.steamId),currentDemoTick)
      if(connection?.connected===false)continue
      roster.push(state);shown.add(state.steamId)
    }
    for(const player of replay.players){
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
  },[livePlayers,replay,playerHistory,connectionHistory,currentDemoTick,currentSideByTeamStart])
  const ctRoster=orderForBroadcast(rosterPlayers.filter(p=>p.side==='CT'))
  const tRoster=orderForBroadcast(rosterPlayers.filter(p=>p.side==='T'))
  const roundKdaBefore=useMemo(()=>{const result=new Map<string,{kills:number;deaths:number}>();if(!replay||!activeRound)return result;const currentIndex=replay.rounds.indexOf(activeRound);for(let ri=0;ri<currentIndex;ri++)for(const e of replay.rounds[ri].events){if(e.type!=='kill')continue;if(e.attackerSteamId){const s=result.get(e.attackerSteamId)??{kills:0,deaths:0};s.kills++;result.set(e.attackerSteamId,s)}const d=result.get(e.victimSteamId)??{kills:0,deaths:0};d.deaths++;result.set(e.victimSteamId,d)}return result},[replay,activeRound])
  const roundKda=useMemo(()=>{const result=new Map([...roundKdaBefore].map(([id,kd])=>[id,{...kd}]));if(!activeRound)return result;for(const e of activeRound.events){if(e.type!=='kill'||e.t>time)continue;if(e.attackerSteamId){const s=result.get(e.attackerSteamId)??{kills:0,deaths:0};s.kills++;result.set(e.attackerSteamId,s)}const d=result.get(e.victimSteamId)??{kills:0,deaths:0};d.deaths++;result.set(e.victimSteamId,d)}return result},[roundKdaBefore,activeRound,time])
  useEffect(()=>{
    if(!playing||!activeRound||!replay)return
    const updateMarkers=()=>{
      const players=samplePlayers(activeRound,timeRef.current)
      const byId=new Map(players.map(player=>[player.steamId,player]))
      const focus=players.find(player=>player.steamId===hudPlayerId&&player.alive)??players.find(player=>player.alive)
      const lower=!!(radarCalibration[replay.map]?.lower&&focus&&focus.z<radarCalibration[replay.map]!.lower!.maxZ)
      radarMapRef.current?.querySelectorAll<HTMLElement>('.radar-player[data-player-id]').forEach(icon=>{
        const player=byId.get(icon.dataset.playerId??'')
        const point=player?radarPoint(replay.map,player.x,player.y):null
        const otherFloor=!!(radarCalibration[replay.map]?.lower&&player&&(player.z<radarCalibration[replay.map]!.lower!.maxZ)!==lower)
        if(!player?.alive||!point||point.x<0||point.x>1||point.y<0||point.y>1||otherFloor){icon.style.display='none';return}
        icon.style.display='grid';icon.style.left=`${point.x*100}%`;icon.style.top=`${point.y*100}%`;icon.style.transform=`translate(-50%,-50%) rotate(${90-player.yaw}deg)`
      })
    }
    updateMarkers()
    const timer=window.setInterval(updateMarkers,1000/30)
    return()=>window.clearInterval(timer)
  },[playing,activeRound,replay,hudPlayerId])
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
      <span className="roster-armor-icon-slot">{side==='left'&&<span className="roster-gear-slot kit">{p.alive&&p.defuser&&<img src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}</span>}{p.alive&&p.armor>0&&<img className="roster-armor-icon" src={p.helmet?'/icons/cs2/armor_helmet.svg':'/icons/cs2/armor.svg'} alt={p.helmet?'Kevlar and helmet':'Kevlar'} title={p.helmet?'Kevlar and helmet':'Kevlar'}/>}{side==='right'&&<span className="roster-gear-slot bomb">{p.alive&&hasBomb&&<img src="/icons/cs2/c4.svg" alt="Bomb" title="Bomb"/>}</span>}</span>
      <span className="roster-kit-slot"/>
      <span className="roster-bomb-slot"/>
    </button>
  }
  const sideAtTick=(steamId:string|null|undefined,tick:number):'CT'|'T'|undefined=>{
    if(!steamId)return undefined
    return latestAtOrBefore(playerHistory.get(steamId),tick)?.state.side??replay?.players.find(player=>player.steamId===steamId)?.startSide
  }
  const recentKills=(activeRound?.events.filter((e):e is KillEvent=>e.type==='kill'&&e.t<=time&&e.t>=time-7)??[]).map(event=>({kind:'kill' as const,id:`kill:${event.tick}:${event.attackerSteamId??''}:${event.victimSteamId}`,t:event.t,event}))
  const recentDisconnects=(replay?.connections??[]).filter(event=>!event.connected&&activeRound&&event.tick>=activeRound.freezeStartTick&&event.tick<=currentDemoTick&&event.tick>=currentDemoTick-(replay?.demoTickRate??64)*7).map(event=>({kind:'disconnect' as const,id:`disconnect:${event.tick}:${event.steamId}`,t:(event.tick-(activeRound?.freezeStartTick??0))/(replay?.demoTickRate??64),steamId:event.steamId,tick:event.tick}))
  const recentFeed=[...recentKills,...recentDisconnects].filter(item=>item.t<=time&&item.t>=time-7).sort((a,b)=>b.t-a.t).slice(0,4).map(item=>({...item,opacity:Math.max(0,Math.min(1,(7-(time-item.t))/1.35))}))
  const killfeedSignature=recentFeed.map(item=>item.id).join('|')
  useLayoutEffect(()=>{
    const feed=frameRef.current?.querySelector<HTMLElement>('.killfeed')
    if(!feed)return
    if(killfeedContext.current.replay!==replay||killfeedContext.current.round!==activeRound){
      killfeedPositions.current.clear()
      killfeedMounted.current=false
      killfeedContext.current={replay,round:activeRound}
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
  },[killfeedSignature,replay,activeRound])
  function stepFrame(direction:number) { const frames=activeRound?.frames ?? [];const t=timeRef.current;const ix=frames.findIndex(f=>f.t>t+.001);const index=direction>0?(ix<0?frames.length-1:ix):frames.filter(f=>f.t<t-.001).length-1;if(frames[index])seekTo(frames[index].t) }
  function gotoRound(next:number) { if(!replay)return; next=Math.min(replay.rounds.length-1,Math.max(0,next)); setRoundIndex(next);const r=replay.rounds[next];const row=throws.find(x=>x.round.number===r.number);setSelected(row??null);seekTo(r.frames[0]?.t??0);setPlaying(false);if(row){setFollowId(row.path.throwerSteamId??'');setCameraMode('pov')}else{const firstAlive=r.frames.flatMap(frame=>frame.players).find(player=>player.alive);setFollowId(firstAlive?.steamId??replay.players[0]?.steamId??'');setCameraMode('pov')} }
  function changeRound(direction:number) { gotoRound(roundIndex+direction) }
  async function toggleFullscreen(){const target=viewerRef.current;if(!target)return;if(document.fullscreenElement)await document.exitFullscreen();else await target.requestFullscreen()}

  useEffect(()=>{const handler=(event:KeyboardEvent)=>{const target=event.target as HTMLElement|null;const tag=target?.tagName;const isTextEntry=tag==='INPUT'||tag==='TEXTAREA'||target?.isContentEditable;if(isTextEntry)return;const key=event.key.toLowerCase();if(event.code==='Space'||key===' '){event.preventDefault();if(!event.repeat)togglePlayback();return}if(key==='f'){event.preventDefault();if(!event.repeat)void toggleFullscreen();return}if(cameraMode==='free'&&['w','a','s','d','shift'].includes(key)){movementKeys.current.add(key);event.preventDefault();return}if(key==='arrowup'||key==='arrowdown'){event.preventDefault();const rt=runtimeRef.current;const list=(replay?.players??[]).filter(p=>samplePlayers(rt.round,rt.timeRef.current).find(s=>s.steamId===p.steamId)?.alive);if(list.length){const cur=list.findIndex(p=>p.steamId===followId);const next=cur<0?0:(cur+(key==='arrowup'?1:-1)+list.length)%list.length;setFollowId(list[next].steamId);if(cameraMode!=='pov')setCameraMode('pov')}}else if(key==='arrowleft'||key==='arrowright'){event.preventDefault();if(event.shiftKey)changeRound(key==='arrowleft'?-1:1);else seekTo(Math.max(0,Math.min(roundEnd,timeRef.current+(key==='arrowleft'?-5:5))))}else if(key===',')stepFrame(-1);else if(key==='.')stepFrame(1);else if(key==='-'||key==='_')setSpeed(value=>Math.max(.25,value/2));else if(key==='='||key==='+')setSpeed(value=>Math.min(8,value*2));else if(key==='v')setCameraMode('pov');else if(key==='c')setCameraMode('free');else if(key>='1'&&key<='9'){const player=replay?.players[Number(key)-1];if(player){setFollowId(player.steamId);setCameraMode('pov')}}};const release=()=>movementKeys.current.clear();const up=(event:KeyboardEvent)=>movementKeys.current.delete(event.key.toLowerCase());window.addEventListener('keydown',handler,true);window.addEventListener('keyup',up);window.addEventListener('blur',release);return()=>{window.removeEventListener('keydown',handler,true);window.removeEventListener('keyup',up);window.removeEventListener('blur',release)}},[replay,roundEnd,cameraMode,togglePlayback,followId])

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
    scene.add(vmCamera)
    const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', alpha: false })
    renderer.autoClear = false
    const controls=new OrbitControls(camera,renderer.domElement);controls.enabled=false;controls.enableDamping=true;controls.dampingFactor=.08
    renderer.setPixelRatio(1); renderer.outputColorSpace = THREE.SRGBColorSpace
    host.appendChild(renderer.domElement)
    const hemi = new THREE.HemisphereLight(0xcce4ff, 0x35302a, 2.1)
    scene.add(hemi)
    const sun = new THREE.DirectionalLight(0xffe5c4, 2.3); sun.position.set(-700, 1500, 800); scene.add(sun)
    // Lights illuminate both passes (world layer 0 + viewmodel layer 1).
    hemi.layers.enable(1); sun.layers.enable(1)
    const player = new THREE.Mesh(new THREE.CapsuleGeometry(12, 48, 4, 8), new THREE.MeshStandardMaterial({ color: '#4de1c1', roughness: .55 }))
    scene.add(player)
    const playerGroup=new THREE.Group();scene.add(playerGroup)
    const playerMeshes=new Map<string,THREE.Mesh>()
    const projectile = new THREE.Mesh(new THREE.SphereGeometry(7,12,8),new THREE.MeshStandardMaterial({color:'#f0c56e',roughness:.55,emissive:'#5c3512'})); projectile.visible=false; scene.add(projectile)
    const projectileModels=new Map<string,THREE.Mesh>()
    function resize() { const w = host.clientWidth, h = host.clientHeight; if (!w || !h) return; renderer.setSize(w,h,false); camera.aspect = w/h; camera.updateProjectionMatrix(); vmCamera.aspect = w/h; vmCamera.updateProjectionMatrix(); sceneApi.current?.invalidate() }
    const observer = new ResizeObserver(resize); observer.observe(host); resize()
    const trajectories=new THREE.Group();scene.add(trajectories)
    const api:SceneApi = { scene, camera, renderer, controls, mesh: null, player, playerGroup, playerMeshes, trajectories, projectile, projectileModels, smokes:[], raf: 0,lastFrameAt:performance.now(),lastMode:'',invalidate:()=>{}, viewmodel:null, vmCamera }
    sceneApi.current = api
    // Weapon viewmodels: the manager attaches loaded models to the camera
    // itself (camera must be in the scene graph for children to render).
    const viewmodels = new ViewmodelManager()
    // KTX2 decode support must be probed before any viewmodel loads.
    initKTX2(renderer)
    api.viewmodel = viewmodels
    scene.add(camera)
    viewmodels.attach(camera)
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
    // 8 GB machines cannot hold every built viewmodel + a loaded demo:
    // warm only the priority set there, everything on fast machines.
    const lowRam=((navigator as Navigator&{deviceMemory?:number}).deviceMemory??8)<=8
    const loadTotal=Object.keys(WEAPON_VIEWMODELS).length
    const warmTotal=lowRam?5:loadTotal
    const grandTotal=loadTotal+warmTotal
    emitEvent('vm-preload-progress',{done:0,total:grandTotal,phase:'load'})
    void viewmodels.preloadAll((d) => {
      setVmPreload({ done: d, total: grandTotal })
      emitEvent('vm-preload-progress',{done:d,total:grandTotal,phase:'load'})
    }).then(() => {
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
    const render = () => {
      api.raf=0
      const now=performance.now(),dt=Math.min(.05,(now-api.lastFrameAt)/1000),runtime=runtimeRef.current
      const frameMs=Math.max(0,now-api.lastFrameAt)
      api.lastFrameAt=now;updateSceneFrame(api,runtime,dt);if(controls.enabled)controls.update()
      // Dual pass: world, then depth-cleared viewmodel pass. The viewmodel
      // camera rides the world camera's pose (the rig is parented to it);
      // the viewmodel meshes mark themselves onto layer 1 at load time.
      vmCamera.position.copy(camera.position); vmCamera.quaternion.copy(camera.quaternion)
      renderer.clear()
      renderer.render(scene,camera)
      // The scene background would be repainted by the second render call
      // and wipe the world pass — suppress it for the viewmodel pass.
      const sceneBackground = scene.background
      scene.background = null
      renderer.clearDepth()
      renderer.render(scene,vmCamera)
      scene.background = sceneBackground
      const stats=fpsStatsRef.current
      if(runtime.fpsEnabled&&stats.enabled){stats.frames++;stats.sampleFrames++;if(runtime.playing){stats.playingFrames++;stats.playingMs+=frameMs;const clockTime=runtime.timeRef.current;if(stats.lastClockTime===null)stats.lastClockTime=clockTime;else if(clockTime>stats.lastClockTime){stats.playbackClockAdvances++;stats.playbackTimelineDelta+=clockTime-stats.lastClockTime;stats.lastClockTime=clockTime}else if(clockTime===stats.lastClockTime)stats.playbackClockSameRenders++}else{stats.pausedFrames++;stats.pausedMs+=frameMs;stats.lastClockTime=null}const sampleMs=now-stats.sampleStart;if(sampleMs>=500){stats.current=stats.sampleFrames*1000/sampleMs;stats.average=stats.frames*1000/Math.max(1,now-stats.startedAt);stats.min=Math.min(stats.min,stats.current);stats.max=Math.max(stats.max,stats.current);stats.sampleFrames=0;stats.sampleStart=now;setFpsDisplay({current:stats.current,average:stats.average})}}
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
      // Keep rendering while a demo is loaded even when PAUSED: the render
      // loop drives api.viewmodel.update, and pausing used to freeze the
      // viewmodel on whatever was last active (the "ghost AK-47" screenshots:
      // HUD moved to round 1/miracle/USP while the 3D view still showed the
      // round-2 AK frame). With dt=0 while paused this costs little.
      if(runtime.playing||runtime.round||runtime.cameraMode==='free'||runtime.fpsEnabled)api.raf=requestAnimationFrame(render)
    }
    api.invalidate=()=>{if(!api.raf)api.raf=requestAnimationFrame(render)}
    api.invalidate()
    return () => { cancelAnimationFrame(api.raf);api.viewmodel?.dispose(camera);observer.disconnect();renderer.domElement.removeEventListener('pointerdown',onDown);renderer.domElement.removeEventListener('pointerup',onUp);renderer.domElement.removeEventListener('pointercancel',onUp);controls.dispose();renderer.dispose();host.removeChild(renderer.domElement);sceneApi.current=null }
  }, [])

  // Refill the per-player viewmodel settings whenever a replay loads.
  useEffect(() => {
    vmPlayerSettings.clear()
    for (const p of replay?.players ?? []) {
      if (p.viewmodelFov && p.viewmodelOffset) vmPlayerSettings.set(p.steamId, { fov: p.viewmodelFov, offset: p.viewmodelOffset })
    }
  }, [replay])

  useEffect(() => {
    const api = sceneApi.current
    if (!api || !replay) return
    if (api.mesh) { const old=api.mesh;api.scene.remove(old);if((old as THREE.Mesh).isMesh){(old as THREE.Mesh).geometry.dispose();((old as THREE.Mesh).material as THREE.Material).dispose()}api.mesh = null }
    let cancelled = false
    const src = `/maps/${replay.map}.mesh.bin.gz`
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
      const map = new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide})); map.frustumCulled=true
      if (!cancelled) { api.scene.add(map); api.mesh=map;api.invalidate() } else {geometry.dispose();(map.material as THREE.Material).dispose()}
    }).catch(() => { /* Keep a navigable scene and the 2D minimap if no geometry exists for this map. */ })
    return () => { cancelled=true }
  }, [replay])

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
    for(const path of activeRound?.grenadePaths??[]){
      if(path.points.length<2)continue
      const geo=new THREE.BufferGeometry().setFromPoints(path.points.map(p=>new THREE.Vector3(p.x,p.z,-p.y)))
      const line=new THREE.Line(geo,new THREE.LineBasicMaterial({color:kindColor[path.kind]??'#ffffff',transparent:true,opacity:.95}))
      line.userData.startTime=path.points[0].t
      line.userData.endTime=path.points[path.points.length-1].t
      line.frustumCulled=true
      api.trajectories.add(line)
    }
    const smokeEvents=activeRound?.events.filter(event=>event.type==='grenade'&&event.kind==='smoke')??[]
    for(const event of smokeEvents){if(event.type!=='grenade')continue;const material=new THREE.MeshBasicMaterial({color:'#8d969b',side:THREE.DoubleSide});const dome=new THREE.Mesh(new THREE.SphereGeometry(200,24,14,0,Math.PI*2,0,Math.PI/2),material);dome.position.set(event.x,event.z,-event.y);dome.renderOrder=3;api.scene.add(dome);api.smokes.push({mesh:dome,start:event.t,end:event.endT})}
    const roundPlayers=new Map<string,PlayerState>()
    for(const frame of activeRound?.frames??[])for(const state of frame.players)if(!roundPlayers.has(state.steamId))roundPlayers.set(state.steamId,state)
    const live=new Set(roundPlayers.keys())
    for(const state of roundPlayers.values()){let mesh=api.playerMeshes.get(state.steamId);if(!mesh){const material=new THREE.MeshStandardMaterial({color:state.side==='CT'?'#75a9e7':'#e9a05e',roughness:.75});mesh=new THREE.Mesh(new THREE.CapsuleGeometry(10,38,4,8),material);mesh.visible=false;mesh.userData.side=state.side;const head=new THREE.Mesh(new THREE.SphereGeometry(8,12,8),material);head.position.set(0,35,0);mesh.add(head);const heading=new THREE.Mesh(new THREE.BoxGeometry(15,3,5),material);heading.position.set(15,7,0);mesh.add(heading);api.playerMeshes.set(state.steamId,mesh);api.playerGroup.add(mesh)}const name=replay?.players.find(p=>p.steamId===state.steamId)?.name??'Player';const oldTag=mesh.children.find(child=>child.userData.isNameTag) as THREE.Sprite|undefined;if(!oldTag||oldTag.userData.name!==name||oldTag.userData.side!==state.side){if(oldTag){mesh.remove(oldTag);(oldTag.material as THREE.SpriteMaterial).map?.dispose();oldTag.material.dispose()}const tag=makeNameTag(name,state.side);tag.userData.isNameTag=true;tag.userData.name=name;tag.userData.side=state.side;mesh.add(tag)}}
    for(const[id,mesh]of api.playerMeshes)if(!live.has(id)){api.playerGroup.remove(mesh);mesh.geometry.dispose();(mesh.material as THREE.Material).dispose();for(const child of mesh.children){if((child as THREE.Sprite).isSprite){const sprite=child as THREE.Sprite;(sprite.material as THREE.SpriteMaterial).map?.dispose();sprite.material.dispose()}else if((child as THREE.Mesh).isMesh){(child as THREE.Mesh).geometry.dispose()}}api.playerMeshes.delete(id)}
  },[replay,activeRound,roundIndex])

  useEffect(() => {
    if(!playing||!activeRound)return
    let raf=0,last=performance.now(),uiTick=0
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
        const listenerState=samplePlayers(activeRound,current).find(player=>player.steamId===followId)
        const listener=listenerState?{x:listenerState.x,y:listenerState.y,yaw:listenerState.yaw}:undefined
        while(cueIndex<soundCues.length&&soundCues[cueIndex].t<=next){
          if(soundCues[cueIndex].t>current)void audioEngine.current?.play(soundCues[cueIndex],listener)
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
      // Keep the 3D render loop and parser samples at 20 Hz, but avoid rebuilding
      // the full React HUD and radar tree 20 times per second.
      if(now-uiTick>=83){uiTick=now;setTime(next)}
      raf=requestAnimationFrame(step)
    }
    timeRef.current=timeRef.current||time
    raf=requestAnimationFrame(step)
    return()=>{cancelAnimationFrame(raf);audioEngine.current?.stopAll()}
  },[playing,activeRound,speed,followId,cameraMode,soundCues,damageEffects,audioEnabled])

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
    fpsStatsRef.current={enabled:true,startedAt:now,endedAt:0,sampleStart:now,sampleFrames:0,frames:0,current:0,average:0,min:Infinity,max:0,playingFrames:0,playingMs:0,pausedFrames:0,pausedMs:0,motionTickTransitions:0,repeatedPoseFrames:0,skippedMotionTicks:0,followedTransformChanges:0,playbackClockAdvances:0,playbackClockSameRenders:0,playbackTimelineDelta:0,lastClockTime:null,lastMotionRound:null,lastMotionTick:null,lastFollowId:'',lastFollowTransform:null}
    setFpsDisplay({current:0,average:0});setFpsEnabled(true)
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
      `Map: ${replay?.map??'No demo loaded'}`,
      `Average FPS: ${average.toFixed(2)}`,
      `Current FPS: ${stats.current.toFixed(2)}`,
      `Min / max sampled FPS: ${Number.isFinite(stats.min)?stats.min.toFixed(2):'--'} / ${stats.max?stats.max.toFixed(2):'--'}`,
      `Frames measured: ${stats.frames}`,
      `Measurement duration: ${(elapsedMs/1000).toFixed(2)} s`,
      `Playback average FPS: ${stats.playingMs? (stats.playingFrames*1000/stats.playingMs).toFixed(2):'--'} (${stats.playingFrames} frames, ${(stats.playingMs/1000).toFixed(2)} s)`,
      `Playback clock updates seen by renderer: ${stats.playingMs?(stats.playbackClockAdvances*1000/stats.playingMs).toFixed(2):'--'} per second; same-time renders ${stats.playingFrames?((stats.playbackClockSameRenders/stats.playingFrames)*100).toFixed(1):'0.0'}%; timeline rate ${stats.playingMs?(stats.playbackTimelineDelta/(stats.playingMs/1000)).toFixed(3):'--'}x`,
      `Parsed motion samples (active round): ${motion.length} frames over ${motionSpan.toFixed(2)} s (${motionRate.toFixed(2)} samples/s; ${uniqueMotionTimes} unique timestamps at ${uniqueMotionTimeRate.toFixed(2)}/s; ${motion.length-uniqueMotionTimes} duplicate timestamps; average gap ${motionTickGap.toFixed(2)} demo ticks; demo tick rate ${replay?.demoTickRate??'--'} Hz)`,
      `Followed-player changes in parsed motion: ${sourceTransformChanges} across ${followedMotion.length} samples (${sourceTransformRate.toFixed(2)} changes/s)`,
      `Playback motion ticks presented: ${stats.playingMs?(stats.motionTickTransitions*1000/stats.playingMs).toFixed(2):'--'} per second (${stats.motionTickTransitions} distinct ticks)`,
      `Playback repeated pose renders: ${stats.repeatedPoseFrames} (${stats.playingFrames?((stats.repeatedPoseFrames/stats.playingFrames)*100).toFixed(1):'0.0'}% of playback frames)`,
      `Raw motion ticks skipped between rendered poses: ${stats.skippedMotionTicks}`,
      `Followed-player transform changes: ${stats.followedTransformChanges}`,
      `Paused average FPS: ${stats.pausedMs? (stats.pausedFrames*1000/stats.pausedMs).toFixed(2):'--'} (${stats.pausedFrames} frames, ${(stats.pausedMs/1000).toFixed(2)} s)`,
      `Camera: ${cameraMode}; playback: ${playing?'playing':'paused'} at ${speed}x`,
      `Canvas: ${canvasRef.current?.clientWidth??0}x${canvasRef.current?.clientHeight??0}; device pixel ratio: ${window.devicePixelRatio}`,
      `WebGL renderer: ${gpu}`,
      `Last rendered scene: ${render?.calls??0} draw calls, ${render?.triangles??0} triangles`,
    ].join('\n')
    void copy(lines,button)
  }
  const playerMeta = useCallback((steamId: string | null) => replay?.players.find(p=>p.steamId===steamId)?.name ??'--',[replay])
  const throwPos = selected?.path.throw
  const copyPos = throwPos ?? (hudPlayer ? {x:hudPlayer.x,y:hudPlayer.y,z:hudPlayer.z,pitch:hudPlayer.pitch??0,yaw:hudPlayer.yaw} : undefined)
  const setposCommand=copyPos?`setpos ${copyPos.x.toFixed(6)} ${copyPos.y.toFixed(6)} ${copyPos.z.toFixed(6)};setang ${copyPos.pitch.toFixed(6)} ${copyPos.yaw.toFixed(6)} 0`:''

  return <main className={`app-shell${replay ? ' has-replay' : ' empty-app'}`} onDragEnter={e=>{e.preventDefault();dropDepth.current++;setIsDropping(true)}} onDragOver={e=>{e.preventDefault();e.dataTransfer.dropEffect='copy'}} onDragLeave={e=>{e.preventDefault();dropDepth.current=Math.max(0,dropDepth.current-1);if(!dropDepth.current)setIsDropping(false)}} onDrop={e=>{e.preventDefault();dropDepth.current=0;setIsDropping(false);const file=Array.from(e.dataTransfer.files).find(f=>f.name.toLowerCase().endsWith('.dem'));if(file)void loadFile(file);else{const dropped=e.dataTransfer.files[0];reportError('Drop a Counter-Strike 2 .dem file here.',{fileName:dropped?.name??'(unknown)',fileSize:dropped?.size??null,fileLastModified:dropped?.lastModified?new Date(dropped.lastModified).toISOString():'(not available)',stage:'Dropped file validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''})}}}>
    {isDropping&&<div className="drop-overlay"><div><strong>Drop CS2 demo to open</strong><span>Files are read locally in your browser.</span></div></div>}
    {vmPreload&&<div className="drop-overlay vm-preload" style={{pointerEvents:'auto'}}><div className="parsing-state"><h2>Preparing weapon models</h2><div className="parse-track"><div style={{width:`${Math.round(vmPreload.done/Math.max(1,vmPreload.total)*100)}%`}}/></div><span>{vmPreload.done} / {vmPreload.total} loaded</span></div></div>}
    <header className="topbar"><div className="brand"><span className="brand-wordmark">CS2</span><span className="brand-title">Demo Viewer</span></div><input ref={inputRef} type="file" accept=".dem" hidden onChange={e=>{void loadFile(e.currentTarget.files?.[0]);e.currentTarget.value=""}}/></header>
    <section className="body-grid">
      <aside className="sidebar"><div className="nav-item active">Demo Viewer</div></aside>
      <section className="content"><div className="page-head"><div><div className="eyebrow">MATCH ANALYSIS / {replay?.map?.toUpperCase() ??'--'}</div><h1>{replay ? `${replay.finalCtName || 'CT'} vs ${replay.finalTName || 'T'}` : 'Review every throw in 3D.'}</h1><p>{replay ? `Final score ${replay.finalScoreCt} : ${replay.finalScoreT} / ${replay.players.length} players` : 'Open a CS2 .dem file to inspect player POV, grenade paths and lineups.'}</p></div></div>
        {error && <div className="error-banner"><span>{error}</span><button type="button" className="error-log-copy" onClick={e=>void copyErrorLog(e.currentTarget)}>COPY ERROR LOG</button></div>}
        <div className="viewer-grid">
          <div className={`viewer-column${topChromeVisible?'':' top-chrome-hidden'}${bottomChromeVisible?'':' bottom-chrome-hidden'}`} ref={viewerRef} onPointerMove={handleViewerPointerMove}>
            <div className="replay-tools">
              <select aria-label="Camera mode" value={cameraMode} onChange={e=>setCameraMode(e.target.value as typeof cameraMode)}><option value="pov">Player POV</option><option value="follow">Third-Person</option><option value="tactical">Top-Down</option><option value="free">Free camera</option></select>
              <span className="camera-hint">{cameraMode==='pov'?'Recorded aim':'Free camera to move'}</span>
              {replay&&<details className="fps-menu"><summary>{fpsEnabled?`FPS ${fpsDisplay.current.toFixed(0)}`:'FPS'}</summary><div className="fps-menu-panel"><strong>Frame rate monitor</strong><span>Live {fpsDisplay.current.toFixed(1)} FPS · Average {fpsDisplay.average.toFixed(1)} FPS</span><button type="button" className={fpsEnabled?'active':''} aria-pressed={fpsEnabled} onClick={toggleFpsMonitor}>{fpsEnabled?'Stop monitoring':'Start monitoring'}</button><button type="button" disabled={!fpsStatsRef.current.frames} onClick={e=>copyFpsLog(e.currentTarget)}>Copy FPS log</button></div></details>}
              {replay&&<div className="trajectory-legend" aria-label="Grenade trajectory colors"><span><i style={{backgroundColor:kindColor.smoke}}/>Smoke</span><span><i style={{backgroundColor:kindColor.fire}}/>Fire</span><span><i style={{backgroundColor:kindColor.he}}/>HE</span><span><i style={{backgroundColor:kindColor.flash}}/>Flash</span><span><i style={{backgroundColor:kindColor.decoy}}/>Decoy</span></div>}
              {replay&&<button type="button" className={`sound-toggle${audioEnabled?' active':''}`} aria-pressed={audioEnabled} title="Play recorded gunfire and grenade sounds in sync with the demo" onClick={()=>{const next=!audioEnabled;setAudioEnabled(next);if(next)void audioEngine.current?.resume().catch(error=>console.warn('[demo-audio] Could not start audio context',error))}}>{audioEnabled?'SOUND ON':'SOUND OFF'}</button>}
              {replay&&<input type="range" className="master-volume" min={0} max={1} step={0.01} value={masterVolume} aria-label="Master volume" title={`Master volume: ${(masterVolume*100).toFixed(0)}%`} style={{accentColor:'#52ddbc',width:90}} onChange={event=>setMasterVolume(Number(event.target.value))} onDoubleClick={()=>setMasterVolume(1)} />}
              <div className="copy-actions toolbar-copy-actions"><button disabled={!replay||busy} title="Tune the first-person weapon position (WEAPON POV sliders)" onClick={()=>setVmTune(v=>v?null:{x:viewmodelRuntime.position.x,y:viewmodelRuntime.position.y,z:viewmodelRuntime.position.z,s:viewmodelRuntime.scale,rx:viewmodelRuntime.rotation.x,ry:viewmodelRuntime.rotation.y,rz:viewmodelRuntime.rotation.z})}>WEAPON POV</button><button disabled={!copyPos} data-preview={setposCommand} title="Copies position and view-angle commands: setpos + setang" onClick={e=>copyPos&&void copy(setposCommand,e.currentTarget)}>COPY SETPOS</button>{(replay||busy)&&<button type="button" className="stop-replay-btn" onClick={stopReplay}>{busy?'CANCEL LOAD':'STOP REPLAY'}</button>}</div>
            </div>
            {vmTune&&<div className="vm-tune" role="group" aria-label="Weapon viewmodel tuning">
              {(['x','y','z'] as const).map(k=>(<label key={k} className="vm-tune-row"><span>{k.toUpperCase()}</span><input type="range" min={k==='z'?-90:-60} max={k==='z'?-2:40} step={0.5} value={vmTune[k]} onChange={e=>{const n={...vmTune,[k]:Number(e.target.value)};setVmTune(n);viewmodelRuntime.position.set(n.x,n.y,n.z);sceneApi.current?.viewmodel?.applyTransform();sceneApi.current?.invalidate()}}/><b>{vmTune[k].toFixed(1)}</b></label>))}
              <label className="vm-tune-row"><span>SCALE</span><input type="range" min={10} max={90} step={0.5} value={vmTune.s} onChange={e=>{const n={...vmTune,s:Number(e.target.value)};setVmTune(n);viewmodelRuntime.scale=n.s;sceneApi.current?.viewmodel?.applyTransform();sceneApi.current?.invalidate()}}/><b>{vmTune.s.toFixed(1)}</b></label>
              {(['rx','ry','rz'] as const).map(k=>(<label key={k} className="vm-tune-row"><span>{k.toUpperCase()}</span><input type="range" min={k==='ry'?-3.15:-0.6} max={k==='ry'?3.15:0.6} step={0.01} value={vmTune[k]} onChange={e=>{const n={...vmTune,[k]:Number(e.target.value)};setVmTune(n);viewmodelRuntime.rotation.set(n.rx,n.ry,n.rz);sceneApi.current?.viewmodel?.applyTransform();sceneApi.current?.invalidate()}}/><b>{vmTune[k].toFixed(2)}</b></label>))}
              <div className="vm-tune-actions"><button type="button" title="Copies the exact transform to paste into VIEWMODEL_TRANSFORM in modules/app/viewmodel.ts" onClick={e=>{const v=vmTune;void copy(`VIEWMODEL_TRANSFORM = {\n  scale: ${v.s},\n  position: new THREE.Vector3(${v.x}, ${v.y}, ${v.z}),\n  rotation: new THREE.Euler(${v.rx}, ${v.ry}, ${v.rz}),\n}`,e.currentTarget)}}>COPY POV</button><span>paste into viewmodel.ts</span></div>
            </div>}
            <div className="viewer-frame" ref={frameRef}><div ref={canvasRef} className="scene-host"/>
            <div className="hud-space">
              {replay&&activeRadar&&<div className="mini-radar"><div className="mini-radar-head"><div className="mini-radar-map-title"><img className="mini-radar-map-icon" src={`/map_icons/map_icon_${replay.map}.svg`} alt="" aria-hidden="true" onError={e=>{e.currentTarget.style.display='none'}}/><span>{replay.map.replace('de_','').toUpperCase()}</span></div>{radarCal?.lower&&<span>{radarLower?'LOWER':'UPPER'}</span>}</div><div className="mini-radar-map" ref={radarMapRef}><img src={activeRadar} alt={`${replay.map} radar`} draggable={false}/><svg className="radar-trails" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label="Utility trajectories">{(activeRound?.grenadePaths??[]).map((path,index)=>{const trail=activeRound?radarTrail(path,time,replay.map,radarLower,activeRound):null;if(!trail)return null;const color=kindColor[path.kind]??'#fff';return <g key={`${path.kind}-${index}`}>{trail.lineVisible&&<><polyline points={trail.projected.map(p=>`${p.x*100},${p.y*100}`).join(' ')} fill="none" stroke={color} strokeWidth=".85" strokeLinejoin="round" strokeLinecap="round"/><circle cx={trail.start.x*100} cy={trail.start.y*100} r="1.3" fill={color}/></>}{trail.landingVisible?<><circle cx={trail.landing.x*100} cy={trail.landing.y*100} r="3.1" fill="none" stroke={color} strokeWidth=".7"/><circle cx={trail.landing.x*100} cy={trail.landing.y*100} r="1.7" fill={color}/></>:<circle cx={trail.current.x*100} cy={trail.current.y*100} r="1.2" fill={color}/>}</g>})}</svg>{livePlayers.filter(p=>p.alive).map(p=>{const point=radarPoint(replay.map,p.x,p.y);const isOtherFloor=!!(radarCal?.lower&&(p.z<radarCal.lower.maxZ)!==radarLower);if(!point||point.x<0||point.x>1||point.y<0||point.y>1||isOtherFloor)return null;const color=p.side==='CT'?'#78b9ed':'#f0ae69';return <span key={p.steamId} className="radar-player" data-player-id={p.steamId} title={`${playerMeta(p.steamId)} · ${p.side}`} style={{left:`${point.x*100}%`,top:`${point.y*100}%`,borderColor:color,color:color,transform:`translate(-50%,-50%) rotate(${90-p.yaw}deg)`}}><i style={{backgroundColor:color}}/></span>})}</div></div>}
              {cameraMode==='pov'&&<RecordedCrosshair code={crosshairCode}/>}
              {replay&&<><div className="cs-hud"><div className="broadcast-team"><span className="team-name">{activeRound?.ctName||'CT'}</span><b>{activeRound?.scoreCt??'--'}</b></div><div className="round-clock"><strong>{clockText}</strong><span className={`phase-tag ${clockPhase.toLowerCase().replace(' ','-')}`}>{clockPhase}</span><small>ROUND {activeRound?.number??'--'}</small></div>{(bombActive||bombDefused)&&<div className={`bomb-status${bombDefused?' defused':''}`}><div className={`bomb-progress${bombDefused?' defused':''}`} aria-label={bombDefused?'Bomb defused':`Bomb time remaining ${formatClock(clockSeconds)}`}><i style={{width:`${bombProgress}%`}}/></div>{bombDefused&&<div className="bomb-defused-label">BOMB DEFUSED</div>}</div>}<div className="broadcast-team right"><b>{activeRound?.scoreT??'--'}</b><span className="team-name">{activeRound?.tName||'T'}</span></div></div>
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
                {hudPlayer&&<div className="spectator-player-card"><div className="focus-player"><small>Spectating:</small><strong>{playerMeta(hudPlayerId)}</strong><span className="spectator-weapon" title="Held weapon and carried equipment">{equipmentIcon(rosterWeapon(hudPlayer))&&<img className="spectator-active-weapon" src={equipmentIcon(rosterWeapon(hudPlayer))!} alt={rosterWeapon(hudPlayer)}/>}{hudPlayer.helmet&&<img className="spectator-item-icon" src="/icons/cs2/armor_helmet.svg" alt="Helmet" title="Helmet"/>}{hudPlayer.defuser&&<img className="spectator-item-icon" src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}{bombState?.state==='carried'&&bombState.carrierSteamId===hudPlayerId&&<img className="spectator-item-icon" src="/icons/cs2/c4.svg" alt="Bomb" title="Bomb"/>}</span></div><div><small>HEALTH</small><strong>{hudPlayer.health}</strong></div><div><small>AMMO</small><strong>{hudPlayer.ammo??'--'}/{hudPlayer.reserve??'--'}</strong></div></div>}
              </>}
            </div>
              {!replay&&<div className="empty-state">{busy?<div className="parsing-state"><h2>Parsing demo</h2><p>{progress||'Reading demo file'}</p><div className={`parse-track${progressPercent?'':' indeterminate'}`}><div style={progressPercent?{width:`${progressPercent}%`}:undefined}/></div><span>{progressPercent?`${progressPercent}%`:'working…'}</span></div>:<button className="load-btn" onClick={()=>{if(nativeReady)void nativePick();else inputRef.current?.click()}}>Choose .dem file</button>}</div>}
            </div>
            <div className="transport">{replay&&<button className="skip-freeze" disabled={time>=freezeDuration} title="Skip the remaining freezetime" onClick={()=>seekTo(freezeDuration)}>SKIP FREEZE</button>}<button title="Back five seconds" aria-label="Back five seconds" onClick={()=>seekTo(Math.max(0,timeRef.current-5))}>&#8592;</button><button className="play-control" aria-label={playing?'Pause':'Play'} onClick={togglePlayback}>{playing?<span aria-hidden="true">&#x23F8;</span>:<span aria-hidden="true">&#x25B6;</span>}</button><button title="Forward five seconds" aria-label="Forward five seconds" onClick={()=>seekTo(Math.min(roundEnd,timeRef.current+5))}>&#8594;</button><div className="seek"><input type="range" min={activeRound?.frames[0]?.t??0} max={roundEnd} step=".01" value={Math.min(time,roundEnd)} onChange={e=>seekTo(Number(e.target.value))}/></div><span className="timecode" title="Round clock. Timeline position is in seconds since freeze time started.">{formatClock(time)} / {formatClock(roundEnd)}</span><select aria-label="Playback speed" value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[.25,.5,1,1.5,2,4,8].map(v=><option key={v} value={v}>{v}x</option>)}</select>{replay&&<div className="round-transport-controls"><button title="Previous round" aria-label="Previous round" onClick={()=>changeRound(-1)}>◀</button><button className="round-picker-toggle" title="Pick a round" aria-expanded={roundPickerOpen} onClick={()=>setRoundPickerOpen(o=>!o)}>R{activeRound?.number??'--'} / {replay.rounds.length}</button><button title="Next round" aria-label="Next round" onClick={()=>changeRound(1)}>▶</button>{roundPickerOpen&&<div className="round-picker" role="menu" aria-label="Select a round">{replay.rounds.map((r,i)=>(<button key={r.number} role="menuitem" className={i===roundIndex?'active':''} title={`Round ${r.number}`} onClick={()=>{setRoundPickerOpen(false);gotoRound(i)}}>R{r.number}</button>))}</div>}</div>}<button className="fullscreen-btn" title="Fullscreen" aria-label="Fullscreen" onClick={()=>void toggleFullscreen()}>⛶</button></div>
          </div>
          <UtilityPanel visibleThrows={visibleThrows} selected={selected} onWatch={watch} playerMeta={playerMeta} filter={filter} setFilter={setFilter} roundFilter={roundFilter} setRoundFilter={setRoundFilter} replay={replay}/>
        </div>
      </section>
    </section>
  </main>
}

export default App
