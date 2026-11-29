// Minimal MessagePack decoder covering exactly what rmp-serde's `to_vec_named`
// emits for the Replay schema: nil, bools, ints (up to u32/i32; u64/i64 read as
// numbers), float32/float64, fix/str8/16/32 strings, bin8/16/32 (voice), and
// fix/map16/map32 + fix/arr16/arr32 containers. Streaming decode into plain
// JS objects — several times cheaper than JSON.parse for our data.
const utf8 = new TextDecoder('utf-8')
export function decodeMsgpack(buf: Uint8Array): unknown {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let pos = 0
  function take(n: number): number {
    const p = pos
    pos += n
    if (pos > buf.length) throw new Error('msgpack: truncated input')
    return p
  }
  function str(len: number): string {
    const start = take(len)
    if (len <= 32) {
      let ascii = true
      for (let i = 0; i < len; i++) {
        if (buf[start + i]! >= 0x80) { ascii = false; break }
      }
      if (ascii) {
        let s = ''
        for (let i = 0; i < len; i++) s += String.fromCharCode(buf[start + i]!)
        return s
      }
    }
    return utf8.decode(buf.subarray(start, start + len))
  }
  function bin(len: number): Uint8Array {
    const start = take(len)
    return buf.slice(start, start + len)
  }
  function arr(n: number): unknown[] {
    const out = new Array(n)
    for (let i = 0; i < n; i++) out[i] = rd()
    return out
  }
  function map(n: number): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (let i = 0; i < n; i++) {
      const key = rd()
      out[typeof key === 'string' ? key : String(key)] = rd()
    }
    return out
  }
  function rd(): unknown {
    if (pos >= buf.length) throw new Error('msgpack: truncated input')
    const b = buf[pos++]
    if (b <= 0x7f) return b
    if (b >= 0xe0) return b - 0x100
    if (b >= 0x80 && b <= 0x8f) return map(b & 0x0f)
    if (b >= 0x90 && b <= 0x9f) return arr(b & 0x0f)
    if (b >= 0xa0 && b <= 0xbf) return str(b & 0x1f)
    switch (b) {
      case 0xc0: return null
      case 0xc1: throw new Error('msgpack: reserved byte')
      case 0xc2: return false
      case 0xc3: return true
      case 0xc4: return bin(buf[take(1)])
      case 0xc5: return bin(view.getUint16(take(2)))
      case 0xc6: return bin(view.getUint32(take(4)))
      case 0xca: { const p = take(4); return view.getFloat32(p, false) }
      case 0xcb: { const p = take(8); return view.getFloat64(p, false) }
      case 0xcc: return buf[take(1)]
      case 0xcd: return view.getUint16(take(2), false)
      case 0xce: return view.getUint32(take(4), false)
      case 0xcf: { const p = take(8); return Number(view.getBigUint64(p, false)) }
      case 0xd0: { const p = take(1); return view.getInt8(p) }
      case 0xd1: return view.getInt16(take(2), false)
      case 0xd2: return view.getInt32(take(4), false)
      case 0xd3: { const p = take(8); return Number(view.getBigInt64(p, false)) }
      case 0xd9: return str(buf[take(1)])
      case 0xda: return str(view.getUint16(take(2), false))
      case 0xdb: return str(view.getUint32(take(4), false))
      case 0xdc: return arr(view.getUint16(take(2), false))
      case 0xdd: return arr(view.getUint32(take(4), false))
      case 0xde: return map(view.getUint16(take(2), false))
      case 0xdf: return map(view.getUint32(take(4), false))
      default: throw new Error(`msgpack: unsupported byte 0x${b.toString(16)}`)
    }
  }
  return rd()
}

// Combined native/cache blob layout: [u32 replayLen LE][replay MessagePack][voice CLV2]
export function splitReplayBlob(blob: ArrayBuffer): { replayBin: Uint8Array; voice: Uint8Array } {
  const dv = new DataView(blob)
  const replayLen = dv.getUint32(0, true)
  if (replayLen > blob.byteLength - 4) throw new Error('corrupt replay blob')
  return {
    replayBin: new Uint8Array(blob, 4, replayLen),
    voice: new Uint8Array(blob, 4 + replayLen),
  }
}
