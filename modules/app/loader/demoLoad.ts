// Demo load pipeline (moved from App.tsx): file validation, the native
// parse flow (cache-first, cancellable, progress reporting), and summary
// application. App owns the React state; the factory only wires the flow.
import type { ReplaySummary, Round } from '../schema'
import type { ThrowRow } from '../scene/engine'
import { decodeMsgpack } from '../msgpack'
import { cacheKeyFor } from './cacheKey'

export type ErrorDiagnostic = { fileName:string; fileSize:number|null; fileLastModified:string; stage:string; progressPercent:number; errorName:string; errorStack:string; message:string; occurredAt:string }

export type DemoLoaderDeps = {
  reportError: (message:string,details?:Partial<ErrorDiagnostic>)=>void
  nativeApi: {current:((cmd:string,args?:Record<string,unknown>)=>Promise<unknown>)|null}
  loadGeneration: {current:number}
  cancelPendingLoad: {current:(()=>void)|null}
  errorDiagnostic: {current:ErrorDiagnostic}
  setBusy: (v:boolean)=>void
  setError: (v:string)=>void
  setReplaySummary: (v:ReplaySummary|null)=>void
  setActiveRound: (v:Round|null)=>void
  setSelected: (v:ThrowRow|null)=>void
  setRoundIndex: (v:number)=>void
  setFollowId: (v:string)=>void
  setCameraMode: (v:'pov'|'follow'|'tactical'|'free')=>void
  lookOffset: {current:{yaw:number;pitch:number}}
  timeRef: {current:number}
  setTime: (v:number)=>void
  setPlaying: (v:boolean)=>void
  setProgressPercent: (v:number)=>void
  setProgress: (v:string)=>void
  setRoundFilter: (v:string)=>void
  fetchRound: (roundIndex:number)=>Promise<Round|null>
  /** Pre-solve (and cache) PVS cells along a round's followed-player path. */
  prewarmPvs: (map:string, round:Round|null, generation:number, playerId:string)=>Promise<void>
  inputRef: {current:HTMLInputElement|null}
  cacheKeyRef: {current:string|null}
  roundCacheRef: {current:Map<number,Round>}
}

