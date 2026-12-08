// 2D player label pass: billboarded name/equipment badges rendered into the
// hudScene/hudCamera ortho overlay. Icons rasterize once into offscreen
// canvases; badges and sprites are pooled; occlusion is a BVH raycast cached
// per player on a staggered cadence. All caches dispose via disposeLabels()
// on scene unmount (StrictMode-safe: everything recreates lazily).
import * as THREE from 'three'
import type { SceneApi, SceneRuntime } from '../scene/engine'
import type { PlayerState } from '../schema'
import { equipmentIcon, rosterGun } from './hudShared'

const camUp = new THREE.Vector3(0, 1, 0)

// Per-player label occlusion cache: the BVH wall ray is the expensive part
// of the label pass, and it only gates a boolean. While playing, each
// player's ray is re-checked on a ~57 ms cadence staggered across frames
// (at most LABEL_OCCLUSION_BUDGET raycasts per drawn frame); seek and x-ray
// toggles clear the cache so labels snap back instantly. Paused frames
// raycast directly (invalidate-driven one-shots, no budget needed).
type LabelOcclusion = { checkedAt: number; occluded: boolean }
const labelOcclusionCache = new Map<string, LabelOcclusion>()
const LABEL_OCCLUSION_INTERVAL_MS = 57
const LABEL_OCCLUSION_BUDGET = 3
export let labelOcclusionBudget = 0
export function clearLabelOcclusion() { labelOcclusionCache.clear() }
const labelHits: THREE.Intersection[] = []

const labelWorld = new THREE.Vector3()
const labelTarget = new THREE.Vector3()
const labelDir = new THREE.Vector3()
const labelRaycaster = new THREE.Raycaster()
labelRaycaster.firstHitOnly = true

const LABEL_CT_COLOR = '#74b8ff'
const LABEL_T_COLOR = '#f2c94c'

// One rasterized offscreen canvas per icon src; the 2D label pass blits it
// onto the label canvas. SVG sources rasterize once here instead of paying
// WebKit's per-drawImage SVG decode every frame. The on-disk SVGs already
// fill with white, so the blit yields crisp icons (2× oversampled).
const labelIconCache = new Map<string, HTMLCanvasElement | null | false>()
// Cached rasterized equipment icon. Contract: HTMLCanvasElement = ready,
// null = still decoding, false = permanently failed (so badge builders can
// distinguish "render provisionally and retry" from "drop this slot").
function getLabelIcon(src: string, onLoad?: () => void): HTMLCanvasElement | null | false {
  let canvas = labelIconCache.get(src)
  if (canvas !== undefined) return canvas
  const img = new Image()
  const rasterize = () => {
    const c = document.createElement('canvas')
    c.width = Math.max(1, img.naturalWidth * 2)
    c.height = Math.max(1, img.naturalHeight * 2)
    const g = c.getContext('2d')
    if (g) g.drawImage(img, 0, 0, c.width, c.height)
    labelIconCache.set(src, g ? c : false)
    onLoad?.()
  }
  img.onload = rasterize
  img.onerror = () => labelIconCache.set(src, false)
  img.src = src
  labelIconCache.set(src, null) // pending decode
  return null
}

// Pre-rendered outlined player-name sprites: stroking + filling a name is
// two text ops over possibly-long glyph paths per player per frame. Cache an
// offscreen canvas per (steamId, side, name) — the drawn name never changes
// within one — and blit it instead. Cheap because a name label is only
// ever drawn in two colors (CT/T).
const LABEL_NAME_FONT = '500 13px Arial, sans-serif'
// Row 2 vertical anchor: the name's ALPHABETIC baseline. Sits cleanly above
// the health text ('100%' bottoms at y=-9, 11px font, top ≈ -17) and below
// the icon strip (bottoms at -41).
const LABEL_NAME_BASELINE = -26
const labelNameCache = new Map<string, HTMLCanvasElement | null>()
type NameSprite = HTMLCanvasElement & { baselineOffset?: number }
function getLabelNameSprite(name: string, color: string): HTMLCanvasElement | null {
  const key = `${color}|${name}`
  let cached = labelNameCache.get(key)
  if (cached !== undefined) return cached
  const measure = document.createElement('canvas').getContext('2d')
  if (!measure) { labelNameCache.set(key, null); return null }
  measure.font = LABEL_NAME_FONT
  const lineWidth = 2.5
  const pad = lineWidth + 1
  const m = measure.measureText(name)
  // Exact metrics: size the sprite to the INK extents (ascent/descent) plus
  // stroke pad, and remember where the alphabetic baseline sits inside it so
  // the blit lands the glyphs exactly on LABEL_NAME_BASELINE.
  const ascent = Math.ceil(m.actualBoundingBoxAscent)
  const descent = Math.ceil(m.actualBoundingBoxDescent)
  const w = Math.ceil(m.width) + pad * 2
  const h = ascent + descent + pad * 2
  const baselineOffset = pad + ascent
  if (w <= pad * 2 || w > 1024) { labelNameCache.set(key, null); return null }
  const sprite = document.createElement('canvas') as NameSprite
  sprite.width = w; sprite.height = h
  const sctx = sprite.getContext('2d')
  if (!sctx) { labelNameCache.set(key, null); return null }
  sctx.font = LABEL_NAME_FONT
  sctx.lineJoin = 'round'
  sctx.miterLimit = 2
  sctx.textAlign = 'center'
  sctx.textBaseline = 'alphabetic'
  sctx.lineWidth = lineWidth
  sctx.strokeStyle = '#000000'
  sctx.strokeText(name, w / 2, baselineOffset)
  sctx.fillStyle = color
  sctx.fillText(name, w / 2, baselineOffset)
  sprite.baselineOffset = baselineOffset
  labelNameCache.set(key, sprite)
  return sprite
}

