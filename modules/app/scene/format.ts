import type { RoundMeta } from '../schema'

// Clock formatting for the transport and throw cards.
export function formatClock(seconds:number){const n=Math.max(0,Math.floor(seconds));return`${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`}
export function roundGameClock(meta:Pick<RoundMeta,'startTick'|'freezeStartTick'>,t:number,demoTickRate:number){const rate=demoTickRate||64,freeze=Math.max(0,(meta.startTick-meta.freezeStartTick)/rate);return formatClock(t<freeze?freeze-t:115-(t-freeze))}
