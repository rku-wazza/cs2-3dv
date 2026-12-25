type Point3 = { x: number; y: number; z?: number }
export type ListenerPose = { x: number; y: number; yaw: number; z?: number }

type Side = 'CT' | 'T'

// ---- ground-surface heightfield (scripts/extract-map-surfaces.py) ---------
// 64u XY grid sampled at the cell centers from the map's world_physics
// collision (Hammer units, same space as demo coordinates). Each non-empty
// cell holds ascending (groundZ, surface) levels so stacked floors
// (bridges, balconies) resolve correctly.
type SurfaceLevel = { z: number; surf: number }
type SurfaceCell = SurfaceLevel[]
type SurfacesDb = {
  names: string[]
  minX: number
  minY: number
  cols: number
  rows: number
  cellSize: number
  cells: Map<number, SurfaceCell>
}
let surfacesDb: SurfacesDb | null = null
let surfacesMap: string | null = null
let surfacesLoad: Promise<void> | null = null

/** Switch the ground-surface data when the replay map changes. The .bin.gz
 *  is fetched lazily; maps without a physics export simply keep the default
 *  (concrete) footstep soundevents. Returns the load promise so callers can
 *  re-render cues once real surface data lands (before that, resolveSurface
 *  returns null and every step falls back to the legacy concrete takes). */
export function setAudioMap(map: string | null): Promise<void> {
  if (surfacesMap === map) return surfacesLoad ?? Promise.resolve()
  surfacesMap = map
  surfacesDb = null
  surfacesLoad = (async () => {
    if (!map) return
    try {
      const res = await fetch(`/maps/${map}.surfaces.bin.gz`)
      if (!res.ok) return
      let buf = await res.arrayBuffer()
      if (new Uint8Array(buf, 0, 2)[0] === 0x1f) {
        buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
      }
      const view = new DataView(buf)
      const hlen = view.getUint32(4, true)
      const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hlen))) as {
        version: number; surfaces: string[]; cellSize: number; minX: number; minY: number; cols: number; rows: number
      }
      const cells = new Map<number, SurfaceCell>()
      let off = 8 + hlen
      const dv = new DataView(buf)
      while (off < buf.byteLength) {
        const key = dv.getUint16(off, true); off += 2
        const n = dv.getUint16(off, true); off += 2
        const lv: SurfaceCell = []
        for (let k = 0; k < n; k++, off += 4) {
          lv.push({ z: dv.getInt16(off, true), surf: dv.getUint16(off + 2, true) })
        }
        cells.set(key, lv)
      }
      surfacesDb = { names: header.surfaces, minX: header.minX, minY: header.minY, cols: header.cols, rows: header.rows, cellSize: header.cellSize, cells }
      audioLog(`[SURFACES] ${map}: ${cells.size} cells, ${header.surfaces.length} surfaces`)
    } catch (err) {
      audioLog(`[SURFACES] ${map}: unavailable (${err instanceof Error ? err.message : err})`)
    }
  })()
  return surfacesLoad
}

/** Highest walkable ground surface at or below (x, z) for feet at height z
 *  (CS2 space, z up). jump=true widens the upward tolerance so mid-air
 *  takeoff/landing cues still resolve to the surface being left/reached. */
function resolveSurface(x: number, y: number, z: number, jump = false): string | null {
  const db = surfacesDb
  if (!db) return null
  const i0 = Math.floor((x - db.minX) / db.cellSize)
  const j0 = Math.floor((y - db.minY) / db.cellSize)
  if (i0 < 0 || j0 < 0 || i0 >= db.cols || j0 >= db.rows) return null
  let best: SurfaceLevel | undefined
  for (let j = Math.max(0, j0 - 1); j < Math.min(db.rows, j0 + 2); j++) {
    for (let i = Math.max(0, i0 - 1); i < Math.min(db.cols, i0 + 2); i++) {
      const lv = db.cells.get(j * db.cols + i)
      if (!lv) continue
      for (const level of lv) {
        if (level.z <= z + (jump ? 72 : 20) && (!best || level.z > best.z)) best = level
      }
    }
  }
  if (!best || best.z < z - 40) return null
  return db.names[best.surf]
}

/** CS2 surface property at a world point (game units, z up) — shared with the
 *  FX layer so bullet-hole decals pick the surface-matched decal kit. Null
 *  when the surfaces heightfield is unavailable or the point is off-map. */
export function surfaceAtPoint(x: number, y: number, z: number): string | null {
  return resolveSurface(x, y, z)
}

/** Map a CS2 surface property (world_physics surface_prop / physics material)
 *  to the step soundevent middle segment (CT_<X>.StepLeft / Land_<X>). */
const SURFACE_STEP: Record<string, string> = {
  concrete: 'Concrete', default: 'Default', dirt: 'Dirt', grass: 'Grass', sand: 'Sand',
  snow: 'Snow', tile: 'Tile', wood: 'Wood', wood_solid: 'Wood_Solid', wood_plank: 'Wood',
  wood_panel: 'Wood_Panel', wood_crate: 'Wood_Crate', wood_basket: 'Wood_Basket',
  wood_dense: 'Wood_Solid', wood_furniture: 'Wood', wood_tree: 'Foliage',
  wood_ladder: 'Wood_Ladder', metal: 'SolidMetal', metalpanel: 'SolidMetal',
  metalvent: 'MetalVent', metal_barrel: 'MetalBarrel', metalvehicle: 'MetalVehicle',
  metal_sand_barrel: 'MetalBarrel', solidmetal: 'SolidMetal', chainlink: 'ChainLink',
  carpet: 'Carpet', cardboard: 'Cardboard', plaster: 'Default', rock: 'Default',
  boulder: 'Default', brick: 'Default', pottery: 'Default', computer: 'Default',
  glass: 'Glass', rubber: 'Rubber', upholstery: 'Carpet', mud: 'Mud', wet_sand: 'Sand',
  plastic: 'Default', plastic_box: 'Plastic_Box', no_decal: 'Default', clay: 'Dirt',
}
function surfaceStep(surface: string | null): string {
  if (!surface) return 'Default'
  return SURFACE_STEP[surface.toLowerCase()] ?? 'Default'
}

// Persistent audio diagnostics. Each line is appended to the Tauri run log
// (~/.local/state/cs2-demo-viewer/run.log) so a launch from Gear Lever leaves
// a trail of what the audio stack did and where it stopped.
let tauriLog: ((line: string) => void) | null = null
try {
  const mod = await import('@tauri-apps/api/core')
  tauriLog = (line: string) => {
    mod.invoke('audio_log', { line }).catch(() => {})
  }
} catch {
  tauriLog = null
}
function audioLog(line: string) {
  try { console.info('[demo-audio]', line) } catch { /* ignore */ }
  tauriLog?.(line)
}

const firearmSounds: Record<string, string[]> = {
  'AK-47': ['ak47/ak47_01.wav','ak47/ak47_02.wav','ak47/ak47_03.wav','ak47/ak47_04.wav'],
  'AUG': ['aug/aug_01.wav','aug/aug_02.wav','aug/aug_03.wav','aug/aug_04.wav'],
  'AWP': ['awp/awp_01.wav','awp/awp_02.wav'],
  'PP-Bizon': ['bizon/bizon_01.wav','bizon/bizon_02.wav'],
  'CZ75-Auto': ['cz75a/cz75_01.wav','cz75a/cz75_02.wav','cz75a/cz75_03.wav'],
  'Deagle': ['deagle/deagle_01.wav','deagle/deagle_02.wav'],
  'Dual Berettas': ['elite/elites_01.wav','elite/elites_02.wav','elite/elites_03.wav','elite/elites_04.wav'],
  'FAMAS': ['famas/famas_01.wav','famas/famas_02.wav','famas/famas_03.wav'],
  'Five-SeveN': ['fiveseven/fiveseven_01.wav'],
  'G3SG1': ['g3sg1/g3sg1_01.wav','g3sg1/g3sg1_02.wav','g3sg1/g3sg1_03.wav'],
  'Galil AR': ['galilar/galil_01.wav','galilar/galil_02.wav','galilar/galil_03.wav','galilar/galil_04.wav'],
  'Glock-18': ['glock18/glock_01.wav','glock18/glock_02.wav'],
  'P2000': ['hkp2000/hkp2000_01.wav','hkp2000/hkp2000_02.wav','hkp2000/hkp2000_03.wav'],
  'M249': ['m249/m249_01.wav','m249/m249_02.wav','m249/m249_03.wav'],
  'M4A4': ['m4a1/m4a1_01.wav','m4a1/m4a1_02.wav','m4a1/m4a1_03.wav','m4a1/m4a1_04.wav'],
  'M4A1-S': ['m4a1/m4a1_silencer_01.wav'],
  'MAC-10': ['mac10/mac10_01.wav','mac10/mac10_02.wav'],
  'MAG-7': ['mag7/mag7_01.wav','mag7/mag7_02.wav'],
  'MP5-SD': ['mp5/mp5_01.wav'],
  'MP7': ['mp7/mp7_01.wav','mp7/mp7_02.wav','mp7/mp7_03.wav','mp7/mp7_04.wav'],
  'MP9': ['mp9/mp9_01.wav','mp9/mp9_02.wav','mp9/mp9_03.wav','mp9/mp9_04.wav'],
  'Negev': ['negev/negev_01.wav','negev/negev_02.wav'],
  'Nova': ['nova/nova-1.wav'],
  'P250': ['p250/p250_01.wav'],
  'P90': ['p90/p90_01.wav','p90/p90_02.wav'],
  'R8 Revolver': ['revolver/revolver-1_01.wav'],
  'Sawed-Off': ['sawedoff/sawedoff-1.wav'],
  'SCAR-20': ['scar20/scar20_01.wav','scar20/scar20_02.wav','scar20/scar20_03.wav'],
  'SG 553': ['sg556/sg556_01.wav','sg556/sg556_02.wav','sg556/sg556_03.wav','sg556/sg556_04.wav'],
  'SSG 08': ['ssg08/ssg08_01.wav'],
  'Tec-9': ['tec9/tec9_02.wav'],
  'UMP-45': ['ump45/ump45_02.wav'],
  'USP-S': ['usp/usp_01.wav','usp/usp_02.wav','usp/usp_03.wav'],
  'XM1014': ['xm1014/xm1014-1.wav'],
  'Zeus x27': ['taser/taser_shoot.wav'],
}

const grenadeSounds: Record<string, { throw: string; detonate: string[] }> = {
  he: { throw:'hegrenade/grenade_throw.wav', detonate:['hegrenade/hegrenade_detonate_02.wav','hegrenade/hegrenade_detonate_03.wav'] },
  flash: { throw:'flashbang/grenade_throw.wav', detonate:['flashbang/flashbang_explode1.wav','flashbang/flashbang_explode2.wav'] },
  smoke: { throw:'smokegrenade/grenade_throw.wav', detonate:['smokegrenade/smoke_emit.wav'] },
  decoy: { throw:'decoy/grenade_throw.wav', detonate:[] },
  fire: { throw:'molotov/grenade_throw.wav', detonate:['molotov/molotov_detonate_1.wav','molotov/molotov_detonate_2.wav','molotov/molotov_detonate_3.wav'] },
}

export type DemoSoundCue = { t: number; sounds: string[]; position?: Point3; steamId?: string; kind: CueKind; local?: boolean | number; distant?: { sounds: string[]; gain: number }; gain?: number; pitch?: number; curve?: AnyCurve; vol?: number; crossfade?: [number, number]; /** Raw CS2 soundevent name — play() delegates to playSoundevent() so
   *  the authored volume/pitch/distance curve and child layers run 1:1. */
  soundevent?: string; /** Skip the MeshBVH wall-occlusion probe (detonation layers
   *  and timer stings). Authored distance curves still apply 1:1. */
  noOcclusion?: boolean; /** Deterministic variant seed (e.g. the shot's tick). */
  seed?: number }
/** Ground-truth playback overrides, transcribed from CS2's decompiled
 *  soundevent definitions (Vauff/cs2_dumps). gain multiplies the kind's base
 *  volume, pitch is the exact playback rate (beats the random shot-rate
 *  jitter), curve selects the soundevent's distance_volume_mapping_curve. */
export type DistanceCurve = 'linear1300' | 'c4plant' | 'c4arm' | 'c4disarm' | 'flat'
/** Inline distance curves (verbatim from a soundevent) are also accepted. */
export type AnyCurve = DistanceCurve | [number, number][]
export type DemoSoundCueGroundTruth = { gain?: number; pitch?: number; curve?: DistanceCurve }

/** Cue categories decide the base volume (the game mixes handling sounds quieter
 * than gunfire) and clip choice. */
export type CueKind = 'shot' | 'grenade' | 'footstep' | 'jump' | 'land' | 'equip' | 'reload' | 'pickup' | 'bomb'

/** distance_volume_mapping_curve copies, straight from the decompiled C4
 *  soundevents: [distance, gainScale] points, linear between, hold beyond
 *  the last point (the engine clamps the same way). */
