// DEV ONLY: query-gated Tauri mock (?mocktauri=1) used to reproduce the
// cache-read flow in a plain browser. Serves the REAL on-disk v3 cache blobs
// (public/summary.msgpack + public/round-N.msgpack) so the exact production
// code path runs.
export async function installMock() {
  if (!import.meta.env.DEV) return
  if (!new URLSearchParams(location.search).has('mocktauri')) return
  const w = window as Window & { __TAURI_INTERNALS__?: { invoke: (cmd: string, payload: unknown, options: unknown) => Promise<unknown> } }
  const log = (line: string) => { console.warn('[mock]', line) }
  const fetchBuf = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer())
  const summaryPromise = fetchBuf('/summary.msgpack')
  w.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, payload: unknown) => {
      switch (cmd) {
        case 'pick_demo_file':
          return { path: '/demo.dem', size: 226083346, modifiedMs: 1795216228614 }
        case 'demo_file_info':
          return { path: '/demo.dem', size: 226083346, modifiedMs: 1795216228614 }
        case 'cache_read_summary': {
          const blob = await summaryPromise
          log(`cache_read_summary returning ${blob.byteLength} bytes`)
          return blob
        }
        case 'cache_read_round': {
          const idx = (payload as { roundIndex: number }).roundIndex
          return fetchBuf(`/round-${idx}.msgpack`)
        }
        case 'cache_write':
          return true
        case 'parse_demo_path':
          log('parse_demo_path CALLED — the cache path failed upstream!')
          throw new Error('mock: parse should not be needed on a cache hit')
        case 'parse_wait':
          throw new Error('mock: parse_wait')
        case 'audio_log':
          return null
        default:
          log(`unhandled command ${cmd}`)
          return null
      }
    },
  }
  log('tauri mock installed')
}