// Cached/staggered occlusion check for one label (see the cache block above).
// Returns true when the label must be hidden behind a wall. When the frame's
// raycast budget is exhausted or the cached value is still fresh, the stale
// boolean is kept for that player (refreshed on a later frame).
export function labelOccluded(api: SceneApi, runtime: SceneRuntime, state: PlayerState, cam: THREE.PerspectiveCamera): boolean {
  if (!api.mesh) return false
  const now = performance.now()
  const cached = labelOcclusionCache.get(state.steamId)
  if (runtime.playing && cached && now - cached.checkedAt < LABEL_OCCLUSION_INTERVAL_MS) return cached.occluded
  let occluded = false
  labelTarget.set(state.x, state.z + 56 - 18 * (state.duck ?? 0), -state.y)
  labelDir.copy(labelTarget).sub(cam.position)
  const rayDist = labelDir.length()
  if (rayDist > 0.001) {
    if (runtime.playing && labelOcclusionBudget <= 0) return cached?.occluded ?? false
    labelOcclusionBudget--
    labelDir.multiplyScalar(1 / rayDist)
    labelRaycaster.set(cam.position, labelDir)
    labelRaycaster.far = rayDist - 12
    labelHits.length = 0
    // One BVH traversal against the merged solid collision mesh (falls
    // back to the full map for the legacy mesh.bin.gz loader).
    const hits = labelRaycaster.intersectObject(api.collisionMesh ?? api.mesh, true, labelHits)
    labelRaycaster.far = Infinity
    occluded = hits.length > 0 && hits[0].distance < rayDist - 12
  }
  labelOcclusionCache.set(state.steamId, { checkedAt: now, occluded })
  return occluded
}

// ============================================================================
// Player label HUD — pre-rendered badges on THREE.Sprite in a tiny ortho
// pass. The old path cleared + redrew a full-viewport 1364x766 2D canvas
// every frame (≈2.4 ms CPU + a ~4 MB/frame WebKitGTK layer composite).
// Now each player's WHOLE badge (▼ + hp% + name + equipment strip) renders
// once into a small cached offscreen canvas keyed by the player's discrete
// state, uploaded as a CanvasTexture on a pooled Sprite; the per-frame work
// is one projection + one position/scale write per visible player.
// ============================================================================
type LabelBadge = { canvas: HTMLCanvasElement; texture: THREE.CanvasTexture; w: number; h: number }
const labelBadgeCache = new Map<string, LabelBadge>()
const LABEL_BADGE_CACHE_MAX = 64
// Per-steamId scratch badge for the provisional window (an equipment icon is
// still decoding): re-rendered + re-uploaded each frame, never cached.
const labelScratchBadges = new Map<string, LabelBadge>()
type LabelSpriteEntry = { sprite: THREE.Sprite; material: THREE.SpriteMaterial; key: string }
const labelSpritePool = new Map<string, LabelSpriteEntry>()
export const hudScene = new THREE.Scene()
export const hudCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10)
/** The label badge sprites' ortho frustum — single copy shared with
 *  engine.ts (the resize handler writes it; a duplicated module `let` here
 *  stayed {w:0,h:0} forever and killed every label). */
export const hudViewport = { w: 0, h: 0 }