const DISTANCE_CURVES: Record<DistanceCurve, [number, number][]> = {
  // C4.PlantSound/_10sec + B variants: linear from full at 0 to silence at 1300u.
  linear1300: [[0, 1], [1300, 0]],
  // c4.plant: flat to ~105u, 0.397 at 1089u, gone at 4100u.
  c4plant: [[0, 1], [105, 1], [1089, 0.397], [4100, 0]],
  // c4.initiate (arm click): flat to ~104u, gone at 1102u.
  c4arm: [[0, 1], [104, 1], [1102, 0]],
  // c4.disarmstart/finish: flat to 200u, 0.463 at 657u, gone at 2000u.
  c4disarm: [[0, 1], [200, 1], [657, 0.463], [2000, 0]],
  // c4.explode: full volume everywhere (the blast is map-wide).
  flat: [[0, 1], [1100, 1]],
}
function sampleDistanceCurve(curve: AnyCurve, distance: number): number {
  const pts = typeof curve === 'string' ? DISTANCE_CURVES[curve] : curve
  if (distance <= pts[0][0]) return pts[0][1]
  for (let i = 1; i < pts.length; i++) {
    if (distance <= pts[i][0]) {
      const [d0, v0] = pts[i - 1], [d1, v1] = pts[i]
      return v0 + (v1 - v0) * ((distance - d0) / (d1 - d0))
    }
  }
  return pts[pts.length - 1][1]
}

// Sound-tree-rooted path: SOUND_ROOTS resolves 'player/…' under /sounds/.
// The old '../player/…' form was rejected by serve_web_file's traversal
// check, so every legacy fallback footstep 404'd.
const FOOTSTEP_CLIPS = Array.from({ length: 17 }, (_, i) => `player/footsteps/concrete_ct_${String(i + 1).padStart(2, '0')}.wav`)
const SWITCH_CLIPS = ['auto_semiauto_switch_01.wav', 'auto_semiauto_switch_02.wav', 'auto_semiauto_switch_03.wav']

/** Draw/reload candidates per weapon sound folder; the loader tries them in
 * order (wav before mp3) and falls back to the shared switch foley. Filenames
 * mirror the exported CS2 asset tree, which is irregular per gun. */
const handlingClips: Record<string, { draw: string[]; reload: string[] }> = {
  // Keys are the parser's weapon labels (display names).
  'AK-47': { draw: ['ak47/ak47_draw.wav'], reload: ['ak47/ak47_boltpull.wav', 'ak47/ak47_clipout_01.wav'] },
  'AUG': { draw: ['aug/aug_draw.mp3'], reload: ['aug/aug_clipin_01.mp3', 'aug/aug_clipin.mp3'] },
  'AWP': { draw: ['awp/awp_draw.wav'], reload: ['awp/awp_clipin.mp3', 'awp/awp_boltback.wav'] },
  'PP-Bizon': { draw: [], reload: ['bizon/bizon_clipin.mp3'] },
  'CZ75-Auto': { draw: [], reload: ['cz75a/cz75_clipin_01.mp3'] },
  'Deagle': { draw: ['deagle/de_draw.wav'], reload: ['deagle/de_clipin.mp3'] },
  'Dual Berettas': { draw: ['elite/elite_draw.mp3'], reload: ['elite/elite_leftclipin.wav', 'elite/elites_clipin_07.mp3'] },
  'FAMAS': { draw: ['famas/famas_draw.wav'], reload: ['famas/famas_clipin.mp3'] },
  'Five-SeveN': { draw: ['fiveseven/fiveseven_draw.wav'], reload: ['fiveseven/fiveseven_clipin_02.mp3'] },
  'G3SG1': { draw: ['g3sg1/g3sg1_draw.mp3'], reload: ['g3sg1/g3sg1_clipin.mp3'] },
  'Galil AR': { draw: ['galilar/galil_draw.mp3'], reload: ['galilar/galil_clipin.wav'] },
  'Glock-18': { draw: ['glock18/glock_draw.wav'], reload: ['glock18/glock_clipin.wav'] },
  'P2000': { draw: [], reload: ['hkp2000/hkp2000_clipin.mp3'] },
  'M249': { draw: ['m249/m249_draw.wav'], reload: [] },
  'M4A4': { draw: ['m4a1/m4a1_draw.mp3'], reload: ['m4a1/m4a1_clipin.mp3', 'm4a1/m4a1_boltback.mp3'] },
  'M4A1-S': { draw: ['m4a1/m4a1_draw.mp3'], reload: ['m4a1/m4a1_clipin.mp3', 'm4a1/m4a1_boltback.mp3'] },
  'MAC-10': { draw: ['mac10/mac10_draw.wav'], reload: ['mac10/mac10_clipin.mp3'] },
  'MAG-7': { draw: ['mag7/mag7_draw.mp3'], reload: ['mag7/mag7_clipin.mp3'] },
  'MP5-SD': { draw: ['mp5/mp5_draw.wav'], reload: ['mp5/mp5_clipin.mp3'] },
  'MP7': { draw: ['mp7/mp7_draw.wav'], reload: ['mp7/mp7_clipin.mp3'] },
  'MP9': { draw: ['mp9/mp9_draw.wav'], reload: ['mp9/mp9_clipin.mp3'] },
  'Negev': { draw: ['negev/negev_draw.wav'], reload: [] },
  'Nova': { draw: ['nova/nova_draw.mp3'], reload: [] },
  'P250': { draw: ['p250/p250_draw.wav'], reload: ['p250/p250_clipin.mp3'] },
  'P90': { draw: ['p90/p90_draw.mp3'], reload: ['p90/p90_clipin.wav'] },
  'R8 Revolver': { draw: ['revolver/revolver_draw.wav'], reload: ['revolver/revolver_clipin.wav'] },
  'Sawed-Off': { draw: ['sawedoff/sawedoff_draw.wav'], reload: [] },
  'SCAR-20': { draw: ['scar20/scar20_draw.mp3'], reload: ['scar20/scar20_clipin.wav', 'scar20/scar20_clipin_01.mp3'] },
  'SG 553': { draw: ['sg556/sg556_draw.mp3'], reload: ['sg556/sg556_clipin.wav'] },
  'SSG 08': { draw: ['ssg08/ssg08_draw.mp3'], reload: ['ssg08/ssg08_clipin.mp3', 'ssg08/ssg08_boltback.mp3'] },
  'Tec-9': { draw: ['tec9/tec9_draw.mp3'], reload: ['tec9/tec9_clipin.mp3'] },
  'UMP-45': { draw: ['ump45/ump45_draw.mp3'], reload: ['ump45/ump45_clipin.mp3'] },
  'USP-S': { draw: ['usp/usp_draw.wav'], reload: ['usp/usp_clipin_02.mp3'] },
  'XM1014': { draw: ['xm1014/xm1014_draw.mp3'], reload: [] },
  'Zeus x27': { draw: ['taser/taser_draw.wav'], reload: [] },
  'Faca': { draw: ['knife/knife_draw_med_clean_01.mp3', 'knife/knife_draw_med_clean_02.mp3', 'knife/knife_draw_med_clean_03.mp3', 'knife/knife_deploy1.wav'], reload: [] },
  'HE': { draw: ['hegrenade/he_draw.wav'], reload: [] },
  'Flash': { draw: ['flashbang/flashbang_draw.wav'], reload: [] },
  'Smoke': { draw: ['smokegrenade/smokegrenade_draw.wav'], reload: [] },
  'Molotov': { draw: ['molotov/molotov_draw.wav'], reload: [] },
  'Decoy': { draw: ['decoy/decoy_draw.wav'], reload: [] },
  'C4': { draw: ['c4/c4_draw.wav'], reload: [] },
}

function handlingSounds(kind: CueKind, weapon: string | undefined): string[] {
  const key = weapon ? Object.keys(handlingClips).find(k => k.toLowerCase() === weapon.toLowerCase()) : undefined
  const own = key ? handlingClips[key][kind === 'reload' ? 'reload' : 'draw'].filter(Boolean) : []
  const list = own.length ? own : SWITCH_CLIPS
  return list.length ? list : SWITCH_CLIPS
}

/** Silenced vs unsilenced shot sets, keyed by the raw event item name. CS2
 * reports "weapon_usp_silencer"/"weapon_m4a1_silencer" for the silenced
 * shots; the bare "weapon_usp"/"weapon_m4a1" item names are the unsilenced
 * shots. When the raw name is missing, fall back to the main table. */
const SILENCER_SHOTS: Record<string, { unsilencedRaw: string; silenced: string[]; unsilenced: string[] }> = {
  'USP-S': {
    unsilencedRaw: 'weapon_usp',
    silenced: ['usp/usp_01.wav', 'usp/usp_02.wav', 'usp/usp_03.wav'],
    unsilenced: ['usp/usp_unsilenced_01.wav', 'usp/usp_unsilenced_02.wav', 'usp/usp_unsilenced_03.wav'],
  },
  'M4A1-S': {
    unsilencedRaw: 'weapon_m4a1',
    silenced: ['m4a1/m4a1_silencer_01.wav'],
    unsilenced: ['m4a1/m4a1_us_01.wav', 'm4a1/m4a1_us_02.wav', 'm4a1/m4a1_us_03.wav', 'm4a1/m4a1_us_04.wav'],
  },
}

/** Weapon label -> fire soundevent (verbatim from the decompiled
 *  weapons.vdata WEAPON_SOUND_* table, mirrored in soundevents.json's
 *  weapons index; knives never fire and are excluded). */
const WEAPON_SOUNDEVENTS: Record<string, { single: string; silenced?: string }> = {
  'USP-S': { single: 'Weapon_USP.Single', silenced: 'Weapon_USP.SilencedShot' },
  'AK-47': { single: 'Weapon_AK47.Single' },
  'AUG': { single: 'Weapon_AUG.Single' },
  'AWP': { single: 'Weapon_AWP.Single' },
  'PP-Bizon': { single: 'Weapon_bizon.Single' },
  'CZ75-Auto': { single: 'Weapon_CZ75A.Single' },
  'Deagle': { single: 'Weapon_DEagle.Single' },
  'Dual Berettas': { single: 'Weapon_Elite.Single' },
  'FAMAS': { single: 'Weapon_FAMAS.Single' },
  'Five-SeveN': { single: 'Weapon_FiveSeven.Single' },
  'G3SG1': { single: 'Weapon_G3SG1.Single' },
  'Galil AR': { single: 'Weapon_GalilAR.Single' },
  'Glock-18': { single: 'Weapon_Glock.Single' },
  'P2000': { single: 'Weapon_hkp2000.Single' },
  'M249': { single: 'Weapon_M249.Single' },
  'M4A1-S': { single: 'Weapon_M4A1.Single', silenced: 'Weapon_M4A1.Silenced' },
  'M4A4': { single: 'Weapon_M4A4.Single' },
  'MAC-10': { single: 'Weapon_MAC10.Single' },
  'MAG-7': { single: 'Weapon_Mag7.Single' },
  'MP5-SD': { single: 'Weapon_MP5.Single' },
  'MP7': { single: 'Weapon_MP7.Single' },
  'MP9': { single: 'Weapon_MP9.Single' },
  'Negev': { single: 'Weapon_Negev.Single' },
  'Nova': { single: 'Weapon_Nova.Single' },
  'P250': { single: 'Weapon_P250.Single' },
  'P90': { single: 'Weapon_P90.Single' },
  'R8 Revolver': { single: 'Weapon_Revolver.Single' },
  'Sawed-Off': { single: 'Weapon_Sawedoff.Single' },
  'SCAR-20': { single: 'Weapon_scar20.Single' },
  'SG 553': { single: 'Weapon_SG556.Single' },
  'SSG 08': { single: 'Weapon_SSG08.Single' },
  'Tec-9': { single: 'Weapon_tec9.Single' },
  'UMP-45': { single: 'Weapon_UMP45.Single' },
  'XM1014': { single: 'Weapon_XM1014.Single' },
  'Zeus x27': { single: 'Weapon_Taser.Single' },
}

/** Fire soundevent for a shot: the silenced SPECIAL1 when the raw item
 *  carries/is a silencer, the loud SINGLE for the bare unsilenced raw item
 *  ('weapon_usp' / 'weapon_m4a1'), otherwise the weapon's spawn default
 *  (USP-S/M4A1-S deploy with the silencer attached). */
export function weaponSoundevent(weapon: string | undefined, rawItem?: string): string | undefined {
  if (!weapon) return undefined
  const def = WEAPON_SOUNDEVENTS[weapon]
  if (!def) return undefined
  const silencer = SILENCER_SHOTS[weapon]
  if (silencer) {
    if (!rawItem || rawItem.includes('silencer')) return def.silenced ?? def.single
    if (rawItem === silencer.unsilencedRaw) return def.single
  }
  return def.single
}

/** Kill feedback, straight from the game's feedback soundevents: the
 *  helmet DINK (layered armor dink + flesh) for the involved players or the
 *  onlooker headshot mix, the body-kill flesh/kevlar thud, plus the death
 *  grunt at the victim position. */
export function killSoundCue(t: number, headshot: boolean, position: Point3, local?: boolean, steamId?: string): DemoSoundCue[] {
  const impact = headshot
    ? (local ? 'Player.DeathHeadShotArmor.AttackerFeedback' : 'Player.DeathHeadShot.Onlooker')
    : (local ? 'Player.DeathBody.AttackerFeedback' : 'Player.DeathBody.Onlooker')
  return [
    { t, sounds: [], position, steamId, kind: 'shot', local: local ? true : undefined, soundevent: impact },
    { t, sounds: [], position, steamId, kind: 'shot', soundevent: 'Player.Death' },
  ]
}