export function createDemoLoader(deps: DemoLoaderDeps) {
  async function loadFile(file?: File) {
    if (!file) return
    if(!file.name.toLowerCase().endsWith('.dem')){deps.reportError('Please choose a Counter-Strike 2 .dem file.',{fileName:file.name,fileSize:file.size,fileLastModified:file.lastModified?new Date(file.lastModified).toISOString():'(not available)',stage:'File validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''});return}
    const invoke=deps.nativeApi.current
    if(!invoke){deps.reportError('Demo parsing requires the desktop app.',{fileName:file.name,stage:'Initialization',errorName:'NativeApiMissing',errorStack:''});return}
    await loadNative({path:(file as any).path ?? file.name,name:file.name,size:file.size,modifiedMs:file.lastModified??0})
  }


  async function applySummary(summary:ReplaySummary,generation:number,cacheKey:string){
    if(generation!==deps.loadGeneration.current)return
    deps.cacheKeyRef.current=cacheKey
    deps.roundCacheRef.current=new Map()
    deps.setReplaySummary(summary)
    deps.setRoundIndex(0)
    deps.setRoundFilter('current')
    deps.setSelected(null)
    deps.setFollowId('')
    deps.setCameraMode('pov')
    deps.lookOffset.current={yaw:0,pitch:0}
    deps.timeRef.current=0
    deps.setTime(0)
    deps.setPlaying(false)
    deps.setError('')
    // Load first round
    try{
      const round=await deps.fetchRound(0)
      if(generation!==deps.loadGeneration.current)return
      deps.setActiveRound(round)
      const firstAlive=round?.frames.flatMap(frame=>frame.players).find(player=>player.alive)
      if(firstAlive) deps.setFollowId(firstAlive.steamId)
      if(round&&deps.prewarmPvs){
        deps.setProgress('Preparing visibility\u2026')
        await deps.prewarmPvs(summary.map,round,generation,firstAlive?.steamId??'')
        if(generation!==deps.loadGeneration.current)return
      }
      deps.setProgressPercent(100)
      deps.setProgress('')
    }catch(e){
      if(generation!==deps.loadGeneration.current)return
      const err=e instanceof Error?e:new Error(String(e))
      deps.reportError(`Failed to load round: ${err.message}`,{stage:'Round load',errorName:err.name,errorStack:err.stack??''})
    }
  }

  async function loadNative(info:{path:string;name:string;size:number;modifiedMs:number}) {
    const generation=++deps.loadGeneration.current
    deps.cancelPendingLoad.current?.()
    deps.cancelPendingLoad.current=null
    deps.errorDiagnostic.current={fileName:info.name,fileSize:info.size,fileLastModified:info.modifiedMs?new Date(info.modifiedMs).toISOString():'(not available)',stage:'Reading demo file',progressPercent:0,errorName:'',errorStack:'',message:'',occurredAt:''}
    const nav=navigator as Navigator&{deviceMemory?:number}
    const invoke=deps.nativeApi.current
    if(!invoke){deps.reportError('Native API is not available.',{stage:'Initialization',errorName:'NativeApiMissing',errorStack:''});return}
    deps.setBusy(true); deps.setError(''); deps.setReplaySummary(null); deps.setActiveRound(null); deps.setSelected(null); deps.setRoundIndex(0); deps.setFollowId(''); deps.setCameraMode('pov'); deps.setPlaying(false); deps.lookOffset.current={yaw:0,pitch:0}; deps.timeRef.current=0; deps.setTime(0); deps.setProgressPercent(0); deps.setProgress('Reading demo file')

    const cacheKey=cacheKeyFor(info.name,info.size,info.modifiedMs)
    let cancelled=false
    deps.cancelPendingLoad.current=()=>{cancelled=true}
    try{
      // 1) Try cached summary
      deps.setProgress('Checking cache\u2026')
      let summary:ReplaySummary|null=null
      try{
        const cached=await invoke('cache_read_summary',{key:cacheKey}) as ArrayBuffer|Uint8Array|number[]|null
        if(cancelled||generation!==deps.loadGeneration.current)return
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
        deps.errorDiagnostic.current.stage='Native parse'
        deps.setProgress('Parsing demo\u2026')
        let jobId=0
        try{
          jobId=await invoke('parse_demo_path',{path:info.path,cacheKey}) as number
        }catch(e){
          const err=e instanceof Error?e:new Error(String(e))
          throw new Error(`Parse start failed: ${err.message}`)
        }
        if(cancelled||generation!==deps.loadGeneration.current){
          try{await invoke('parse_cancel',{job:jobId})}catch{}
          return
        }
        // Poll progress
        let done=false
        while(!done){
          if(cancelled||generation!==deps.loadGeneration.current){
            try{await invoke('parse_cancel',{job:jobId})}catch{}
            return
          }
          await new Promise(r=>setTimeout(r,200))
          if(cancelled||generation!==deps.loadGeneration.current){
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
            deps.errorDiagnostic.current.stage=`Native parse (${current}/${total})`
            deps.setProgressPercent(percent)
            deps.setProgress(stage===0&&total>0?`${Math.round(current/1000)}k/${Math.round(total/1000)}k ticks`:stage===1?'Building replay\u2026':'Serializing replay\u2026')
            done=!!isDone
          }
        }
        // Wait for result (summary bytes)
        deps.setProgress('Decoding summary\u2026')
        deps.errorDiagnostic.current.stage='Decoding summary'
        const summaryBytes=await invoke('parse_wait',{job:jobId}) as ArrayBuffer|Uint8Array|number[]
        if(cancelled||generation!==deps.loadGeneration.current)return
        const summaryArr=summaryBytes instanceof Uint8Array?summaryBytes:new Uint8Array(summaryBytes as ArrayBuffer)
        summary=decodeMsgpack(summaryArr) as ReplaySummary
      }

      if(cancelled||generation!==deps.loadGeneration.current)return
      await applySummary(summary,generation,cacheKey)
    } catch (e) {
      if(generation===deps.loadGeneration.current){
        const err=e instanceof Error?e:new Error(String(e))
        if(err.message!=='Demo parse cancelled.'){
          deps.reportError(err.message,{stage:deps.errorDiagnostic.current.stage||'Loading',errorName:err.name,errorStack:err.stack??'',progressPercent:deps.errorDiagnostic.current.progressPercent})
        }
        deps.setProgress('');deps.setProgressPercent(0)
      }
    } finally {
      if(generation===deps.loadGeneration.current){deps.setBusy(false);deps.cancelPendingLoad.current=null}
    }
  }

  async function nativePick(){
    const invoke=deps.nativeApi.current
    if(!invoke){deps.inputRef.current?.click();return}
    const info=await invoke('pick_demo_file') as {path:string;size:number;modifiedMs:number}|null
    if(!info)return
    const name=info.path.split('/').pop()??info.path
    if(!name.toLowerCase().endsWith('.dem')){deps.reportError('Please choose a Counter-Strike 2 .dem file.',{fileName:name,fileSize:info.size,fileLastModified:'(not available)',stage:'File validation',progressPercent:0,errorName:'InvalidFileType',errorStack:''});return}
    void loadNative({path:info.path,name,size:info.size,modifiedMs:info.modifiedMs})
  }
  return { loadFile, applySummary, loadNative, nativePick }
}