// Paints one badge at 2× into `canvas`: origin = the ▼ tip at
// bottom-center, identical local layout to the old per-frame 2D path
// (rows at -9 / -26 / -41).
function paintLabelBadge(canvas: HTMLCanvasElement, state: PlayerState, color: string, name: string, icons: { img: HTMLCanvasElement; h: number; w: number }[], nameSprite: HTMLCanvasElement | null) {
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  // 2× supersample; the tip sits 1 local unit above the bottom edge.
  ctx.setTransform(2, 0, 0, 2, canvas.width / 2, canvas.height - 2)
  ctx.lineJoin = 'round'
  ctx.miterLimit = 2
  ctx.textAlign = 'center'
  // Row 4 — ▼ marker, tip touching the head anchor.
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(-4.5, -6)
  ctx.lineTo(4.5, -6)
  ctx.closePath()
  ctx.lineWidth = 1.5
  ctx.strokeStyle = '#000000'
  ctx.stroke()
  ctx.fillStyle = color
  ctx.fill()
  // Row 3 — health percentage.
  const hp = Math.max(0, Math.min(100, Math.round(state.health)))
  ctx.font = '500 11px Arial, sans-serif'
  ctx.textBaseline = 'bottom'
  ctx.lineWidth = 2
  ctx.strokeStyle = '#000000'
  ctx.strokeText(`${hp}%`, 0, -9)
  ctx.fillStyle = hp <= 25 ? '#ff4d4d' : '#d6e6f5'
  ctx.fillText(`${hp}%`, 0, -9)
  // Row 2 — name blitted from the cached outlined sprite.
  if (nameSprite) {
    const baseline = (nameSprite as NameSprite).baselineOffset ?? nameSprite.height / 2
    ctx.drawImage(nameSprite, -nameSprite.width / 2, LABEL_NAME_BASELINE - baseline)
  }
  // Row 1 — equipment icon strip (defuser/C4 · grenades · main gun).
  if (icons.length) {
    let totalWidth = 0
    for (const icon of icons) { icon.w = icon.h * (icon.img.width / icon.img.height); totalWidth += icon.w }
    totalWidth += 3 * (icons.length - 1)
    let x = -totalWidth / 2
    for (const icon of icons) {
      ctx.drawImage(icon.img, x, -41 - icon.h, icon.w, icon.h)
      x += icon.w + 3
    }
  }
}

function badgeTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.minFilter = THREE.LinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.generateMipmaps = false
  return tex
}