/** Per-weapon shot ground truth, transcribed verbatim from the user's
 *  decompiled CS2 soundevent tables
 *  (cs2_files_export/soundevents/game_sounds_weapons.vsndevts; extract in
 *  Docs/cs2_soundevents_weapons_extract.json). volume/pitch/curve are the
 *  soundevent's own numbers; files are the soundevent's vsnd list filtered
 *  to clips present in assets/sounds/weapons/. gunSoundCue prefers this
 *  table over firearmSounds and skips the generic audibility model. */
const SHOT_GROUND_TRUTH: Record<string, { volume: number; pitch?: number; curve: [number, number][]; files?: string[]; unsilenced?: { volume: number; pitch?: number; curve: [number, number][]; files: string[] } }> = {
  'AK-47': { volume: 1.1, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.014706]], files: ['ak47/ak47_02.wav', 'ak47/ak47_01.wav', 'ak47/ak47_04.wav'] },
  'AUG': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.014706]], files: ['aug/aug_01.wav', 'aug/aug_02.wav', 'aug/aug_03.wav', 'aug/aug_04.wav'] },
  'AWP': { volume: 1.0, curve: [[175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2800.0, 0.047794]], files: ['awp/awp_01.wav', 'awp/awp_02.wav'] },
  'PP-Bizon': { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['bizon/bizon_01.wav', 'bizon/bizon_02.wav'] },
  'CZ75-Auto': { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.011029]], files: ['cz75a/cz75_01.wav', 'cz75a/cz75_02.wav', 'cz75a/cz75_03.wav'] },
  'Deagle': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.014706]], files: ['deagle/deagle_01.wav', 'deagle/deagle_02.wav'] },
  'Dual Berettas': { volume: 1.0, pitch: 1.1, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.022059]], files: ['elite/elites_01.wav', 'elite/elites_02.wav', 'elite/elites_03.wav', 'elite/elites_04.wav'] },
  'FAMAS': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.033088]], files: ['famas/famas_01.wav', 'famas/famas_02.wav', 'famas/famas_03.wav'] },
  'Five-SeveN': { volume: 1.0, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.011029]], files: ['fiveseven/fiveseven_01.wav'] },
  'G3SG1': { volume: 1.0, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.011029]], files: ['g3sg1/g3sg1_01.wav', 'g3sg1/g3sg1_02.wav', 'g3sg1/g3sg1_03.wav'] },
  'Galil AR': { volume: 1.0, pitch: 1.1, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.022059]], files: ['galilar/galil_01.wav'] },
  'Glock-18': { volume: 1.0, pitch: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['glock18/glock_02.wav'] },
  'P2000': { volume: 1.0, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.022059]], files: ['hkp2000/hkp2000_01.wav', 'hkp2000/hkp2000_02.wav', 'hkp2000/hkp2000_03.wav'] },
  'M249': { volume: 1.7, curve: [[25.0, 0.8], [30.0, 0.8], [175.714279, 0.8], [1157.142822, 0.290441], [2500.0, 0.011029]], files: ['m249/m249_01.wav', 'm249/m249_02.wav', 'm249/m249_03.wav'] },
  'M4A4': { volume: 1.0, pitch: 1.2, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.018382]], files: ['m4a1/m4a1_01.wav', 'm4a1/m4a1_02.wav'] },
  'M4A1-S': { volume: 0.8, curve: [[25.0, 0.7], [30.0, 1.0], [164.0, 1.0], [428.0, 0.618557], [804.0, 0.226804], [1300.0, 0.05], [1400.0, 0.0]], files: ['m4a1/m4a1_silencer_01.wav'], unsilenced: { volume: 1.0, pitch: 1.1, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.018382]], files: ['m4a1/m4a1_01.wav', 'm4a1/m4a1_02.wav', 'm4a1/m4a1_03.wav', 'm4a1/m4a1_04.wav'] } },
  'MAC-10': { volume: 0.65, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['mac10/mac10_01.wav', 'mac10/mac10_02.wav'] },
  'MAG-7': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['mag7/mag7_01.wav', 'mag7/mag7_02.wav'] },
  'MP5-SD': { volume: 1.0, curve: [[25.0, 0.8], [30.0, 1.0], [164.0, 1.0], [428.0, 0.618557], [804.0, 0.226804], [1300.0, 0.05], [1400.0, 0.0]], files: ['mp5/mp5_01.wav'] },
  'MP7': { volume: 1.0, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.022059]], files: ['mp7/mp7_01.wav', 'mp7/mp7_02.wav', 'mp7/mp7_03.wav'] },
  'MP9': { volume: 0.75, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.018382]], files: ['mp9/mp9_01.wav', 'mp9/mp9_02.wav', 'mp9/mp9_03.wav', 'mp9/mp9_04.wav'] },
  'Negev': { volume: 1.0, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['negev/negev_01.wav', 'negev/negev_02.wav'] },
  'Nova': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1178.571411, 0.3125], [2150.0, 0.011029]], files: ['nova/nova-1.wav'] },
  'P250': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['p250/p250_01.wav'] },
  'P90': { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['p90/p90_01.wav', 'p90/p90_02.wav'] },
  'R8 Revolver': { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.018382]], files: ['revolver/revolver-1_01.wav'] },
  'Sawed-Off': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['sawedoff/sawedoff-1.wav'] },
  'SCAR-20': { volume: 1.0, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.014706]], files: ['scar20/scar20_01.wav', 'scar20/scar20_02.wav', 'scar20/scar20_03.wav'] },
  'SG 553': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.025735]], files: ['sg556/sg556_01.wav', 'sg556/sg556_02.wav', 'sg556/sg556_03.wav', 'sg556/sg556_04.wav'] },
  'SSG 08': { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [578.571411, 0.764706], [1342.857178, 0.389706], [2500.0, 0.033088]], files: ['ssg08/ssg08_01.wav'] },
  'Tec-9': { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.022059]], files: ['tec9/tec9_02.wav'] },
  'UMP-45': { volume: 0.9, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['ump45/ump45_02.wav'] },
  'USP-S': { volume: 0.6, curve: [[25.0, 0.8], [30.0, 1.0], [164.0, 1.0], [428.0, 0.618557], [804.0, 0.226804], [1300.0, 0.05], [1400.0, 0.0]], files: ['usp/usp_01.wav', 'usp/usp_02.wav', 'usp/usp_03.wav'], unsilenced: { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['usp/usp_unsilenced_01.wav', 'usp/usp_unsilenced_02.wav', 'usp/usp_unsilenced_03.wav'] } },
  'XM1014': { volume: 0.8, curve: [[25.0, 0.8], [30.0, 1.0], [175.714279, 1.0], [440.0, 0.735294], [1288.0, 0.330882], [2500.0, 0.0]], files: ['xm1014/xm1014-1.wav'] },
  'Zeus x27': { volume: 0.35, curve: [[175.714279, 1.0], [847.714294, 0.261029], [2420.285645, 0.0]], files: ['taser/taser_shoot.wav'] },
}

export function gunSoundCue(t: number, weapon: string | undefined, position: Point3, steamId?: string, rawItem?: string): DemoSoundCue | undefined {
  let sounds: string[] | undefined
  const silencer = weapon ? SILENCER_SHOTS[weapon] : undefined
  if (silencer && rawItem) {
    // Match on the raw item: '..._silencer' = silenced take, the bare
    // unsilencedRaw item = loud take, anything else falls back to the label.
    if (rawItem.includes('silencer')) sounds = silencer.silenced
    else if (rawItem === silencer.unsilencedRaw) sounds = silencer.unsilenced
  }
  if (!sounds) sounds = weapon ? firearmSounds[weapon] : undefined
  if (!sounds?.length) return undefined
  // Ground truth from the decompiled soundevents: exact volume, pitch,
  // distance curve and the game's own variant list.
  const gt: { volume: number; pitch?: number; curve: [number, number][]; files?: string[]; unsilenced?: { volume: number; pitch?: number; curve: [number, number][]; files: string[] } } | undefined = weapon ? SHOT_GROUND_TRUTH[weapon] : undefined
  let gtUnsilenced: { volume: number; pitch?: number; curve: [number, number][]; files: string[] } | undefined
  if (gt && silencer && gt.unsilenced && rawItem && rawItem === silencer.unsilencedRaw) gtUnsilenced = gt.unsilenced
  const gtUse: { volume: number; pitch?: number; curve: [number, number][]; files?: string[] } | undefined = gtUnsilenced ?? gt
  // The game crossfades gunfire between the close crack layer and a separate
  // distant echo layer as the shooter gets farther away. The distant exports
  // are quieter recordings, so each carries a gain compensation measured from
  // the files (close RMS vs distant RMS).
  const distant = weapon ? DISTANT_SHOTS[weapon] : undefined
  if (gtUse) {
    return { t, sounds: gtUse.files ?? sounds, position, steamId, kind: 'shot' as const, vol: gtUse.volume, pitch: gtUse.pitch, curve: gtUse.curve, distant, crossfade: [800, 1600] as [number, number] }
  }
  return distant ? { t, sounds, position, steamId, kind: 'shot', distant } : { t, sounds, position, steamId, kind: 'shot' }
}

/** Reload sequences: ordered stages (clip file + offset from the reload
 * event), mirroring the game's mag-out -> mag-in -> bolt choreography.
 * Weapons without an entry fall back to the single reload clip table. */
const RELOAD_SEQUENCES: Record<string, { file: string; at: number }[]> = {
  // Explicit, per-user spec with demo-measured ammo-counter refill anchors
  // (mir.dem: Deagle 0.88s, Glock 0.97s, M4 1.45s).
  'AK-47': [
    { file: 'ak47/ak47_clipout_01.wav', at: 0 },
    { file: 'ak47/ak47_addammo_02.wav', at: 1.2 },
    { file: 'ak47/ak47_boltpull_04.wav', at: 2.0 },
  ],
  'USP-S': [
    { file: 'usp/usp_clipout_01.mp3', at: 0 },
    { file: 'usp/usp_clipin_02.mp3', at: 1.2 },
  ],
  'Glock-18': [
    { file: 'glock18/glock_clipout.wav', at: 0 },
    { file: 'glock18/glock_clipin.wav', at: 0.95 },
  ],
  'M4A1-S': [
    { file: 'm4a1/m4a1_clipout.mp3', at: 0 },
    { file: 'm4a1/m4a1_clipin.mp3', at: 1.4 },
    { file: 'm4a1/m4a1_silencer_boltback.wav', at: 1.8 },
    { file: 'm4a1/m4a1_silencer_boltforward.wav', at: 2.1 },
  ],
  'M4A4': [
    { file: 'm4a1/m4a1_clipout.mp3', at: 0 },
    { file: 'm4a1/m4a1_clipin.mp3', at: 1.4 },
    { file: 'm4a1/m4a1_boltback.mp3', at: 1.8 },
    { file: 'm4a1/m4a1_boltforward.mp3', at: 2.1 },
  ],
  'Deagle': [
    { file: 'deagle/de_clipout.wav', at: 0 },
    { file: 'deagle/de_clipin.mp3', at: 0.85 },
    { file: 'deagle/de_slideback.wav', at: 1.4 },
    { file: 'deagle/de_slideforward.wav', at: 1.7 },
  ],
  'AUG': [
    { file: 'aug/aug_clipout.mp3', at: 0.0 },
    { file: 'aug/aug_clipin.mp3', at: 0.9 },
    { file: 'aug/aug_boltpull.mp3', at: 1.7 },
  ],
  'AWP': [
    { file: 'awp/awp_clipout.mp3', at: 0.0 },
    { file: 'awp/awp_clipin.mp3', at: 0.9 },
    { file: 'awp/awp_boltback.wav', at: 1.6 },
    { file: 'awp/awp_boltforward.wav', at: 1.95 },
  ],
  'Dual Berettas': [
    { file: 'elite/elite_clipout.wav', at: 0.0 },
    { file: 'elite/elite_leftclipin.wav', at: 0.9 },
    { file: 'elite/elite_rightclipin.wav', at: 1.15 },
  ],
  'FAMAS': [
    { file: 'famas/famas_clipout.wav', at: 0.0 },
    { file: 'famas/famas_clipin.mp3', at: 0.9 },
    { file: 'famas/famas_boltback.wav', at: 1.6 },
    { file: 'famas/famas_boltforward.wav', at: 1.95 },
  ],
  'Five-SeveN': [
    { file: 'fiveseven/fiveseven_clipout.wav', at: 0.0 },
    { file: 'fiveseven/fiveseven_clipin.mp3', at: 0.9 },
  ],
  'G3SG1': [
    { file: 'g3sg1/g3sg1_clipout.mp3', at: 0.0 },
    { file: 'g3sg1/g3sg1_clipin.mp3', at: 0.9 },
  ],
  'Galil AR': [
    { file: 'galilar/galil_clipout.mp3', at: 0.0 },
    { file: 'galilar/galil_clipin.wav', at: 0.9 },
    { file: 'galilar/galil_boltback.wav', at: 1.6 },
    { file: 'galilar/galil_boltforward.wav', at: 1.95 },
  ],
  'MAC-10': [
    { file: 'mac10/mac10_clipout.wav', at: 0.0 },
    { file: 'mac10/mac10_clipin.mp3', at: 0.9 },
    { file: 'mac10/mac10_boltback.wav', at: 1.6 },
    { file: 'mac10/mac10_boltforward.wav', at: 1.95 },
  ],
  'MAG-7': [
    { file: 'mag7/mag7_clipout.wav', at: 0.0 },
    { file: 'mag7/mag7_clipin.mp3', at: 0.9 },
  ],
  'MP5-SD': [
    { file: 'mp5/mp5_clipout.mp3', at: 0.0 },
    { file: 'mp5/mp5_clipin.mp3', at: 0.9 },
  ],
  'MP7': [
    { file: 'mp7/mp7_clipout.wav', at: 0.0 },
    { file: 'mp7/mp7_clipin.mp3', at: 0.9 },
  ],
  'MP9': [
    { file: 'mp9/mp9_clipout.mp3', at: 0.0 },
    { file: 'mp9/mp9_clipin.mp3', at: 0.9 },
    { file: 'mp9/mp9_boltback.wav', at: 1.6 },
    { file: 'mp9/mp9_boltforward.wav', at: 1.95 },
  ],
  'P2000': [
    { file: 'hkp2000/hkp2000_clipout.wav', at: 0.0 },
    { file: 'hkp2000/hkp2000_clipin.mp3', at: 0.9 },
  ],
  'P250': [
    { file: 'p250/p250_clipout.wav', at: 0.0 },
    { file: 'p250/p250_clipin.mp3', at: 0.9 },
  ],
  'P90': [
    { file: 'p90/p90_clipout.wav', at: 0.0 },
    { file: 'p90/p90_clipin.wav', at: 0.9 },
    { file: 'p90/p90_boltback.wav', at: 1.6 },
    { file: 'p90/p90_boltforward.wav', at: 1.95 },
  ],
  'PP-Bizon': [
    { file: 'bizon/bizon_clipout.wav', at: 0.0 },
    { file: 'bizon/bizon_clipin.mp3', at: 0.9 },
    { file: 'bizon/bizon_boltback.wav', at: 1.6 },
    { file: 'bizon/bizon_boltforward.wav', at: 1.95 },
  ],
  'R8 Revolver': [
    { file: 'revolver/revolver_clipout.wav', at: 0.0 },
    { file: 'revolver/revolver_clipin.wav', at: 0.9 },
  ],
  'SCAR-20': [
    { file: 'scar20/scar20_clipout.mp3', at: 0.0 },
    { file: 'scar20/scar20_clipin.wav', at: 0.9 },
    { file: 'scar20/scar20_boltback.mp3', at: 1.6 },
    { file: 'scar20/scar20_boltforward.mp3', at: 1.95 },
  ],
  'SG 553': [
    { file: 'sg556/sg556_clipout.mp3', at: 0.0 },
    { file: 'sg556/sg556_clipin.wav', at: 0.9 },
    { file: 'sg556/sg556_boltback.mp3', at: 1.6 },
    { file: 'sg556/sg556_boltforward.wav', at: 1.95 },
  ],
  'SSG 08': [
    { file: 'ssg08/ssg08_clipout.mp3', at: 0.0 },
    { file: 'ssg08/ssg08_clipin.mp3', at: 0.9 },
    { file: 'ssg08/ssg08_boltback.mp3', at: 1.6 },
    { file: 'ssg08/ssg08_boltforward.mp3', at: 1.95 },
  ],
  'Tec-9': [
    { file: 'tec9/tec9_clipout.wav', at: 0.0 },
    { file: 'tec9/tec9_clipin.mp3', at: 0.9 },
    { file: 'tec9/tec9_boltpull.wav', at: 1.7 },
  ],
  'UMP-45': [
    { file: 'ump45/ump45_clipout.wav', at: 0.0 },
    { file: 'ump45/ump45_clipin.mp3', at: 0.9 },
    { file: 'ump45/ump45_boltback.wav', at: 1.6 },
    { file: 'ump45/ump45_boltforward.wav', at: 1.95 },
  ],
}

