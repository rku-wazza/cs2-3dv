// Demo cache identity: name+size+mtime+schema tag. SCHEMA_TAG must change
// whenever the ReplaySummary/Round format changes so stale entries miss.
export const SCHEMA_TAG='replay2-msgpack-10'
export const cacheKeyFor=(name:string,size:number,modified:number)=>`${SCHEMA_TAG}|${name}|${size}|${modified}`