export function updatePlayerLabels(api: SceneApi, runtime: SceneRuntime) {
  const w = hudViewport.w, h = hudViewport.h
  if (!w || !h) return
  if (hudCamera.right !== w / 2) {
    hudCamera.left = -w / 2; hudCamera.right = w / 2
    hudCamera.top = h / 2; hudCamera.bottom = -h / 2
    hudCamera.updateProjectionMatrix()
  }
  const mode = runtime.cameraMode
  const followedId = api.labelFollowId
  const followedSide = api.labelFollowedSide
  const cam = api.camera
  const bombCarrierId = api.bombCarrierId
  // Per-frame raycast budget for the staggered occlusion cache.
  labelOcclusionBudget = LABEL_OCCLUSION_BUDGET
  const shown = new Set<string>()
  for (const state of api.labelPlayers) {
    if (!state.alive) continue
    if (mode === 'pov' && state.steamId === followedId) continue

    // Head anchor in world space; reused for projection and distance scale.
    // Crouch-aware head anchor: 75u standing -> 57u fully crouched.
    labelTarget.set(state.x, state.z + 75 - 18 * (state.duck ?? 0), -state.y)
    const dist = cam.position.distanceTo(labelTarget)
    labelWorld.copy(labelTarget).project(cam)
    if (labelWorld.z > 1 || labelWorld.z < -1) continue
    const ox = labelWorld.x * w / 2, oy = labelWorld.y * h / 2
    // ox/oy are in CENTERED ortho coordinates ([-w/2..+w/2], [-h/2..+h/2]).
  // Comparing them against [0..w] discarded every label left of, or below,
  // the screen centre — labels only "vanished at certain angles" because the
  // player they annotate had swung into that half of the view.
  if (ox < -w / 2 - 140 || ox > w / 2 + 140 || oy < -h / 2 - 140 || oy > h / 2 + 140) continue

    // CS2 visibility rule: occluded labels are hidden unless x-ray is on.
    // The wall probe itself is cached/staggered per player while playing.
    if (!runtime.xrayEnabled && api.mesh && (mode !== 'pov' || state.side !== followedSide)) {
      if (labelOccluded(api, runtime, state, cam)) continue
    }
    shown.add(state.steamId)
    const meta = api.labelNames.get(state.steamId)
    const name = meta?.name ?? 'Player'
    const color = state.side === 'CT' ? LABEL_CT_COLOR : LABEL_T_COLOR
    const scale = THREE.MathUtils.clamp(1.15 - (dist - 200) / 2200 * 0.55, 0.55, 1.15)
    // Equipment icon strip sources (defuser/C4 · grenades · main gun) — the
    // src list IS the discrete gear key. false = permanently failed; null =
    // still decoding (the badge renders provisionally until it resolves).
    const iconSrcs: string[] = []
    let provisional = false
    const icons: { img: HTMLCanvasElement; h: number; w: number }[] = []
    const push = (src: string, iconH: number) => {
      iconSrcs.push(src)
      const img = getLabelIcon(src, () => api.invalidate())
      if (img === null) { provisional = true; return }
      if (img === false) return
      icons.push({ img, h: iconH, w: 0 })
    }
    if (state.side === 'CT' && state.defuser) push('/icons/cs2/defuser.svg', 12)
    else if (state.steamId === bombCarrierId || state.weapon === 'C4') push('/icons/cs2/c4.svg', 12)
    for (const g of state.grenades ?? []) { const src = equipmentIcon(g); if (src) push(src, 12) }
    const gun = rosterGun(state)
    if (gun !== '--') { const src = equipmentIcon(gun); if (src) push(src, 14) }
    const nameSprite = getLabelNameSprite(name, color)
    // Badge size: widest row + margin; 58 local units tall, 2× supersampled.
    const nameW = nameSprite?.width ?? 0
    let iconsW = 0
    if (icons.length) {
      iconsW = -3
      for (const icon of icons) iconsW += icon.h * (icon.img.width / icon.img.height) + 3
    }
    const widthLocal = Math.max(30, nameW, iconsW) + 8
    const W = Math.ceil(widthLocal * 2), H = 120
    const key = `${state.side}|${Math.round(state.health)}|${name}|${iconSrcs.join(',')}`
    let entry: LabelSpriteEntry | undefined = labelSpritePool.get(state.steamId)
    if (!entry) {
      const material = new THREE.SpriteMaterial({ transparent: true, depthTest: false, depthWrite: false })
      const sprite = new THREE.Sprite(material)
      sprite.renderOrder = 10
      hudScene.add(sprite)
      entry = { sprite, material, key: '' }
      labelSpritePool.set(state.steamId, entry)
    }
    if (entry.key !== key) {
      entry.key = key
      let badge = labelBadgeCache.get(key)
      if (badge) {
        // LRU refresh
        labelBadgeCache.delete(key); labelBadgeCache.set(key, badge)
        entry.material.map = badge.texture
      } else if (provisional) {
        let scratch = labelScratchBadges.get(state.steamId)
        if (!scratch || scratch.canvas.width !== W) {
          if (scratch) scratch.texture.dispose()
          const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H
          scratch = { canvas, texture: badgeTexture(canvas), w: W, h: H }
          labelScratchBadges.set(state.steamId, scratch)
        }
        paintLabelBadge(scratch.canvas, state, color, name, icons, nameSprite)
        scratch.texture.needsUpdate = true
        entry.material.map = scratch.texture
      } else {
        const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H
        badge = { canvas, texture: badgeTexture(canvas), w: W, h: H }
        paintLabelBadge(canvas, state, color, name, icons, nameSprite)
        labelBadgeCache.set(key, badge)
        while (labelBadgeCache.size > LABEL_BADGE_CACHE_MAX) {
          const oldest = labelBadgeCache.keys().next().value as string | undefined
          if (oldest === undefined) break
          const old = labelBadgeCache.get(oldest)!
          old.texture.dispose()
          labelBadgeCache.delete(oldest)
        }
        entry.material.map = badge.texture
      }
      entry.material.needsUpdate = true
    }

    const cssH = H / 2, cssW = W / 2
    entry.sprite.scale.set(cssW * scale, cssH * scale, 1)
    // The badge's ▼ tip lands on the head anchor: the sprite center sits
    // half a badge height above it (ortho y grows up).
    entry.sprite.position.set(ox, oy + cssH * scale / 2, 0)
    entry.sprite.visible = true
  }
  for (const [steamId, entry] of labelSpritePool) {
    if (!shown.has(steamId)) {
      entry.sprite.visible = false
      entry.key = '' // rebuild the badge on re-show (state may have changed)
    }
  }
}

function firstPointAtOrAfter<T extends {t:number}>(points: readonly T[], time: number) {
  let low=0,high=points.length
  while(low<high){const mid=(low+high)>>>1;if(points[mid].t<time)low=mid+1;else high=mid}
  return low
}

/** Dispose every cached GPU/CPU label resource (scene unmount). The caches
 *  recreate lazily on the next mount, so this is StrictMode-safe. */
export function disposeLabels() {
  labelIconCache.clear()
  labelNameCache.clear()
  for (const badge of labelBadgeCache.values()) badge.texture.dispose()
  labelBadgeCache.clear()
  for (const entry of labelSpritePool.values()) {
    entry.material.map?.dispose()
    entry.material.dispose()
  }
  labelSpritePool.clear()
  labelScratchBadges.clear()
  labelOcclusionCache.clear()
}