/** Draw sequences: the game's switch/draw sounds are foley + a mechanical
 * follow-up (e.g. charging handle) rather than one clip. */
const DRAW_SEQUENCES: Record<string, { file: string; at: number }[]> = {
  'AK-47': [
    { file: 'ak47/ak47_draw.wav', at: 0 },
    { file: 'ak47/ak47_boltpull.wav', at: 0.4 },
  ],
  'USP-S': [
    { file: 'usp/usp_draw.wav', at: 0 },
    { file: 'usp/usp_slideback_01.mp3', at: 0.3 },
    { file: 'usp/usp_sliderelease_01.mp3', at: 0.5 },
  ],
  'Glock-18': [
    { file: 'glock18/glock_draw.wav', at: 0 },
    { file: 'glock18/glock_slideback.wav', at: 0.35 },
    { file: 'glock18/glock_sliderelease.wav', at: 0.55 },
  ],
  'M4A1-S': [
    { file: 'm4a1/m4a1_draw.mp3', at: 0 },
    { file: 'm4a1/m4a1_silencer_boltback.wav', at: 0.45 },
    { file: 'm4a1/m4a1_silencer_boltforward.wav', at: 0.75 },
  ],
  'M4A4': [
    { file: 'm4a1/m4a1_draw.mp3', at: 0 },
    { file: 'm4a1/m4a1_boltback.mp3', at: 0.45 },
    { file: 'm4a1/m4a1_boltforward.mp3', at: 0.75 },
  ],
  'Deagle': [
    { file: 'deagle/de_draw.wav', at: 0 },
    { file: 'deagle/de_slideback.wav', at: 0.35 },
    { file: 'deagle/de_slideforward.wav', at: 0.6 },
  ],
  'AUG': [
    { file: 'aug/aug_draw.mp3', at: 0.0 },
    { file: 'aug/aug_boltpull.mp3', at: 0.4 },
  ],
  'AWP': [
    { file: 'awp/awp_draw.wav', at: 0.0 },
    { file: 'awp/awp_boltback.wav', at: 0.4 },
    { file: 'awp/awp_boltforward.wav', at: 0.7 },
  ],
  'FAMAS': [
    { file: 'famas/famas_draw.wav', at: 0.0 },
    { file: 'famas/famas_boltback.wav', at: 0.4 },
    { file: 'famas/famas_boltforward.wav', at: 0.7 },
  ],
  'Five-SeveN': [
    { file: 'fiveseven/fiveseven_draw.wav', at: 0.0 },
    { file: 'fiveseven/fiveseven_slideback.wav', at: 0.35 },
    { file: 'fiveseven/fiveseven_sliderelease.mp3', at: 0.55 },
  ],
  'Galil AR': [
    { file: 'galilar/galil_draw.mp3', at: 0.0 },
    { file: 'galilar/galil_boltback.wav', at: 0.4 },
    { file: 'galilar/galil_boltforward.wav', at: 0.7 },
  ],
  'MAC-10': [
    { file: 'mac10/mac10_draw.wav', at: 0.0 },
    { file: 'mac10/mac10_boltback.wav', at: 0.4 },
    { file: 'mac10/mac10_boltforward.wav', at: 0.7 },
  ],
  'MP9': [
    { file: 'mp9/mp9_draw.wav', at: 0.0 },
    { file: 'mp9/mp9_boltback.wav', at: 0.4 },
    { file: 'mp9/mp9_boltforward.wav', at: 0.7 },
  ],
  'P2000': [
    { file: 'hkp2000/hkp2000_draw.wav', at: 0.0 },
    { file: 'hkp2000/hkp2000_slideback.wav', at: 0.35 },
    { file: 'hkp2000/hkp2000_sliderelease.wav', at: 0.55 },
  ],
  'P250': [
    { file: 'p250/p250_draw.wav', at: 0.0 },
    { file: 'p250/p250_slideback.wav', at: 0.35 },
    { file: 'p250/p250_sliderelease.wav', at: 0.55 },
  ],
  'P90': [
    { file: 'p90/p90_draw.mp3', at: 0.0 },
    { file: 'p90/p90_boltback.wav', at: 0.4 },
    { file: 'p90/p90_boltforward.wav', at: 0.7 },
  ],
  'PP-Bizon': [
    { file: 'bizon/bizon_draw.wav', at: 0.0 },
    { file: 'bizon/bizon_boltback.wav', at: 0.4 },
    { file: 'bizon/bizon_boltforward.wav', at: 0.7 },
  ],
  'SCAR-20': [
    { file: 'scar20/scar20_draw.mp3', at: 0.0 },
    { file: 'scar20/scar20_boltback.mp3', at: 0.4 },
    { file: 'scar20/scar20_boltforward.mp3', at: 0.7 },
  ],
  'SG 553': [
    { file: 'sg556/sg556_draw.mp3', at: 0.0 },
    { file: 'sg556/sg556_boltback.mp3', at: 0.4 },
    { file: 'sg556/sg556_boltforward.wav', at: 0.7 },
  ],
  'SSG 08': [
    { file: 'ssg08/ssg08_draw.mp3', at: 0.0 },
    { file: 'ssg08/ssg08_boltback.mp3', at: 0.4 },
    { file: 'ssg08/ssg08_boltforward.mp3', at: 0.7 },
  ],
  'Tec-9': [
    { file: 'tec9/tec9_draw.mp3', at: 0.0 },
    { file: 'tec9/tec9_boltpull.wav', at: 0.4 },
  ],
  'UMP-45': [
    { file: 'ump45/ump45_draw.mp3', at: 0.0 },
    { file: 'ump45/ump45_boltback.wav', at: 0.4 },
    { file: 'ump45/ump45_boltforward.wav', at: 0.7 },
  ],
}

/** Build the equip/reload cue stages for a weapon. Returns one cue per stage;
 * weapons without a sequence table entry fall back to the single clip tables. */
export function handlingCues(t: number, kind: 'equip' | 'reload' | 'pickup', weapon: string | undefined, steamId?: string, position?: Point3, local?: boolean | number): DemoSoundCue[] {
  // Every knife label plays the knife draw sound; the parser now reports
  // the per-knife names (Butterfly Knife, Karambit, …) instead of 'Faca'.
  if (weapon && KNIFE_SOUND_LABELS.has(weapon)) weapon = 'Faca'
  const stages = kind === 'reload'
    ? weapon ? RELOAD_SEQUENCES[weapon] : undefined
    : kind === 'equip'
      ? weapon ? DRAW_SEQUENCES[weapon] : undefined
      : undefined
  if (stages?.length) {
    return stages.map(stage => ({ t: t + stage.at, sounds: [stage.file], steamId, position: local ? undefined : position, local, kind, soundevent: handlingSoundevent(kind, weapon, stage.file) }))
  }
  return [handlingCue(t, kind, weapon, steamId, position, local)]
}

/** Remote handling foley through the real soundevents: the weapon's internal
 *  name (from the fire table) + the stage inferred from the legacy clip's
 *  file name (ak47_clipout_01.wav -> Weapon_AK47.Clipout). Knives and
 *  untabled weapons stay legacy. play() falls back to the legacy clip when
 *  the manifest misses the event, so partial tables stay audible. */
function handlingSoundevent(kind: 'equip' | 'reload' | 'pickup', weapon: string | undefined, file: string): string | undefined {
  if (kind === 'pickup') return undefined
  const internal = weapon ? WEAPON_SOUNDEVENTS[weapon]?.single.split('.')[0] : undefined
  if (!internal) return undefined
  let stage: string | undefined
  if (kind === 'equip') stage = 'Draw'
  else {
    const base = file.split('/').pop()!.toLowerCase()
    if (base.includes('clipout')) stage = 'Clipout'
    else if (base.includes('clipin')) stage = 'Clipin'
    else if (base.includes('addammo')) stage = 'AddAmmo'
    else if (base.includes('boltpull')) stage = 'BoltPull'
    else if (base.includes('boltback')) stage = 'BoltBack'
    else if (base.includes('boltforward')) stage = 'BoltForward'
    else if (base.includes('slideback')) stage = 'Slideback'
    else if (base.includes('slideforward')) stage = 'Slideforward'
    else if (base.includes('sliderelease')) stage = 'Sliderelease'
  }
  return stage ? `${internal}.${stage}` : undefined
}

/** Distant echo layer per weapon: files + measured gain compensation (the
 * distant recordings are several dB quieter than the close shots in the
 * export, so they need boosting to sit at the same mix level). */
