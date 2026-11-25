import init, { parse_demo_bin } from './parser/demo_parser.js'

let ready: Promise<unknown> | undefined

import { decodeMsgpack } from './msgpack'

type ParseMessage = { type: 'parse'; buffer: ArrayBuffer }

self.onmessage = async (e: MessageEvent<ParseMessage>) => {
  const data = e.data
  try {
    ready ??= init()
    await ready
    const out = parse_demo_bin(new Uint8Array(data.buffer), 30, (stage: number, tick: number, totalTicks: number) => {
      self.postMessage({ type: 'progress', stage, tick, totalTicks })
    })
    const replayBin = out.replay
    const voice = out.voice
    const replay = decodeMsgpack(replayBin)
    out.free()
    self.postMessage({ type: 'result', replay, replayBin, voice }, { transfer: [replayBin.buffer, voice.buffer] })
  } catch (error) {
    self.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) })
  }
}
export {}
