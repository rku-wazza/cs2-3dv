// Surface-matched bullet-hole decals — the REAL CS2 decal kits extracted from
// pak01_dir.vpk by scripts/extract-fx.mjs (materials/decals/<surface>/
// bullethole_*, shot*, *_bullet*, dirt/asphalt/snow chips). CS2 renders one
// decal per bullet impact, matched to the hit surface's physics material; the
// viewer raycasts every weapon_fire against the map collision mesh and pools
// the newest HOLE_POOL quads (a round's worth of sprays at a fire rate the
// demo records). One shared plane geometry; per-family premade materials.
import * as THREE from 'three'

const HOLE_POOL = 48
const HOLE_SIZE = 16      // world units (Source inches) across the decal splat
const HOLE_OFFSET = 0.5   // float above the wall so baked decals don't z-fight

/** CS2 physics surface → decal kit family (assets/fx/bulletholes/<family>). */
export function surfaceFamily(surface: string | null): string {
  const s = (surface ?? '').toLowerCase()
  switch (s) {
    case 'metal': case 'metalvent': case 'metalpanel': return 'metal'
    case 'wood': case 'wood_plank': case 'wood_solid': case 'wood_ladder': return 'wood'
    case 'glass': return 'glass'
    case 'brick': return 'brick'
    case 'plaster': case 'sheetrock': return 'plaster'
    case 'dirt': case 'sand': case 'mud': case 'wet_sand': case 'clay': return 'dirt'
    case 'snow': return 'snow'
    default: return 'concrete'
  }
}

type Manifest = Record<string, string[]>

let manifest: Manifest | null = null
let manifestPromise: Promise<Manifest> | null = null
const familyMats = new Map<string, THREE.MeshBasicMaterial[]>()
const familyLoad = new Map<string, Promise<THREE.MeshBasicMaterial[]>>()
const loader = new THREE.TextureLoader()

let group: THREE.Group | null = null
let groupScene: THREE.Scene | null = null
const pool: THREE.Mesh[] = []
let nextSlot = 0

async function loadManifest(): Promise<Manifest> {
  if (manifestPromise) return manifestPromise
  manifestPromise = fetch('/fx/bulletholes/index.json')
    .then(r => r.ok ? r.json() as Promise<Manifest> : {})
    .then(m => { manifest = m; return m })
    .catch(() => { manifest = {}; return {} })
  return manifestPromise
}

function familyMaterials(family: string): Promise<THREE.MeshBasicMaterial[]> {
  const cached = familyMats.get(family)
  if (cached) return Promise.resolve(cached)
  const pending = familyLoad.get(family)
  if (pending) return pending
  const p = loadManifest().then(async m => {
    const files = m[family] ?? []
    const mats = await Promise.all(files.map(file => new Promise<THREE.MeshBasicMaterial | null>(res => {
      loader.load(`/fx/${file}`, tex => {
        tex.colorSpace = THREE.SRGBColorSpace
        tex.anisotropy = 1
        res(new THREE.MeshBasicMaterial({
          map: tex, transparent: true, depthWrite: false,
          polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
          side: THREE.FrontSide, toneMapped: false,
        }))
      }, undefined, () => res(null))
    })))
    const ok = mats.filter(Boolean) as THREE.MeshBasicMaterial[]
    familyMats.set(family, ok)
    return ok
  })
  familyLoad.set(family, p)
  return p
}

/** New round/map: the old holes belong to the previous demo — clear them. */
export function resetBulletHoles(scene: THREE.Scene) {
  if (group && groupScene === scene) {
    for (const mesh of pool) mesh.visible = false
    nextSlot = 0
    return
  }
  if (group && group.parent) group.parent.remove(group)
  group = new THREE.Group()
  group.name = 'bullet-holes'
  group.renderOrder = 3
  scene.add(group)
  groupScene = scene
  pool.length = 0
  nextSlot = 0
  const geo = new THREE.PlaneGeometry(HOLE_SIZE, HOLE_SIZE)
  for (let i = 0; i < HOLE_POOL; i++) {
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ visible: false }))
    mesh.visible = false
    mesh.renderOrder = 3
    mesh.matrixAutoUpdate = false
    group.add(mesh)
    pool.push(mesh)
  }
}

/** Stamp one bullet hole at a viewer-space hit (point + face normal). */
export function spawnBulletHole(
  scene: THREE.Scene, point: THREE.Vector3, normal: THREE.Vector3,
  surface: string | null,
) {
  if (!group || groupScene !== scene) resetBulletHoles(scene)
  void familyMaterials(surfaceFamily(surface)).then(mats => {
    if (!group || !mats.length) return
    const mesh = pool[nextSlot++ % HOLE_POOL]!
    mesh.material = mats[Math.floor(Math.random() * mats.length)]!
    // Mesh.lookAt points +Z at the target, so aim along +normal to make the
    // FrontSide quad face OUT into the room (not into the wall). Then a random
    // roll so consecutive hits don't tile the same texture rotation.
    const target = point.clone().addScaledVector(normal, 1)
    mesh.position.copy(point).addScaledVector(normal, HOLE_OFFSET)
    mesh.up.copy(Math.abs(normal.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0))
    mesh.lookAt(target)
    mesh.rotateZ(Math.random() * Math.PI * 2)
    mesh.updateMatrix()
    mesh.matrixWorldNeedsUpdate = true
    mesh.visible = true
  })
}

/** Count of live (visible) holes — for the debug overlay. */
export function liveBulletHoleCount(): number {
  return group ? pool.reduce((n, m) => n + (m.visible ? 1 : 0), 0) : 0
}