const DISTANT_SHOTS: Record<string, { sounds: string[]; gain: number }> = {
  'AK-47': { sounds: ['ak47/ak47_distant.wav'], gain: 3.2 },
  'AUG': { sounds: ['aug/aug_distant.wav'], gain: 2.8 },
  'AWP': { sounds: ['awp/awp_distant.wav'], gain: 1.4 },
  'PP-Bizon': { sounds: ['bizon/bizon-1-distant.wav'], gain: 3.0 },
  'CZ75-Auto': { sounds: ['cz75a/cz75a-1-distant.wav'], gain: 1.4 },
  'Deagle': { sounds: ['deagle/deagle-1-distant.wav'], gain: 3.0 },
  'Dual Berettas': { sounds: ['elite/elite-1-distant.wav'], gain: 1.5 },
  'FAMAS': { sounds: ['famas/famas_distant_01.wav'], gain: 2.4 },
  'Five-SeveN': { sounds: ['fiveseven/fiveseven-1-distant.wav'], gain: 3.5 },
  'G3SG1': { sounds: ['g3sg1/g3sg1_distant_01.wav','g3sg1/g3sg1_distant_02.wav','g3sg1/g3sg1_distant_03.wav'], gain: 2.7 },
  'Galil AR': { sounds: ['galilar/galil_distant.wav'], gain: 1.9 },
  'Glock-18': { sounds: ['glock18/glock18-1-distant.wav'], gain: 1.35 },
  'P2000': { sounds: ['hkp2000/hkp2000-1-distant.wav'], gain: 3.3 },
  'M249': { sounds: ['m249/m249-1-distant.wav'], gain: 2.6 },
  'M4A4': { sounds: ['m4a1/m4a1_distant_01.wav'], gain: 3.35 },
  'M4A1-S': { sounds: ['m4a1/m4a1_silencer_01.wav'], gain: 1.2 },
  'MAC-10': { sounds: ['mac10/mac10-1-distant.wav'], gain: 2.9 },
  'MAG-7': { sounds: ['mag7/mag7_distant_01.wav','mag7/mag7_distant_02.wav'], gain: 2.7 },
  'MP7': { sounds: ['mp7/mp7-1-distant.wav'], gain: 1.3 },
  'MP9': { sounds: ['mp9/mp9-1-distant.wav'], gain: 2.7 },
  'Negev': { sounds: ['negev/negev-1-distant.wav'], gain: 1.05 },
  'Nova': { sounds: ['nova/nova-1-distant.wav'], gain: 2.55 },
  'P250': { sounds: ['p250/p250_distant_01.wav'], gain: 2.0 },
  'P90': { sounds: ['p90/p90-1-distant.wav'], gain: 2.45 },
  'R8 Revolver': { sounds: ['revolver/revolver-1_distant.wav'], gain: 1.8 },
  'Sawed-Off': { sounds: ['sawedoff/sawedoff-1-distant.wav'], gain: 2.85 },
  'SCAR-20': { sounds: ['scar20/scar20_distant_01.wav','scar20/scar20_distant_02.wav','scar20/scar20_distant_03.wav'], gain: 2.8 },
  'SG 553': { sounds: ['sg556/sg556_distant.wav'], gain: 3.25 },
  'SSG 08': { sounds: ['ssg08/ssg08_distant.wav'], gain: 1.8 },
  'Tec-9': { sounds: ['tec9/tec9_distant_01.wav'], gain: 2.2 },
  'UMP-45': { sounds: ['ump45/ump45-1-distant.wav'], gain: 2.5 },
  'XM1014': { sounds: ['xm1014/xm1014-1-distant.wav'], gain: 4.5 },
}

/** Grenade soundevents (throw + detonate), from the decompiled soundevents
 *  — play() delegates to playSoundevent so the authored layers
 *  (Molotov.Start + StartDistant + Smash, BaseSmokeEffect.Sound + distant,
 *  …) run 1:1. Decoy detonation is a beep sequence with no single event. */
const GRENADE_SOUNDEVENTS: Record<string, { throw: string; detonate?: string }> = {
  he: { throw: 'HEGrenade.Throw', detonate: 'BaseGrenade.Explode' },
  flash: { throw: 'Flashbang.Throw', detonate: 'Flashbang.Explode' },
  smoke: { throw: 'SmokeGrenade.Throw', detonate: 'BaseSmokeEffect.Sound' },
  fire: { throw: 'Molotov.Throw', detonate: 'Molotov.Start' },
  decoy: { throw: 'Decoy.Throw' },
}

export function grenadeSoundCue(t: number, kind: string, phase: 'throw'|'detonate', position?: Point3, steamId?: string): DemoSoundCue | undefined {
  const sound = grenadeSounds[kind]?.[phase]
  const sounds = typeof sound === 'string' ? [sound] : sound
  if (!sounds?.length) return undefined
  // Distant detonate layer (same crossfade idea as distant gun shots).
  const distant = phase === 'detonate' ? GRENADE_DISTANT[kind] : undefined
  const soundevent = GRENADE_SOUNDEVENTS[kind]?.[phase]
  return distant ? { t, sounds, position, steamId, kind: 'grenade', distant, soundevent } : { t, sounds, position, steamId, kind: 'grenade', soundevent }
}

/** Distant detonate layers with measured gain compensation. */
const GRENADE_DISTANT: Record<string, { sounds: string[]; gain: number }> = {
  he: { sounds: ['hegrenade/hegrenade_distant_detonate_01.wav','hegrenade/hegrenade_distant_detonate_02.wav','hegrenade/hegrenade_distant_detonate_03.wav'], gain: 1.8 },
  fire: { sounds: ['molotov/molotov_detonate_1_distant.wav','molotov/molotov_detonate_2_distant.wav','molotov/molotov_detonate_3_distant.wav'], gain: 1.15 },
  smoke: { sounds: ['smokegrenade/sg_explode_distant.wav'], gain: 1.2 },
}

export function footstepCue(t: number, position: Point3, steamId?: string, selfVolume?: number, side?: Side): DemoSoundCue {
  // Surface-accurate footsteps: CT_<Surface>.StepLeft / T_<Surface>.StepLeft
  // resolved from the ground heightfield under the feet; surfaces the physics
  // export misses fall back to the legacy concrete takes.
  const surface = position?.z !== undefined ? resolveSurface(position.x, position.y, position.z) : null
  const legacy = FOOTSTEP_CLIPS[Math.abs(Math.round(t * 100)) % FOOTSTEP_CLIPS.length]
  const soundevent = surface ? `${side ?? 'CT'}_${surfaceStep(surface)}.StepLeft` : undefined
  return { t, sounds: [legacy], position, steamId, kind: 'footstep', local: selfVolume, soundevent, seed: Math.round(t * 64) }
}

/** Jump takeoff (Default.WalkJump) and per-surface landing
 *  (Land_<Surface>.StepLeft + Land.Thud child) from the ground heightfield. */
export function jumpCue(t: number, position: Point3, steamId?: string, selfVolume?: number): DemoSoundCue {
  const legacy = FOOTSTEP_CLIPS[Math.abs(Math.round(t * 100)) % FOOTSTEP_CLIPS.length]
  const soundevent = position?.z !== undefined && resolveSurface(position.x, position.y, position.z, true) ? 'Default.WalkJump' : undefined
  return { t, sounds: [legacy], position, steamId, kind: 'jump', local: selfVolume, soundevent, seed: Math.round(t * 64) }
}
export function landCue(t: number, position: Point3, steamId?: string, selfVolume?: number): DemoSoundCue {
  const legacy = FOOTSTEP_CLIPS[Math.abs(Math.round(t * 137)) % FOOTSTEP_CLIPS.length]
  const surface = position?.z !== undefined ? resolveSurface(position.x, position.y, position.z, true) : null
  const soundevent = surface ? `Land_${surfaceStep(surface)}.StepLeft` : undefined
  return { t, sounds: [legacy], position, steamId, kind: 'land', local: selfVolume, soundevent, seed: Math.round(t * 64) }
}

/** Labels that are knives (kept in sync with viewmodel.ts's KNIFE_LABELS
 *  and the parser's weapons.rs KNIFE_TABLE). */
const KNIFE_SOUND_LABELS = new Set([
  'Faca', 'Bayonet Knife', 'Bowie Knife', 'Butterfly Knife', 'Classic Knife',
  'Falchion Knife', 'Flip Knife', 'Gut Knife', 'Huntsman Knife', 'Karambit',
  'Kukri Knife', 'M9 Bayonet', 'Navaja Knife', 'Nomad Knife', 'Paracord Knife',
  'Shadow Daggers', 'Skeleton Knife', 'Stiletto Knife', 'Survival Knife',
  'Talon Knife', 'Ursus Knife',
])

export function handlingCue(t: number, kind: 'equip' | 'reload' | 'pickup', weapon: string | undefined, steamId?: string, position?: Point3, local?: boolean | number): DemoSoundCue {
  return { t, sounds: handlingSounds(kind, weapon), steamId, position, local, kind }
}

// ============================================================================
// Soundevent runtime — the extracted 1:1 CS2 soundevent database
// (assets/audio/soundevents.json, generated by scripts/extract-cs2-audio.py
// from the decompiled .vsndevts text). playSoundevent() resolves tracks and
// child soundevents recursively and voices each layer with the soundevent's
// own volume/pitch/distance-curve, matching the game's SoS layer.
// ============================================================================

export type SoundeventDef = {
  type?: string
  vsnd_files?: string[]
  tracks?: Record<string, (string | null)[]>
  children?: string[]
  volume?: number | null
  volume_rand?: [number, number]
  pitch?: number | null
  pitch_rand?: [number, number]
  distance_curve?: [number, number][]
  fadetime_curve?: [number, number][]
  position_offset?: number[] | null
  mixgroup?: string | null
}
type SoundeventsDb = { weapons: Record<string, Record<string, string>>; soundevents: Record<string, SoundeventDef> }

let soundeventsDb: Promise<SoundeventsDb | null> | null = null
/** Lazily fetch & cache soundevents.json once. Never throws — a missing or
 *  broken manifest just leaves playSoundevent() silent. */
function ensureSoundevents(): Promise<SoundeventsDb | null> {
  soundeventsDb ??= fetch('/audio/soundevents.json')
    .then(r => (r.ok ? (r.json() as Promise<SoundeventsDb>) : null))
    .catch(error => { audioLog(`soundevents.json fetch FAILED: ${error}`); return null })
  return soundeventsDb
}

/** CS2 sound tree roots that fetch from /sounds/<path> directly. Legacy cue
 *  paths ('ak47/ak47_02.wav') keep resolving under /sounds/weapons/. */
const SOUND_ROOTS = ['weapons/', 'player/', 'ui/', 'physics/', 'ambient/', 'doors/', 'items/', 'music/', 'common/', 'vo/']

function soundUrl(path: string): string {
  // soundevents.json stores VPK paths WITH a redundant 'sounds/' prefix
  // ('sounds/weapons/ak47/ak47_02.wav'); legacy cue tables store bare paths
  // ('ak47/ak47_draw.wav'). Strip the prefix so both resolve identically —
  // without this every soundevent-routed cue 404s and plays nothing.
  const clean = path.startsWith('sounds/') ? path.slice('sounds/'.length) : path
  return SOUND_ROOTS.some(root => clean.startsWith(root)) ? `/sounds/${clean}` : `/sounds/weapons/${clean}`
}

/** Fallback base volume per cue kind (soundevents without an authored
 *  volume reuse the cue-category mix level). */
const SE_BASE: Record<CueKind, number> = { shot: 0.95, grenade: 0.95, footstep: 2.4, jump: 1.0, land: 2.0, equip: 0.5, reload: 0.55, pickup: 0.5, bomb: 0.95 }
/** Audibility falloff for soundevents without their own distance curve. */
const SE_AUDIBILITY: Record<CueKind, { ref: number; max: number }> = {
  shot: { ref: 650, max: Infinity },
  grenade: { ref: 650, max: Infinity },
  bomb: { ref: 1000, max: Infinity },
  footstep: { ref: 1300, max: 2200 },
  jump: { ref: 1300, max: 2200 },
  land: { ref: 1300, max: 2200 },
  equip: { ref: 220, max: 850 },
  reload: { ref: 220, max: 850 },
  pickup: { ref: 220, max: 850 },
}

export class DemoAudio {
  private context: AudioContext | null = null
  private master: GainNode | null = null
  private buffers = new Map<string, Promise<AudioBuffer | null>>()
  private voices = new Set<AudioBufferSourceNode>()
  private nextVariant = new Map<string, number>()
  private enabled = true
  private generation = 0
  private masterVolume = DemoAudio.storedVolume()
  /** Map wall-occlusion probe (CS2-space from/to). Registered by App.tsx
   *  with multi-point MeshBVH raycasts against the solid map collision mesh;
   *  returns the blocked-ray fraction 0..1 (graded occlusion), null = none. */
  private occluder: ((from: Point3, to: Point3) => number) | null = null
  /** Soundevent names already logged as missing (dedupe, log once). */
  private missingSoundevents = new Set<string>()

  setOccluder(fn: ((from: Point3, to: Point3) => number) | null) {
    this.occluder = fn
  }

  /** Wall probe: listener ear -> source head (+48u head height). Returns the
   *  blocked-ray fraction 0..1 from App's multi-point probe. */
  private occluded(from: Point3, to: Point3): number {
    return this.occluder?.(from, to) ?? 0
  }

  /** Occlusion tiers from the multi-ray fraction: 0 = clear, 1 = partial
   *  (edge/doorframe — the source is still partly in the open, so only the
   *  brilliance is lost), 2 = fully blocked from every probe ear. */
  private static wallTier(fraction: number): 0 | 1 | 2 {
    if (fraction <= 0.001) return 0
    return fraction >= 0.75 ? 2 : 1
  }

  /** The muffled wall voice chain (lowpass before the gain/panner).
   *  Partial occlusion keeps the high-mids (3000 Hz); only a full
   *  multi-ray blockage muffles deep (1400 Hz) — no more binary
   *  950 Hz brickwall cliff when a source peeks around a corner. */
  private wallFilter(tier: 1 | 2): BiquadFilterNode | null {
    if (!this.context) return null
    const f = this.context.createBiquadFilter()
    f.type = 'lowpass'
    f.frequency.value = tier === 2 ? 1400 : 3500
    f.Q.value = 0.7
    return f
  }

  private static storedVolume(): number {
    try {
      const raw = localStorage.getItem('cs2dv-master-volume')
      const value = raw === null ? 1 : Number(raw)
      return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1
    } catch { return 1 }
  }

  getMasterVolume() {
    return this.masterVolume
  }

  setMasterVolume(value: number) {
    this.masterVolume = Math.min(1, Math.max(0, value))
    try { localStorage.setItem('cs2dv-master-volume', String(this.masterVolume)) } catch { /* ignore */ }
    audioLog(`master volume set to ${(this.masterVolume * 100).toFixed(0)}%`)
    if (this.master) this.master.gain.value = this.masterVolume
  }

