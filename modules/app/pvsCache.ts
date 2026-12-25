// Persistent PVS cell cache (IndexedDB, database `cs2-pvs-v2`).
// Each record is keyed by map name + PVS entry count + prop-set tag + PVS
// version and maps a cell key "cx,cy,cz" to the hidden entry indices. Because
// cells are solved around the cell center (never the camera eye), a solved
// cell stays valid across sessions until the map or the PVS rules change.
// Bumped with PVS rule changes (v2: full-cell origins + 15 targets) so cells
// cached by an older, less conservative solver are never reused.
const DB_NAME = 'cs2-pvs-v2'
const STORE = 'maps'
// Upper bound per record so a map visited across many sessions stays small.
const MAX_CELLS = 256

export function pvsCacheKey(mapName: string, entryCount: number, propTag: string, version: number): string {
  return `${mapName}|${entryCount}|${propTag}|v${version}`
}

function openDb(): Promise<IDBDatabase | null> {
  return new Promise(resolve => {
    if (typeof indexedDB === 'undefined') { resolve(null); return }
    try {
      const request = indexedDB.open(DB_NAME, 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch { resolve(null) }
  })
}

/** All cached cells for one key (`cellKey -> hidden entry indices`), or null. */
export async function loadPvsCells(key: string): Promise<Record<string, number[]> | null> {
  const db = await openDb()
  if (!db) return null
  try {
    return await new Promise<Record<string, number[]> | null>(resolve => {
      const tx = db.transaction(STORE, 'readonly')
      const request = tx.objectStore(STORE).get(key)
      request.onsuccess = () => resolve((request.result as Record<string, number[]> | undefined) ?? null)
      request.onerror = () => resolve(null)
    })
  } catch { return null } finally { db.close() }
}

/** Save one solved cell, merging it into the existing record for this key. */
export async function savePvsCell(key: string, cellKey: string, hidden: number[]): Promise<void> {
  const db = await openDb()
  if (!db) return
  try {
    await new Promise<void>(resolve => {
      const tx = db.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      const request = store.get(key)
      request.onsuccess = () => {
        const cells = (request.result as Record<string, number[]> | undefined) ?? {}
        delete cells[cellKey]
        cells[cellKey] = hidden
        const keys = Object.keys(cells)
        if (keys.length > MAX_CELLS) for (const old of keys.slice(0, keys.length - MAX_CELLS)) delete cells[old]
        store.put(cells, key)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    })
  } catch { /* cache is best effort */ } finally { db.close() }
}
