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
import { type SilhouetteRig, makeSilhouetteRig, disposeSilhouetteRig, createSilhouetteMeshes, removeSilhouetteMeshes } from './scene/xray'
import { hudScene, hudCamera, updatePlayerLabels, labelOccluded, clearLabelOcclusion, disposeLabels, labelOcclusionBudget } from './scene/labels'
import { firstPointAtOrAfter, firstPointAfter, latestAtOrBefore } from './scene/util'
import { formatClock, roundGameClock } from './scene/format'
import { EMPTY_GRENADE_PATHS, radarTrail, radarTrailWindows, activeTrailTime, type GrenadeImpact } from './scene/radar'
import { csHorizontalFovToVertical, weaponZoomClass, isSniperWeapon, playerEventIndex, playerZoomStage, shortestAngleDeg, povMotionPrev, povLand } from './scene/camera'
import { hudTickSignature } from './components/hudTickSignature'
import { type SceneApi, type SceneRuntime, type ThrowRow, type FpsStats, stageLines, vmPlayerSettings, createSceneController } from './scene/engine'
type ErrorDiagnostic = { fileName:string; fileSize:number|null; fileLastModified:string; stage:string; progressPercent:number; errorName:string; errorStack:string; message:string; occurredAt:string }
import { audioDir } from './scene/engine'
import { buildSoundCues, buildDamageEffects } from './audio/cues'
import { type SmokeCloud } from './scene/engine'
import { RecordedCrosshair, UtilityPanel, MiniRadar } from './components'
import { samplePlayers, samplePlayersInto, motionFrameAt, ensureProjectileModel, ensureBombModel, ensureDefuserModel, makeDefuseKitMesh, resetKitModelLoad } from './scene/worldObjects'

import { equipmentIcon, rosterGun, rosterWeapon, KNIFE_ACTIVE, typeName, kindColor } from './components/hudShared'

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

function KillfeedIcon({file,label}:{file:string;label:string}) { return <img className="killfeed-icon" src={`/icons/cs2/${file}.svg`} alt={label} title={label}/> }
type HudPlayerState = PlayerState & { disconnected?: boolean }
// Per-player viewmodel settings (steamId -> fov + offsets), refilled whenever
// a replaySummary loads; the render loop applies the followed player's own framing.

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
// 2D label scratch objects (reused every frame, zero allocations)

// Scratch camera-math vectors for updateSceneFrame (reused every frame, zero
// per-frame GC allocations in the POV/follow/tactical/free camera branches).

// CS2 spectator overlay team colors


const scenePlayerScratch: PlayerState[] = []
const scenePoseScratch = new Map<string, PlayerMotion>()
const radarPlayerScratch: PlayerState[] = []
const radarPoseScratch = new Map<string, PlayerMotion>()
const listenerPlayerScratch: PlayerState[] = []
const listenerPoseScratch = new Map<string, PlayerMotion>()
// Scratch for the playback step's discrete-HUD signature sample (separate
// from the listener scratch above — both fill inside the same frame).
const hudSigPlayers: PlayerState[] = []
const hudSigPoses = new Map<string, PlayerMotion>()



// CS2 weapon FOVs are quoted as horizontal at 4:3; three.js fov is vertical,
// and the 16:9 viewport widens horizontally from that 4:3 frame (0.75/1.33).
// Same mapping the viewmodel camera uses below. 90 -> 73.739, 40 -> 30.69,
// 15 -> 11.27, 45 -> 34.71.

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
  const soundCues=useMemo(()=>buildSoundCues(activeRound??undefined,followId,cameraMode,surfacesRev),[activeRound,followId,cameraMode,surfacesRev])
  // Bullet-impact markers: damage events with an amount, shown as floating
  // "−HP" sprites on the victim's model when the playhead crosses them.
  const damageEffects=useMemo(()=>buildDamageEffects(activeRound??undefined),[activeRound])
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
  // Bullet-impact markers: damage events with an amount, shown as floating
  // "−HP" sprites on the victim's model when the playhead crosses them.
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

  // Scene engine: the WebGL controller lives in scene/engine.ts; this effect
  // just binds it to the host element and React state hooks.
  useEffect(() => {
    return createSceneController(canvasRef.current, {
      sceneApi,
      runtime: runtimeRef,
      audioEngine,
      fpsStats: fpsStatsRef,
      playbackStep: playbackStepRef,
      radarMarkers: radarMarkersRef,
      renderPass: renderPassRef,
      onVmPreload: setVmPreload,
      onFpsDisplay: setFpsDisplay,
      onPickPlayer: (id) => { setFollowId(id); setCameraMode('pov') },
    })
    // Scene resources are per-mount (StrictMode-safe); state setters are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