  enable(value: boolean) {
    this.enabled = value
    audioLog(`SOUND ${value ? 'ON' : 'OFF'}${value ? '' : ' (stopping all voices)'}`)
    if (!value) this.stopAll()
  }

  async resume() {
    if (!this.context) {
      audioLog('creating AudioContext')
      this.context = new AudioContext()
      const master = this.context.createGain()
      master.gain.value = this.masterVolume
      // Safety limiter: overlapping shot voices (a spray = a new voice every
      // ~0.15 s, each 2.8-5 s long with a baked echo tail) summed past full
      // scale and hard-clipped the output — the "choppy" layered gunfire.
      // A fast transparent compressor tames the sum instead of clipping it.
      const limiter = this.context.createDynamicsCompressor()
      limiter.threshold.value = -8
      limiter.knee.value = 10
      limiter.ratio.value = 8
      limiter.attack.value = 0.002
      limiter.release.value = 0.25
      // Save the bus so setMasterVolume() reaches the live gain node, and
      // every voice/reverb tail routes master -> limiter -> destination.
      this.master = master
      master.connect(limiter).connect(this.context.destination)
      this.buildReverb()
      audioLog(`AudioContext created, state=${this.context.state}, rate=${this.context.sampleRate}, master=${(this.masterVolume * 100).toFixed(0)}%`)
    }
    if (this.context.state !== 'running') {
      audioLog(`AudioContext state=${this.context.state}, resuming...`)
      try {
        await this.context.resume()
        audioLog(`AudioContext resume() done, state=${this.context.state}`)
      } catch (error) {
        audioLog(`AudioContext resume() FAILED: ${error}`)
        throw error
      }
    }
  }

  private load(path: string) {
    if (!this.context) return Promise.resolve(null)
    // .vsnd entries survive in the manifest only when the export carried no
    // .wav/.mp3/.ogg conversion — there is nothing playable to fetch.
    if (path.endsWith('.vsnd')) return Promise.resolve(null)
    let pending = this.buffers.get(path)
    if (!pending) {
      // Paths starting with a CS2 sound tree root fetch from /sounds/<path>
      // directly; legacy cue paths (bare weapon folders) stay under /sounds/weapons/.
      pending = fetch(soundUrl(path)).then(async response => {
        if (!response.ok) {
          audioLog(`clip fetch FAILED ${path}: HTTP ${response.status}`)
          throw new Error(`Missing sound asset: ${path}`)
        }
        const bytes = await response.arrayBuffer()
        const decoded = await this.decode(bytes, path)
        this.decodeRetries.delete(path)
        audioLog(`clip loaded ${path}: ${bytes.byteLength} bytes, ${decoded.duration.toFixed(2)}s`)
        return decoded
      }).catch(error => {
        console.warn('[demo-audio] Could not load sound', path, error)
        // Do not cache failures: WebKitGTK's decodeAudioData fails
        // intermittently under concurrency, and a poisoned cache would silence
        // that clip for the whole session. Evict so the next cue retries —
        // AND retry in the background (transient decoder failures recover;
        // missing files (404) never do, so those are not retried).
        this.buffers.delete(path)
        const message = error instanceof Error ? error.message : String(error)
        if (!message.includes('Missing sound asset')) {
          const attempts = (this.decodeRetries.get(path) ?? 0) + 1
          this.decodeRetries.set(path, attempts)
          if (attempts <= 3) {
            audioLog(`clip decode FAILED ${path} (attempt ${attempts}) — retrying in 2s`)
            window.setTimeout(() => { void this.load(path) }, 2000)
          } else {
            audioLog(`clip decode FAILED ${path} — giving up after ${attempts} attempts`)
          }
        }
        return null
      })
      this.buffers.set(path, pending)
    }
    return pending
  }

  private stepPlays = 0
  private decodeRetries = new Map<string, number>()
  private reverb: ConvolverNode | null = null

