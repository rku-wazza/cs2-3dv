// Viewmodel animation event logger.
//
// A capped ring buffer of everything the viewmodel system decided: state
// transitions, mixer finishes, IK branch changes, visibility toggles, event
// firing, load failures. Built to answer "what went wrong" after the fact —
// the user can export the whole story with __vmDump() in the devtools console.
//
// Nothing prints to the console unless localStorage.vmDebug === '1', so the
// shipping app stays quiet; the buffer is always recording.

export interface VmLogEntry {
  t: number
  kind: string
  msg: string
}

const MAX = 800
const buffer: VmLogEntry[] = []
let t0 = 0
let seq = 0

export function vmLogStart(): void {
  t0 = performance.now()
  buffer.length = 0
  seq = 0
}

export function vmLog(kind: string, msg: string): void {
  const entry: VmLogEntry = {
    t: Math.round(((performance.now() - t0) / 1000) * 100) / 100,
    kind,
    msg,
  }
  buffer.push(entry)
  if (buffer.length > MAX) buffer.shift()
  if (typeof localStorage !== 'undefined' && localStorage.getItem('vmDebug') === '1') {
    // eslint-disable-next-line no-console
    console.debug(`[vm ${entry.t}s] ${kind}: ${msg}`)
  }
  // The desktop app ships without devtools: mirror the story into the run
  // log so a reproduce can be diagnosed from ~/.local/state/cs2-demo-viewer/
  // run.log. Fire-and-forget; failures are silently ignored.
  if ((window as Window&{__TAURI_INTERNALS__?:unknown}).__TAURI_INTERNALS__) {
    void import('@tauri-apps/api/core')
      .then(core => core.invoke('audio_log', { line: `vm ${kind}: ${msg}` }))
      .catch(() => {})
  }
}

/** The last `n` entries (default all). Also exposed on window as __vmDump. */
export function vmDump(n?: number): string {
  const rows = n ? buffer.slice(-n) : buffer
  return rows.map(e => `${e.t.toFixed(2)}s ${e.kind} ${e.msg}`).join('\n')
}

export function vmLogSize(): number {
  return buffer.length
}

declare global {
  interface Window {
    __vmDump?: (n?: number) => string
    __vmLogSize?: () => number
  }
}

export function installVmLogGlobals(): void {
  if (typeof window !== 'undefined') {
    window.__vmDump = vmDump
    window.__vmLogSize = vmLogSize
  }
}