  /** A global reverb bus, generated procedurally (no assets needed). The game
   *  renders echoes through a listener-side reverb engine, which is why a
   *  moving shooter's echo stays anchored to the listener there; our clips
   *  bake echo into the file at the fire position instead. Feeding a wet
   *  copy of every voice through this bus restores that behavior. */
  private buildReverb() {
    if (!this.context || this.reverb) return
    const rate = this.context.sampleRate
    const dur = 1.8
    const len = Math.floor(rate * dur)
    const buf = this.context.createBuffer(2, len, rate)
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch)
      let lp = 0
      for (let i = 0; i < len; i++) {
        const decay = Math.exp(-4 * (i / len))
        const noise = Math.random() * 2 - 1
        lp = lp * 0.6 + noise * 0.4 // soften the highs, like a room
        data[i] = lp * decay
      }
      const peak = Math.max(...data.map(Math.abs)) || 1
      for (let i = 0; i < len; i++) data[i] = (data[i] * 0.5) / peak
    }
    this.reverb = this.context.createConvolver()
    this.reverb.buffer = buf
    this.reverb.connect(this.master ?? this.context.destination)
  }

  /** How much of a voice goes to the reverb bus, per kind. The exported clips
   *  already carry baked echo tails, so the bus stays VERY subtle — just
   *  enough to anchor echo to the room without doubling the reverb. */
  private reverbSend(kind: CueKind): number {
    switch (kind) {
      case 'shot': return 0.08
      case 'grenade': return 0.06
      case 'bomb': return 0.1
      case 'footstep': case 'jump': case 'land': return 0.03
      default: return 0.04
    }
  }

  /** Serialized decodeAudioData. WebKitGTK intermittently fails when several
   * clips decode at once (shot + footstep + equip crossing the same frame),
   * so decodes run one at a time through a promise chain. A 5s timeout keeps
   * a hung decode from stalling the queue for every later clip. */
  private decodeQueue: Promise<unknown> = Promise.resolve()
  private decode(bytes: ArrayBuffer, path: string): Promise<AudioBuffer> {
    const run = this.decodeQueue.then(async () => {
      const decoded = await Promise.race([
        this.context!.decodeAudioData(bytes),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`decode timeout: ${path}`)), 5000)),
      ])
      return decoded as AudioBuffer
    })
    this.decodeQueue = run.catch(() => { /* keep the queue alive */ })
    return run
  }

  async play(cue: DemoSoundCue, listener?: ListenerPose) {
    if (!this.enabled) return
    // Soundevent-backed cues (shots/grenades/C4/kill feedback) run through
    // the 1:1 SoS path: authored volume/pitch (+ rand), the soundevent's own
    // distance curve, child layers (SingleDistant, …) and wall occlusion.
    // Legacy cue tables remain the fallback when the manifest is missing or
    // the entry is unknown (engine-internal names).
    if (cue.soundevent) {
      if (!this.context) await this.resume().catch(() => {})
      const db = await ensureSoundevents()
      if (db?.soundevents[cue.soundevent]) {
        audioLog(`[SOUNDEVENT] ${cue.kind} ${cue.soundevent} t=${cue.t.toFixed(2)}`)
        // noOcclusion skips ONLY the wall probe; the soundevent's authored
        // distance curve (c4.explode flat to 1100u+, the shockwave layers'
        // close-only/far-only splits, the milestone stings) always applies.
        const queued = await this.playSoundevent(cue.soundevent, {
          position: cue.position,
          listener,
          kind: cue.kind,
          seed: cue.seed,
          noOcclusion: cue.noOcclusion ?? cue.curve === 'flat',
          // Keep the numeric self-volume (the followed player's own
          // footsteps/jumps/lands) so the near-distance curve applies.
          local: cue.local === true ? true : typeof cue.local === 'number' ? cue.local : undefined,
        })
        // Fall through to the legacy cue table only when the soundevent
        // path actually queued audio (manifest present with playable
        // vsnd_files); a silent resolution must not eat the cue.
        if (queued) return
      }
    }
    if (!cue.sounds.length) return
    audioLog(`[LEGACY] ${cue.kind} ${cue.soundevent ? `(miss:${cue.soundevent}) ` : ''}${cue.sounds[0]} t=${cue.t.toFixed(2)}`)
    if (!this.context) {
      audioLog(`play: no AudioContext yet, resuming for cue t=${cue.t.toFixed(2)} sounds=${cue.sounds[0]}`)
      await this.resume()
    }
    if (!this.context) {
      audioLog(`play ABORTED: still no AudioContext (cue t=${cue.t.toFixed(2)})`)
      return
    }
    if (this.context.state !== 'running') {
      audioLog(`play ABORTED: AudioContext state=${this.context.state} (cue t=${cue.t.toFixed(2)}, sounds=${cue.sounds[0]})`)
      return
    }
    const generation = this.generation
    // How the game decides whether a world sound is audible at all: each sound
    // event has its own falloff reference distance and a maximum audible range
    // (the game simply does not start a sound beyond it). Calibrated constants:
    // footsteps carry roughly mid-range intel (~1300 units), handling foley is
    // only audible nearby (~850), gunfire stays map-wide like CS2.
    const AUDIBILITY: Record<CueKind, { ref: number; max: number }> = {
      shot: { ref: 650, max: Infinity },
      grenade: { ref: 650, max: Infinity },
      bomb: { ref: 1000, max: Infinity },
      footstep: { ref: 1300, max: 2200 },
      jump: { ref: 1300, max: 2200 },
      land: { ref: 1300, max: 2200 },
      equip: { ref: 220, max: 850 },
      reload: { ref: 220, max: 850 },
      pickup: { ref: 220, max: 850 },
    }
    // Footsteps are the main sound-intel cue in CS2 — they must sit ABOVE
    // gunfire in perceived loudness, or running players go unheard (the
    // land/jump placeholders at 1.9/1.1 were audible while 1.5 footsteps were
    // not, so the threshold sits between: footsteps now lead at 2.4).
    const base: Record<CueKind, number> = { shot: 0.95, grenade: 0.95, footstep: 2.4, jump: 1.0, land: 2.0, equip: 0.5, reload: 0.55, pickup: 0.5, bomb: 0.95 }
    let volume = (base[cue.kind] ?? 0.95) * (cue.gain ?? 1)
    // Ground-truth soundevent volume is ABSOLUTE — it replaces the kind base.
    if (cue.vol != null) volume = cue.vol
    let closeGain = volume
    let distantGain = 0
    // Per-weapon mix calibration: the exported Glock clips are already
    // hard-clipped at the source and read harsh — pull them back 10%.
    if (cue.sounds[0].includes('glock18/')) volume *= 0.9
    let panValue = 0
    const stepLike = cue.kind === 'footstep' || cue.kind === 'jump' || cue.kind === 'land'
    // Wall occlusion (MeshBVH raycast from App): muffled lowpass voice at a
    // reduced gain. Skipped for map-wide cues (curve 'flat', the C4 blast)
    // and first-person sounds.
    let wallGainMul = 1
    let wallTier: 0 | 1 | 2 = 0
    if (!cue.local && cue.position && listener?.z !== undefined && cue.curve !== 'flat') {
      wallTier = DemoAudio.wallTier(this.occluded(
        { x: listener.x, y: listener.y, z: listener.z },
        { x: cue.position.x, y: cue.position.y, z: (cue.position.z ?? 0) + 48 }))
      // Partial occlusion only dims; a full block muffles deeper.
      if (wallTier === 1) wallGainMul = 0.78
      else if (wallTier === 2) wallGainMul = stepLike ? 0.5 : 0.68
    }
    if (cue.local !== undefined && cue.local !== false) {
      // First-person sound of the spectated player. `true` = full-strength
      // handling foley (draw/reload/pickup); a number = explicit self volume
      // (the followed player's own footsteps, quieter like in the game).
      volume = typeof cue.local === 'number' ? cue.local : Math.max(volume, 0.8)
    } else if (cue.position && listener) {
      const dx = cue.position.x - listener.x, dy = cue.position.y - listener.y
      const distance = Math.hypot(dx, dy)
      if (cue.curve) {
        // Ground-truth distance curve from the soundevent definition.
        const v = sampleDistanceCurve(cue.curve, distance)
        if (v <= 0.0005) {
          if (stepLike) audioLog(`step SKIP (${cue.kind}): ${Math.round(distance)}u silent on curve ${cue.curve}`)
          return
        }
        volume *= v
      } else {
        const spec = AUDIBILITY[cue.kind] ?? AUDIBILITY.shot
        if (distance > spec.max) {
          if (stepLike) audioLog(`step SKIP (${cue.kind}): ${Math.round(distance)}u beyond max ${spec.max}`)
          return
        }
        volume /= 1 + distance / spec.ref
        // Fade the last quarter of the range so sounds do not pop at the cutoff.
        const fade = spec.max === Infinity ? 1 : Math.min(1, Math.max(0, (spec.max - distance) / (0.25 * spec.max)))
        if (fade <= 0) {
          if (stepLike) audioLog(`step SKIP (${cue.kind}): ${Math.round(distance)}u in fade tail`)
          return
        }
        volume *= fade
      }
      // Distant-layer crossfade: below ~1000 units the close shot dominates,
      // above ~1800 units only the distant echo layer remains (the game fades
      // the mechanical close layer out and the echo layer in over that band).
      closeGain = volume
      distantGain = 0
      if (cue.distant?.sounds.length) {
        const [cfStart, cfWidth] = cue.crossfade ?? [1000, 800]
        const raw = (distance - cfStart) / cfWidth
        const w = Math.min(1, Math.max(0, raw))
        const wDist = w * w * (3 - 2 * w) // smoothstep
        if (wDist > 0.001) {
          distantGain = (base[cue.kind] ?? 0.95) * cue.distant.gain * wDist / (1 + distance / 3000)
          closeGain = volume * (1 - wDist)
        }
      }
      // Pan the same way the 3D scene maps the world (demo y -> scene -y).
      // Relative bearing = listener yaw minus source bearing; sin() of that is
      // the lateral component along the camera's right vector (+1 right, -1 left).
      const bearing = Math.atan2(dy, dx)
      const yawRad = listener.yaw * Math.PI / 180
      // Occluded voices keep their placed pan but lose most of their level.
      volume *= wallGainMul
      // At distance 0 (the spectated player's own gun) bearing is meaningless
      // and pan would be sin(yaw) — the own weapon sweeping ear to ear as the
      // player turns. Scale the pan by proximity: own/close shots stay
      // centered, full stereo only at range.
      panValue = Math.max(-1, Math.min(1, Math.sin(yawRad - bearing) * Math.min(1, distance / 150)))
    } else {
      // A remote world sound without a position cannot be placed in the world:
      // skip it rather than playing it globally.
      if (stepLike) audioLog(`step SKIP (${cue.kind}): no listener position`)
      return
    }
    if (stepLike) {
      this.stepPlays++
      if (this.stepPlays <= 10 || this.stepPlays % 25 === 0) {
        audioLog(`step play #${this.stepPlays} (${cue.kind}): gain=${volume.toFixed(2)} local=${cue.local ?? 'no'} ${cue.sounds[0]}`)
      }
    }
    const key = cue.sounds.join('|')
    const variant = this.nextVariant.get(key) ?? 0
    this.nextVariant.set(key, (variant + 1) % cue.sounds.length)
    // Load whichever layers this cue will actually voice.
    const wantsClose = closeGain > 0.001
    const wantsDistant = distantGain > 0.001 && !!cue.distant?.sounds.length
    let distantKey = ''
    let distantVariant = 0
    if (wantsDistant) {
      distantKey = cue.distant!.sounds.join('|')
      distantVariant = this.nextVariant.get(distantKey) ?? 0
      this.nextVariant.set(distantKey, (distantVariant + 1) % cue.distant!.sounds.length)
    }
    const [closeBuffer, distantBuffer] = await Promise.all([
      wantsClose ? this.load(cue.sounds[variant]) : Promise.resolve(null),
      wantsDistant ? this.load(cue.distant!.sounds[distantVariant]) : Promise.resolve(null),
    ])
    if ((!closeBuffer && !distantBuffer) || generation !== this.generation || !this.enabled || !this.context || this.context.state !== 'running') {
      if (!closeBuffer && !distantBuffer) audioLog(`play ABORTED: clip did not decode (${cue.sounds[variant]})`)
      else if (!this.enabled || generation !== this.generation) audioLog('play ABORTED: disabled/seek during load')
      else audioLog(`play ABORTED: context not running after load (state=${this.context?.state})`)
      return
    }

    // Both layers share one pan node and the same pitch so they stay coherent
    // (the game's layers are phase-locked recordings of the same shot).
    const pan = this.context.createStereoPanner()
    pan.pan.value = panValue
    pan.connect(this.master ?? this.context.destination)
    // Exact pitch when the cue carries one (ground-truth soundevents); the
    // random jitter is only for natural variation on shots.
    const rate = cue.pitch ?? 0.95 + Math.random() * 0.1
    const when = this.context.currentTime
    let pending = 0
    const startVoice = (buffer: AudioBuffer, gainValue: number, envelope?: { hold: number; end: number }, debugVoice?: string) => {
      const source = this.context!.createBufferSource()
      const gain = this.context!.createGain()
      source.buffer = buffer
      source.playbackRate.value = rate
      // The exported shot clips are 2.8-5 s long with baked-in echo tails, and
      // each cue's pan is frozen at its fire position. While a shooter RUNS,
      // the tails of previous shots keep sounding from the positions they were
      // fired at (the game instead renders echo through a global reverb at the
      // listener). Cap the audible tail so shots stay anchored to the shooter:
      // close layer 0.9 s body + 0.6 s fade, distant echo layer a little
      // longer. Other kinds keep their full clip.
      gain.gain.setValueAtTime(gainValue, when)
      if (envelope && buffer.duration > envelope.end) {
        // Exponential-style tail (setTargetAtTime) instead of a linear ramp:
        // the linear fade gated the baked echo tail audibly — the "choppy at
        // the end" report. tau a third of the fade window ≈ smooth decay.
        gain.gain.setValueAtTime(gainValue, when + envelope.hold)
        gain.gain.setTargetAtTime(0, when + envelope.hold, (envelope.end - envelope.hold) / 3)
      } else if (buffer.duration > 0.12) {
        gain.gain.setValueAtTime(gainValue, when + buffer.duration - 0.06)
        gain.gain.setTargetAtTime(0, when + buffer.duration - 0.06, 0.02)
      }
      // Always source -> (filter ->) gain -> pan: the muffled wall voice
      // keeps its gain envelope instead of bypassing it.
      const filterNode = wallTier ? this.wallFilter(wallTier) : null
      if (filterNode) { source.connect(filterNode); filterNode.connect(gain) } else source.connect(gain)
      gain.connect(pan)
      if (debugVoice) {
        const t0 = performance.now()
        source.onended = () => { audioLog(`voice ENDED (${debugVoice}) after ${Math.round(performance.now() - t0)}ms`) }
      }
      // Wet copy to the global reverb bus: the echo belongs to the room at the
      // LISTENER, not to the (stale) fire position. Baked tails + this bus
      // together approximate the game's reverb engine.
      if (this.reverb) {
        const send = this.context!.createGain()
        send.gain.value = this.reverbSend(cue.kind)
        gain.connect(send).connect(this.reverb)
      }
      pending++
      source.onended = () => {
        this.voices.delete(source)
        source.disconnect()
        filterNode?.disconnect()
        gain.disconnect()
        pending--
        if (pending === 0) pan.disconnect()
      }
      this.voices.add(source)
      source.start(when)
    }
    const debugVoice = stepLike ? `${cue.kind} ${cue.sounds[0]}` : undefined
    // Voice budget: a full 5-player firefight can stack dozens of 3-5 s shot
    // voices; beyond 32 the extras are inaudible mush that only feed the
    // limiter. Drop the new voice instead of muddying the mix.
    if (cue.kind === 'shot' && this.voices.size >= 32) {
      audioLog(`shot voice DROPPED: ${this.voices.size} voices already active (${cue.sounds[variant]})`)
      return
    }
    if (closeBuffer && closeGain > 0.001) startVoice(closeBuffer, closeGain, cue.kind === 'shot' ? { hold: 0.9, end: 1.5 } : undefined, debugVoice)
    if (distantBuffer && distantGain > 0.001) startVoice(distantBuffer, distantGain, cue.kind === 'shot' ? { hold: 1.2, end: 2.4 } : undefined, debugVoice)
  }

  /** Play a named CS2 soundevent (the SoS layer). Resolves tracks and child
   *  soundevents recursively (depth-capped against cycles), picks a variant
   *  (seeded deterministically when opts.seed is given, round-robin
   *  otherwise) and voices every layer with the soundevent's own
   *  volume/pitch. Non-local cues apply the soundevent's distance curve (or
   *  the generic falloff model) and stereo pan against the listener; local
   *  (POV viewmodel foley) cues play centered at the authored volume. Names
   *  that are not in the export (engine-internal Default.Reload, Radio.*,
   *  c4.click) are skipped silently. */
  /** Resolves + queues a CS2 soundevent's layers. Returns true when at least
   *  one playable file was queued, so play() knows whether to fall through to
   *  the legacy cue table. `noOcclusion` (detonation + timer stings) skips
   *  ONLY the wall probe — each layer's authored distance_curve still shapes
   *  it exactly like the game's SoS tree (c4.shockwave.boom far-only,
   *  c4.explode.close close-only, milestones to 3000u, …). */
  async playSoundevent(name: string, opts?: { local?: boolean | number; position?: Point3; listener?: ListenerPose; kind?: CueKind; seed?: number; noOcclusion?: boolean }): Promise<boolean> {
    if (!this.enabled || !this.context) return false
    if (this.context.state !== 'running') return false
    const db = await ensureSoundevents()
    if (!this.enabled || !this.context || this.context.state !== 'running') return false
    const def = db?.soundevents[name]
    if (!def) {
      if (!this.missingSoundevents.has(name)) {
        this.missingSoundevents.add(name)
        audioLog(`[SOUNDEVENT_MISSING] ${name}`)
      }
      return false
    }
    const generation = this.generation
    const kind: CueKind = opts?.kind ?? 'equip'
    // Depth-capped recursive resolution: children fire IN ADDITION to their
    // parent (the game stacks Weapon_AK47.Single + SingleDistant), each
    // layer keeping its own volume/pitch/curve.
    const layers: SoundeventDef[] = []
    const resolve = (d: SoundeventDef, depth: number) => {
      if (depth > 4) return
      layers.push(d)
      for (const child of d.children ?? []) {
        const cd = db?.soundevents[child]
        if (cd) resolve(cd, depth + 1)
      }
    }
    resolve(def, 0)
    // Deterministic pseudo-random in [0,1) from the seed (same value per
    // seed so a re-seek replays the exact same takes).
    const seededUnit = (salt: number) => {
      let h = (opts?.seed ?? 0) >>> 0
      h = (h ^ salt) * 0x9e3779b1 >>> 0
      h ^= h >>> 15; h = h * 0x85ebca6b >>> 0; h ^= h >>> 13
      return (h >>> 0) / 0x100000000
    }
    type Prepared = { file: string; gain: number; rate: number; pan: number; wall: 0 | 1 | 2 }
    const prepared: Prepared[] = []
    // Wall occlusion probe once per cue (listener ear -> source head); every
    // layer of an occluded soundevent runs through the muffled filter.
    let wall: 0 | 1 | 2 = 0
    if (!opts?.noOcclusion && !opts?.local && opts?.position && opts?.listener?.z !== undefined) {
      wall = DemoAudio.wallTier(this.occluded(
        { x: opts.listener.x, y: opts.listener.y, z: opts.listener.z },
        { x: opts.position.x, y: opts.position.y, z: (opts.position.z ?? 0) + 48 }))
    }
    for (const layer of layers) {
      const files = (layer.vsnd_files ?? []).filter((f): f is string => !!f && !f.endsWith('.vsnd'))
      if (!files.length) continue
      const variant = opts?.seed !== undefined
        ? ((Math.trunc(opts.seed) % files.length) + files.length) % files.length
        : this.variantFor(files)
      let volume = layer.volume ?? SE_BASE[kind]
      if (layer.volume_rand) volume += (opts?.seed !== undefined
        ? seededUnit(layer.volume_rand[0] * 997 + (layer.volume ?? 0))
        : Math.random()) * (layer.volume_rand[1] - layer.volume_rand[0]) + layer.volume_rand[0]
      let rate = layer.pitch ?? 1
      if (layer.pitch_rand) rate += (opts?.seed !== undefined
        ? seededUnit(layer.pitch_rand[0] * 991 + (layer.pitch ?? 0))
        : Math.random()) * (layer.pitch_rand[1] - layer.pitch_rand[0]) + layer.pitch_rand[0]
      let panValue = 0
      if (opts?.local) {
        // POV viewmodel foley: centered, at the soundevent's own (foley-level)
        // volume; this.master applies the user's master volume.
        volume = layer.volume ?? Math.max(SE_BASE[kind], 0.5)
        // Self footsteps/jumps/lands (numeric local volume): the playSoundevent
        // path skips distance_curve for local sounds, but Valve's CT_*/T_*.StepLeft
        // curves dip to 0.45 at the own feet vs 1.0 at ~117u — apply the curve's
        // near value so own feet sit at CS2's quieter ~45% level.
        if (typeof opts.local === 'number' && (kind === 'footstep' || kind === 'jump' || kind === 'land')) {
          volume *= layer.distance_curve?.length ? sampleDistanceCurve(layer.distance_curve, 0) : 0.45
        }
      } else if (opts?.position && opts?.listener) {
        if (wall === 1) volume *= 0.78
        else if (wall === 2) volume *= (kind === 'footstep' || kind === 'jump' || kind === 'land' || kind === 'equip' || kind === 'reload' || kind === 'pickup') ? 0.5 : 0.68
        const dx = opts.position.x - opts.listener.x
        const dy = opts.position.y - opts.listener.y
        const distance = Math.hypot(dx, dy)
        if (layer.distance_curve?.length) {
          const v = sampleDistanceCurve(layer.distance_curve, distance)
          if (v <= 0.0005) continue
          volume *= v
        } else {
          const spec = SE_AUDIBILITY[kind]
          if (distance > spec.max) continue
          volume /= 1 + distance / spec.ref
          const fade = spec.max === Infinity ? 1 : Math.min(1, Math.max(0, (spec.max - distance) / (0.25 * spec.max)))
          if (fade <= 0) continue
          volume *= fade
        }
        // Footstep floor: CS2 keeps remote footsteps clearly audible out to
        // ~1100u; authored curves/generic falloff that dip lower get clamped
        // up so mid-range steps don't vanish in the mix.
        if (kind === 'footstep' && distance < 1100) {
          volume = Math.max(volume, 0.42 * (1 - distance / 1100))
        }
        const bearing = Math.atan2(dy, dx)
        const yawRad = opts.listener.yaw * Math.PI / 180
        panValue = Math.max(-1, Math.min(1, Math.sin(yawRad - bearing) * Math.min(1, distance / 150)))
      } else {
        // A remote world sound without a position cannot be placed.
        continue
      }
      // Zero-gain layers (the game uses them as pure containers, e.g.
      // DeathHeadShotArmor.AttackerFeedback with its Dink/Flesh children)
      // would still burn a voice node for silence — skip them.
      if (volume <= 0.001) continue
      prepared.push({ file: files[variant], gain: volume, rate, pan: panValue, wall })
    }
    if (!prepared.length) return false
    const loaded = await Promise.all(prepared.map(p => this.load(p.file)))
    if (generation !== this.generation || !this.enabled || !this.context || this.context.state !== 'running') return false
    let queued = 0
    loaded.forEach((buffer, i) => {
      if (!buffer) return
      queued++
      const p = prepared[i]
      audioLog(`[SOUNDEVENT_PLAY] ${opts?.local ? 'local' : 'world'} ${name} -> ${p.file} gain=${p.gain.toFixed(2)} wall=${p.wall ? 1 : 0}`)
      this.startVoice(buffer, p.gain, p.rate, p.pan, kind, p.file, p.wall)
    })
    return queued > 0
  }

  /** Round-robin variant pick keyed by the file list (shot playback uses the
   *  same table so a gun cycles through its takes). */
  private variantFor(files: string[]): number {
    const key = files.join('|')
    const variant = this.nextVariant.get(key) ?? 0
    this.nextVariant.set(key, (variant + 1) % files.length)
    return variant
  }

  /** One voiced buffer (shared by playSoundevent layers). Registered in
   *  this.voices so stopAll() kills it on pause/seek/mute. */
  private startVoice(buffer: AudioBuffer, gainValue: number, rate: number, panValue: number, kind: CueKind, file: string, wall: 0 | 1 | 2 = 0) {
    const context = this.context!
    const pan = context.createStereoPanner()
    pan.pan.value = panValue
    pan.connect(this.master ?? context.destination)
    const source = context.createBufferSource()
    const gain = context.createGain()
    source.buffer = buffer
    source.playbackRate.value = rate
    const when = context.currentTime
    gain.gain.setValueAtTime(gainValue, when)
    if (buffer.duration > 0.12) {
      gain.gain.setValueAtTime(gainValue, when + buffer.duration - 0.06)
      gain.gain.setTargetAtTime(0, when + buffer.duration - 0.06, 0.02)
    }
    // Always source -> (filter ->) gain -> pan: the muffled wall voice
    // keeps its gain envelope instead of bypassing it.
    const filterNode = wall ? this.wallFilter(wall) : null
    if (filterNode) { source.connect(filterNode); filterNode.connect(gain) } else source.connect(gain)
    gain.connect(pan)
    if (this.reverb) {
      const send = context.createGain()
      send.gain.value = this.reverbSend(kind)
      gain.connect(send).connect(this.reverb)
    }
    source.onended = () => {
      this.voices.delete(source)
      source.disconnect()
      filterNode?.disconnect()
      gain.disconnect()
      pan.disconnect()
    }
    this.voices.add(source)
    source.start(when)
  }

  stopAll() {
    this.generation++
    for (const source of this.voices) {
      try { source.stop() } catch { /* already ended */ }
    }
    this.voices.clear()
  }
}

// ============================================================================
// C4 / bomb audio — the demo carries NO beep events (verified with
// event-scan on mir.dem: only bomb_beginplant/planted/defused/begindefuse/
// dropped/pickup exist), so the beep schedule is SYNTHESIZED from the
// planted time and the detonation time (planted -> exploded/defused delta,
// which is the bomb's real timer). The exported C4 kit contains the exact
// files the game uses, including the dedicated _10sec fast-beep variants
// the game switches to for the final 10 seconds.
// ============================================================================


/** Plant sequence, 1:1 with the c4.glb plant_c4 animation (anim-events.json,
 *  30 fps): c4.initiate at frame 3 (+0.10s) and the SEVEN c4.keypressquiet
 *  presses at frames 20/29/37/44/50/59/65 (t+0.667/0.967/1.233/1.467/1.667/
 *  1.967/2.167) — remote listeners hear the exact same rhythm and 7-digit code
 *  the POV planter's viewmodel fires. The plant foley itself (c4.plantquiet)
 *  belongs to the bomb_planted confirmation and lives in c4PlantedCue below.
 *  Both paths pull their takes from the same DB file list through the shared
 *  round-robin variant pick, so the pressed code matches too.
 *  `localPlanter` (POV following the planter) suppresses the world keypad
 *  presses and c4.initiate: the followed player's own plant_c4 animation
 *  already fires those through anim-events.json — it doesn't double-play on
 *  top of the viewmodel tracks. */
const PLANT_C4_KEYPRESS_FRAMES = [20, 29, 37, 44, 50, 59, 65]
export function c4PlantCue(t: number, position: Point3, localPlanter?: boolean): DemoSoundCue[] {
  const cues: DemoSoundCue[] = []
  if (!localPlanter) {
    for (const frame of PLANT_C4_KEYPRESS_FRAMES) {
      // c4.keypressquiet: authored vol 0.3, flat to ~69u, gone at 1102u.
      cues.push({ t: t + frame / 30, sounds: ['c4/key_press1.mp3'], position, kind: 'bomb', gain: 0.7, pitch: 1, curve: 'c4plant', soundevent: 'c4.keypressquiet' })
    }
    // c4.initiate (arm click): frame 3, authored vol 0.8, gone at ~1102u.
    cues.push({ t: t + 3 / 30, sounds: ['c4/c4_initiate.wav'], position, kind: 'bomb', gain: 0.8, pitch: 1, curve: 'c4arm', soundevent: 'c4.initiate' })
  }
  return cues
}

/** The plant foley at the bomb_planted confirmation: c4.plantquiet (authored
 *  vol 0.4, curve flat to ~85u → 0 at ~299u) — the quiet close-range "click
 *  down" the game plays once the bomb actually plants, after the initiate +
 *  keypad sequence above. Audible to everyone near the bomb, including the
 *  planter whose POV viewmodel only carries the arm/keypad tracks. */
export function c4PlantedCue(t: number, position: Point3): DemoSoundCue {
  return { t, sounds: ['c4/c4_plant_quiet.wav'], position, kind: 'bomb', gain: 0.4, pitch: 1, curve: [[0, 1], [85, 1], [299, 0]], soundevent: 'c4.plantquiet' }
}

/** One C4 beep, transcribed from the decompiled soundevents. The game picks
 *  ONE take per planted bombsite and repeats it on every beep — it does NOT
 *  alternate takes. Site A: C4.PlantSound (c4_beep2, vol 0.9, pitch 1.0).
 *  Site B: C4.PlantSoundB (c4_beep3, vol 0.5, pitch 0.9 — the lower-pitched
 *  B beep). For the final 10 seconds the matching _10sec take plays
 *  (vol 0.9 / 0.6). All beeps share the distance curve: linear from full at
 *  0 to silence at 1300u — beeps are NOT map-wide.
 *  `siteB` is true when CPlantedC4.m_nBombSite == 1; unknown defaults to A. */
export function c4BeepCue(t: number, position: Point3, urgent: boolean, siteB: boolean): DemoSoundCue {
  return siteB
    ? { t, sounds: [urgent ? 'c4/c4_beep3_10sec.wav' : 'c4/c4_beep3.wav'], position, kind: 'bomb', gain: urgent ? 0.6 : 0.5, pitch: 0.9, curve: 'linear1300', soundevent: urgent ? 'C4.PlantSoundB_10sec' : 'C4.PlantSoundB' }
    : { t, sounds: [urgent ? 'c4/c4_beep2_10sec.wav' : 'c4/c4_beep2.wav'], position, kind: 'bomb', gain: 0.9, pitch: 1, curve: 'linear1300', soundevent: urgent ? 'C4.PlantSound_10sec' : 'C4.PlantSound' }
}

/** Defuse: wire-cutting foley while the player holds the button; the finish
 *  clip when the defuse completes (bomb_defused). Both: vol 0.7, flat to
 *  200u, 0.463 at 657u, gone at 2000u. */
export function c4DefuseCue(t: number, position: Point3, finished: boolean): DemoSoundCue {
  return { t, sounds: finished ? ['c4/c4_disarmfinish.wav'] : ['c4/c4_disarmstart.wav'], position, kind: 'bomb', gain: 0.7, pitch: 1, curve: 'c4disarm', soundevent: finished ? 'c4.disarmfinish' : 'c4.disarmstart' }
}

/** Detonation: c4.explode is volume 0.5, full volume at ANY distance
 *  (map-wide), layered with the shockwave boom/hit (c4.shockwave.* from the
 *  soundevent db) and a debris tail. */
export function c4ExplosionCue(t: number, position?: Point3): DemoSoundCue[] {
  return [
    // c4.explode: authored flat 0.5 to 1100u+ (map-wide), no wall occlusion.
    { t, sounds: ['c4/c4_explode1.wav'], position, kind: 'bomb', gain: 0.5, pitch: 1, curve: 'flat', soundevent: 'c4.explode', noOcclusion: true },
    // c4.shockwave.boom (the low thump, far-only 557u→1435u) — its authored
    // child c4.explode.close covers the close range; c4.shockwave.hit
    // (579u→1100u) stacks its real child c4.shockwave.debris (4 takes,
    // vol 0.1) — no hardcoded un-evented debris clip.
    { t, sounds: ['c4/c4_thump_01.mp3'], position, kind: 'bomb', gain: 1, pitch: 1, curve: [[556.8, 0], [1434.7, 1]], soundevent: 'c4.shockwave.boom', noOcclusion: true },
    { t: t + 0.12, sounds: ['c4/c4_shockwave_hit_02.mp3'], position, kind: 'bomb', gain: 1, pitch: 1, curve: [[579.4, 0], [1100, 1]], soundevent: 'c4.shockwave.hit', noOcclusion: true },
  ]
}

/** Timer milestone cues straight from the soundevent db: the 10-second
 *  warning (C4.10Seconds, 0u→3000u), the pre-detonation warning
 *  (C4.ExplodeWarning, 0u→3000u@0.713) and the final trigger trip right at
 *  detonation (C4.ExplodeTriggerTrip, 15u→3000u@0.607). Authored distance
 *  curves apply; only wall occlusion is skipped. */
export function c4MilestoneCue(t: number, name: 'C4.10Seconds' | 'C4.ExplodeWarning' | 'C4.ExplodeTriggerTrip', position: Point3): DemoSoundCue {
  return { t, sounds: [], position, kind: 'bomb', pitch: 1, soundevent: name, noOcclusion: true }
}

/** The synthesized beep schedule between plant and detonation. `detonationT`
 *  is the REAL bomb timer expiry (the acceleration and the 10s/2s milestones
 *  key off it); `stopT` is the separate round-end cutoff — a defuse stops
 *  the schedule WITHOUT accelerating the final 10 s toward the defuse time
 *  and without firing the detonation-only milestones. Beeps start right
 *  after the arm click (~1 s apart in the calm phase, then from 10 s
 *  remaining the interval shrinks toward ~0.11 s and the fast _10sec takes
 *  take over). */
export function c4BeepSchedule(plantT: number, detonationT: number, position: Point3, stopT?: number, site?: number): DemoSoundCue[] {
  const cues: DemoSoundCue[] = []
  const total = detonationT - plantT
  if (total <= 0) return cues
  const stop = Math.min(stopT ?? detonationT, detonationT)
  if (plantT >= stop) return cues
  // Exact-timer milestones, at their authored thresholds on the REAL timer
  // (never relative to a defuse time):
  // - C4.10Seconds (ui/arm_bomb.wav): the timer's 10-second marker.
  const t10 = detonationT - 10
  if (t10 >= plantT && t10 < stop) cues.push(c4MilestoneCue(t10, 'C4.10Seconds', position))
  // - C4.ExplodeWarning: the pre-detonation arm_bomb sting, 2 s out.
  const tWarn = detonationT - 2
  if (tWarn >= plantT && tWarn < stop) cues.push(c4MilestoneCue(tWarn, 'C4.ExplodeWarning', position))
  // - C4.ExplodeTriggerTrip: the trigger snap exactly at detonation — ONLY
  //   when the bomb actually detonates (a defuse stops before it).
  if (detonationT <= stop) cues.push(c4MilestoneCue(detonationT, 'C4.ExplodeTriggerTrip', position))
  // The game beeps right after the arm click; the first beep lands ~0.05 s
  // after plant instead of a silent 1 s gap.
  let t = plantT + 0.05
  // Site B (m_nBombSite == 1) uses its own lower-pitched take on every beep;
  // site A (0) and unknown keep the A take. No A/B alternation.
  const siteB = site === 1
  while (t < detonationT - 0.05 && t < stop) {
    const remaining = detonationT - t
    const urgent = remaining <= 10
    cues.push(c4BeepCue(t, position, urgent, siteB))
    // CS2's timer: ~1 s beeps through most of the count; the acceleration
    // only kicks in over the FINAL 10 s, tapering continuously down to
    // ~0.11 s at detonation (verified against the game at 24 s remaining:
    // still 1 Hz, not the mid-timer rush the old whole-fraction curve gave).
    const interval = remaining >= 10 ? 1.0 : Math.max(0.11, 0.11 + 0.89 * (remaining / 10) ** 1.4)
    t += interval
  }
  cues.sort((a, b) => a.t - b.t)
  return cues
}
