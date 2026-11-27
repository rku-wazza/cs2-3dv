/**
 * Pack a complete first-person viewmodel GLB from the CS2 export:
 *
 *   node pack-viewmodel.mjs <weaponModelDir> <viewmodelClipsDir> <out.glb>
 *
 * The first-person clip files (animation/anims/viewmodel/<cat>/<gun>/*.gltf)
 * each contain the FULL combined rig — arms skeleton (root_motion/wpn/
 * arm_/finger_) AND the weapon hierarchy (weapon/weapon_offset/slide/
 * magazine/trigger/muzzle) — with both skins defined but meshes stripped.
 *
 * Strategy: the IDLE clip document is the template — its skeleton, rest
 * pose, skins (inverse-bind matrices baked for the animated pose) and idle
 * animation become the RENDERED rig. Real meshes (arms 82-joint skin,
 * weapon body, magazine) are merged in and RE-SKINNED onto the template's
 * smaller skins: joint indices are remapped by name (the FP rig drops the
 * twist/body/aim bones; their weight transfers to the nearest animated
 * ancestor). Every other clip's animations are copied with channels
 * re-targeted at the template's skeleton nodes by name, so three.js's
 * name-based mixer drives the rendered bones.
 */
import * as THREE from 'three'
import { NodeIO } from '@gltf-transform/core'
import { mergeDocuments, dedup, prune } from '@gltf-transform/functions'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import fs from 'node:fs'
import path from 'node:path'

const [modelDir, clipsDir, outPath] = process.argv.slice(2)
// VM_PACK_MODE: 'full' (one self-contained GLB — legacy), 'arms' (shared
// arms.glb: both arm sets + the full skeleton, no weapon, no clips),
// 'weapon' (weapon meshes + clips only; re-binds onto arms.glb at runtime).
const PACK_MODE = process.env.VM_PACK_MODE ?? 'full'
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)

// ---- the template: a full-rig clip document (idle preferred) --------------
const clipFiles = fs.readdirSync(clipsDir).filter(f => f.endsWith('.gltf'))
const idleFile = clipFiles.find(f => /^idle[_.]/.test(f)) ?? clipFiles[0]
const doc = await io.read(path.join(clipsDir, idleFile))

function skinWith(d, jointName) {
  for (const skin of d.getRoot().listSkins()) {
    if (skin.listJoints().some(j => j.getName() === jointName)) return skin
  }
  return null
}
function skinWithAny(d, jointNames) {
  const base = (n) => n.replace(/_[lr]$/, '')
  for (const skin of d.getRoot().listSkins()) {
    const names = new Set(skin.listJoints().map(j => base(j.getName())))
    if (jointNames.some(j => names.has(j))) return skin
  }
  return null
}
const templateArmsSkin = skinWith(doc, 'arm_upper_L')
// The weapon skin's part bones vary per gun (slide/bolt/clip/hammer…);
// only the shared root names are guaranteed.
const templateWeaponSkin = skinWithAny(doc, ['slide', 'bolt', 'clip', 'magazine', 'muzzle', 'trigger', 'hammer', 'econ'])
if (!templateArmsSkin || !templateWeaponSkin) throw new Error('template skins not found')
// Magazine bone: 'magazine' on most guns, 'clip' on pistols.
const weaponJointNames = templateWeaponSkin.listJoints().map(j => j.getName())
const magBone = weaponJointNames.includes('magazine') ? 'magazine' : (weaponJointNames.includes('clip') ? 'clip' : null)
const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0]
let bodyMagVerts = 0

// The clip rig keeps the weapon hierarchy as a scene-root SIBLING of the
// arms rig, but the engine attaches the weapon to the arms rig's 'wpn'
// attach node at runtime (that is where the hands grip it). Re-parent the
// weapon root under 'wpn' CARRYING ITS AUTHORED WORLD TRANSFORM: local
// under wpn = inv(wpn world) * weapon-root world. Skipping the composition
// drops the arms root_motion's built-in orientation (Source 2 convention)
// and the gun renders twisted ~120° inside the rig (barrel up).
// (All pack modes need this: the arms doc's weapon-chain nodes must sit
// under the 'wpn' mount bone so weapon GLBs re-bound onto this skeleton
// follow the mount.)
if (true) {
  const wpn = doc.getRoot().listNodes().find(n => n.getName() === 'wpn')
  const weaponRoot = scene.listChildren().find(n => n.getName() !== 'viewmodel' && !/empty/.test(n.getName()))
  if (wpn && weaponRoot) {
    const worldOf = (node) => {
      const chain = []
      for (let n = node; n; n = n.listParents().find(p => p.propertyType === 'Node')) chain.unshift(n)
      const m = new THREE.Matrix4()
      for (const n of chain) {
        const t = n.getTranslation() ?? [0, 0, 0]
        const r = n.getRotation() ?? [0, 0, 0, 1]
        const s = n.getScale() ?? [1, 1, 1]
        m.multiply(new THREE.Matrix4().compose(
          new THREE.Vector3(...t),
          new THREE.Quaternion(...r),
          new THREE.Vector3(...s)))
      }
      return m
    }
    const local = worldOf(wpn).invert().multiply(worldOf(weaponRoot))
    const pos = new THREE.Vector3(); const rot = new THREE.Quaternion(); const scl = new THREE.Vector3()
    local.decompose(pos, rot, scl)
    weaponRoot.setTranslation([pos.x, pos.y, pos.z])
    weaponRoot.setRotation([rot.x, rot.y, rot.z, rot.w])
    if (scl.x !== 1 || scl.y !== 1 || scl.z !== 1) weaponRoot.setScale([scl.x, scl.y, scl.z])
    // The clip decompile relocates 'wpn' to [0.4318,0,0] (the real game
    // weapon-mount offset) while composing the local against the weapon
    // doc's arbitrary scene-root placement cancels it back out (-0.4318).
    // The game attaches the weapon model AT the wpn bone: zero the local
    // translation and let the wpn animation keys carry the position —
    // verified: the user's eye-tuned gx=0.45 ≈ this 0.4318.
    weaponRoot.setTranslation([0, 0, 0])
    wpn.addChild(weaponRoot)
  }
}
// Skins we create during grafting must survive the merged-in cleanup below.
// In arms mode the weapon skin is orphaned (no weapon meshes to bind).
const keepSkins = new Set(PACK_MODE === 'arms' ? [templateArmsSkin] : [templateArmsSkin, templateWeaponSkin])

/** Re-skin every primitive of a mesh onto the template joints.
 *  remap[k] = template joint index for vertex joint value k (source NODE
 *  index), or -1 (weight dropped). Ancestor fallback is already baked in.
 *  Returns the set of vertex indices with NO mapped joint weight — these
 *  belong to body pieces the first-person rig doesn't carry (holster,
 *  legs…). The game's compiler deletes them; we cut their triangles. */
/** mergeDocuments fingerprints accessors by content; two prims of one mesh
 *  can end up sharing one JOINTS_0 accessor even though the source prims
 *  used different joints (bare_arm vs glove). Reskinning one prim then
 *  overwrites the other's values — so clone any accessor shared across
 *  prims before touching it. */
function detachSharedAttributes(mesh) {
  const prims = mesh.listPrimitives()
  const owners = new Map()
  for (const prim of prims) {
    for (const sem of prim.listSemantics()) {
      const acc = prim.getAttribute(sem)
      if (!acc) continue
      if (owners.has(acc)) {
        const copy = doc.createAccessor(acc.getName() + '_clone')
          .setType(acc.getType()).setArray(acc.getArray().slice())
        prim.setAttribute(sem, copy)
      } else owners.set(acc, prim)
    }
    const idx = prim.getIndices()
    if (idx && owners.has(idx)) {
      const copy = doc.createAccessor(idx.getName() + '_clone')
        .setType(idx.getType()).setArray(idx.getArray().slice())
      prim.setIndices(copy)
    } else if (idx) owners.set(idx, prim)
  }
}

function reskin(prim, remap, tplCount) {
  const joints = prim.getAttribute('JOINTS_0')
  const weights = prim.getAttribute('WEIGHTS_0')
  if (!joints || !weights) return new Set()
  const J = joints.getElementSize()
  const W = weights.getElementSize()
  const n = joints.getCount()
  const orphaned = new Set()
  for (let v = 0; v < n; v++) {
    const jv = joints.getElement(v, new Array(J))
    const wv = weights.getElement(v, new Array(W))
    const acc = new Array(tplCount).fill(0)
    for (let k = 0; k < J; k++) {
      const w = wv[k] ?? 0
      if (!w) continue
      const idx = (jv[k] < remap.length) ? remap[jv[k]] : -1
      if (idx >= 0) acc[idx] += w
    }
    // Keep the 4 strongest; renormalise. Vertices whose mapped weight is a
    // small fraction of the original (holster/strap pieces skinned mostly to
    // body bones the FP rig doesn't have) would deform into stretched blobs
    // — treat them as orphans like the game's compiler does.
    const pairs = acc.map((w, i) => [w, i]).filter(p => p[0] > 0)
      .sort((a, b) => b[0] - a[0]).slice(0, 4)
    const mappedTotal = pairs.reduce((s, p) => s + p[0], 0)
    const rawTotal = wv.reduce((s, w) => s + (w || 0), 0)
    let sum = mappedTotal
    if (!sum || mappedTotal < 0.35 * rawTotal) {
      // Orphaned: its triangles get dropped; zero the skin data so no
      // out-of-range joint index survives in the buffer.
      orphaned.add(v)
      joints.setElement(v, [0, 0, 0, 0])
      weights.setElement(v, [0, 0, 0, 0])
      continue
    }
    const newJ = [0, 0, 0, 0], newW = [0, 0, 0, 0]
    pairs.forEach(([w, i], k) => { newJ[k] = i; newW[k] = w / sum })
    joints.setElement(v, newJ)
    weights.setElement(v, newW)
  }
  return orphaned
}

/** Drop every triangle that touches a vertex in `orphaned`, re-binding the
 *  primitive's index accessor to a compacted copy. */
function dropOrphanedTriangles(prim, orphaned) {
  if (!orphaned.size) return
  let indices = prim.getIndices()
  const old = indices ? Array.from(indices.getElement(0, []), undefined) : null
  if (!indices) {
    // Non-indexed primitive: build an index list from vertex order.
    const cnt = prim.getAttribute('POSITION').getCount()
    indices = doc.createAccessor('idx_tmp').setType('SCALAR').setArray(
      new Uint32Array(Array.from({ length: cnt }, (_, i) => i)))
    prim.setIndices(indices)
  }
  const src = indices.getElement(0, []).length === undefined ? null : null
  const count = indices.getCount()
  const kept = []
  for (let t = 0; t < count; t += 3) {
    const a = indices.getElement(t, [0])[0]
    const b = indices.getElement(t + 1, [0])[0]
    const c = indices.getElement(t + 2, [0])[0]
    if (orphaned.has(a) || orphaned.has(b) || orphaned.has(c)) continue
    kept.push(a, b, c)
  }
  const arr = (kept.length / 3 === count / 3)
    ? indices.getArray()
    : (kept.length ? new Uint32Array(kept) : new Uint32Array(0))
  const keptAcc = doc.createAccessor('idx_' + orphaned.size)
    .setType('SCALAR').setArray(arr)
  keptAcc.setBuffer(indices.getBuffer())
  prim.setIndices(keptAcc)
  indices.dispose()
}

/** Merge one mesh doc, re-skin its meshes onto templateSkin, attach mesh
 *  nodes to the scene root, drop the merged-in skin + skeleton clones. */
async function graftMesh(meshDocPath, templateSkin, refNames, skinKind, opts = {}) {
  const src = await io.read(meshDocPath)
  const srcSkin = skinWith(src, refNames[0]) ?? src.getRoot().listSkins()[0]
  if (!srcSkin) {
    // Unskinned static mesh (e.g. the magazine). Its vertices are authored
    // in the same space as the body doc, so skin it rigidly onto one
    // template bone (opts.staticBone): it follows that bone's animation
    // (the mag drops out during reload) instead of clipping through the
    // weapon.
    let meshNode = null
    for (const n of src.getRoot().listNodes()) if (n.getMesh()) { meshNode = n; break }
    if (!meshNode) throw new Error('no mesh in ' + meshDocPath)
    const before = doc.getRoot().listNodes().length
    await mergeDocuments(doc, src)
    const mergedIn = doc.getRoot().listNodes().slice(before)
    if (!opts.staticBone || !opts.worldMap) {
      const parentName = (meshNode.listParents().find(p => p.propertyType !== 'Root'))?.getName()
      const host = parentName
        ? doc.getRoot().listNodes().slice(0, before).find(x => x.getName() === parentName)
        : null
      let attached = false
      for (const n of mergedIn) {
        if (!n.getMesh()) continue
        if (host) host.addChild(n)
        else scene.addChild(n)
        attached = true
      }
      if (!attached) throw new Error('no static mesh grafted from ' + meshDocPath)
      for (const n of mergedIn) { if (!n.getMesh()) n.dispose() }
      return
    }
    const templateNodes0 = templateSkin.listJoints()
    const boneIdx = templateNodes0.findIndex(n => n.getName() === opts.staticBone)
    if (boneIdx < 0) throw new Error('static bone ' + opts.staticBone + ' not in template skin')
    const srcBoneWorld = opts.worldMap.get(opts.staticBone)
    if (!srcBoneWorld) throw new Error('no source rest world for ' + opts.staticBone)
    const graftedSkin = doc.createSkin()
    for (const jn of templateNodes0) graftedSkin.addJoint(jn)
    const ibmData = new Float32Array(templateNodes0.length * 16)
    for (let i = 0; i < templateNodes0.length; i++) {
      const inv = (i === boneIdx) ? srcBoneWorld.clone().invert() : new THREE.Matrix4()
      for (let k = 0; k < 16; k++) ibmData[i * 16 + k] = inv.elements[k]
    }
    graftedSkin.setInverseBindMatrices(doc.createAccessor('ibm_' + skinKind)
      .setType('MAT4').setArray(ibmData))
    keepSkins.add(graftedSkin)
    const cnt = meshNode.getMesh().listPrimitives()[0].getAttribute('POSITION').getCount()
    const jArr = new Uint8Array(cnt * 4); const wArr = new Float32Array(cnt * 4)
    for (let i = 0; i < cnt; i++) { jArr[i * 4] = boneIdx; wArr[i * 4] = 1 }
    const jAcc = doc.createAccessor('joints_' + skinKind).setType('VEC4').setArray(jArr)
    const wAcc = doc.createAccessor('weights_' + skinKind).setType('VEC4').setArray(wArr)
    let attached = false
    for (const n of mergedIn) {
      if (!n.getMesh()) continue
      for (const prim of n.getMesh().listPrimitives()) {
        prim.setAttribute('JOINTS_0', jAcc)
        prim.setAttribute('WEIGHTS_0', wAcc)
      }
      n.setSkin(graftedSkin)
      scene.addChild(n)
      attached = true
    }
    if (!attached) throw new Error('no static mesh grafted from ' + meshDocPath)
    for (const n of mergedIn) { if (!n.getMesh()) n.dispose() }
    return
  }
  const templateNodes = templateSkin.listJoints()
  // The Source 2 export indexes vertex JOINTS_0 values by NODE index (not
  // the skin's joint list), so build the mapping over the node graph:
  // vertex joint value v -> source node v -> name -> template joint index.
  const templateByName = new Map(templateNodes.map((n, i) => [n.getName(), i]))
  const srcNodeList = src.getRoot().listNodes()
  const parentNode = new Map()
  for (const jn of srcNodeList) {
    for (const c of jn.listChildren()) parentNode.set(c, jn)
  }
  // Vertex JOINTS_0 values index the SOURCE SKIN's joint list (standard
  // glTF: accessor value k = skin.joints[k]). Building the remap over the
  // node list instead shifted every bone assignment by one entry — hands,
  // fingers and twist regions followed neighbour bones and sheared into
  // bent tubes, and the root_motion weights were dropped entirely.
  const srcSkinJoints = srcSkin.listJoints()
  const remap = srcSkinJoints.map(jn => {
    let mapped = templateByName.get(jn.getName())
    // Twist bones (e.g. arm_lower_L_TWIST1) sit as siblings of the bone
    // they twist and the FP template has none — map by name prefix.
    if (mapped == null && jn.getName().includes('TWIST')) {
      mapped = templateByName.get(jn.getName().split('_TWIST')[0]) ?? null
    }
    let node = jn
    let guard = 0
    // Unmapped joint (body/aim bones the FP rig doesn't carry): transfer
    // the weight to the nearest mapped ancestor.
    while (mapped == null && guard++ < 20) {
      const p = parentNode.get(node)
      if (!p) break
      node = p
      mapped = templateByName.get(node.getName())
    }
    return mapped ?? -1
  })
  const before = doc.getRoot().listNodes().length
  const animsBefore = new Set(doc.getRoot().listAnimations())
  await mergeDocuments(doc, src)
  // Character model docs (CT arms) carry their whole animation library —
  // thousands of AG2 graph clips that would bloat every weapon GLB with
  // ~880k orphaned keyframe accessors unless their channels, samplers AND
  // accessors are disposed (disposing the animation alone keeps them).
  if (opts.dropAnims) {
    const keepAcc = new Set()
    for (const a of doc.getRoot().listAnimations()) {
      if (!animsBefore.has(a)) continue
      for (const s of a.listSamplers()) {
        const i = s.getInput(), o = s.getOutput()
        if (i) keepAcc.add(i)
        if (o) keepAcc.add(o)
      }
    }
    const dead = new Set()
    for (const a of doc.getRoot().listAnimations()) {
      if (animsBefore.has(a)) continue
      for (const ch of a.listChannels()) dead.add(ch)
      for (const s of a.listSamplers()) {
        dead.add(s)
        const i = s.getInput(), o = s.getOutput()
        if (i && !keepAcc.has(i)) dead.add(i)
        if (o && !keepAcc.has(o)) dead.add(o)
      }
      dead.add(a)
    }
    for (const x of dead) x.dispose()
  }
  const mergedIn = doc.getRoot().listNodes().slice(before)
  // Compute inverse-bind matrices from the SOURCE doc's own rest pose —
  // unambiguous regardless of the exporter's joint/node ordering.
  const world = new Map()
  {
    const roots = srcNodeList.filter(n => !parentNode.get(n))
    
    const walk = (node, parentM) => {
      const t = node.getTranslation()
      const r = node.getRotation()
      const sc = node.getScale()
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(t[0], t[1], t[2]),
        new THREE.Quaternion(r[0], r[1], r[2], r[3]),
        new THREE.Vector3(sc[0], sc[1], sc[2]))
      const wm = parentM ? parentM.clone().multiply(m) : m.clone()
      world.set(node.getName(), wm)
      for (const c of node.listChildren()) walk(c, wm)
    }
    for (const r of roots) walk(r, null)
  }
  if (opts.saveWorldMap) opts.saveWorldMap(world)
  let grafted = 0
  const hasNonLegacy = mergedIn.some(n => {
    const mesh = n.getMesh()
    if (!mesh || !n.getSkin()) return false
    return !/legacy/i.test(n.getName()) && !/legacy/i.test(mesh.getName())
  })
  for (const n of mergedIn) {
    const mesh = n.getMesh()
    if (!mesh || !n.getSkin()) continue
    if (/empty_mesh_reference/.test(mesh.getName()) || /empty_mesh_reference/.test(n.getName())) {
      n.setMesh(null); n.setSkin(null); mesh.dispose(); n.dispose(); continue
    }
    // The export carries HD + legacy body variants; the game renders only
    // one. Drop the _legacy variant so the variants don't z-fight — but
    // only when a non-legacy variant exists in the same doc: the knife
    // exports ship ONLY the legacy mesh (weapon_knife_*.body_legacy), and
    // dropping it left every knife without geometry.
    if ((/legacy/i.test(n.getName()) || /legacy/i.test(mesh.getName())) && hasNonLegacy) {
      n.setMesh(null); n.setSkin(null); mesh.dispose(); n.dispose(); continue
    }
    // Optional graft filter (e.g. the SAS character doc carries the whole
    // body plus dozens of weapon placeholder cubes — only graft its
    // first-person arm meshes).
    if (opts.meshFilter && !opts.meshFilter.test(mesh.getName()) && !opts.meshFilter.test(n.getName())) {
      n.setMesh(null); n.setSkin(null); mesh.dispose(); n.dispose(); continue
    }
    // Per-graft skin: template joints (the animated skeleton) + IBM rows
    // computed from the source rest pose (the pose the vertices were
    // authored against).
    const graftedSkin = doc.createSkin()
    for (const jn of templateNodes) graftedSkin.addJoint(jn)
    const ibmData = new Float32Array(templateNodes.length * 16)
    const ident = new THREE.Matrix4()
    for (let i = 0; i < templateNodes.length; i++) {
      const w = world.get(templateNodes[i].getName())
      const W = w ?? ident
      const e = W.clone().invert().elements
      for (let k = 0; k < 16; k++) ibmData[i * 16 + k] = e[k]
    }
    const ibm = doc.createAccessor('ibm_' + skinKind)
      .setType('MAT4')
      .setArray(ibmData)
    graftedSkin.setInverseBindMatrices(ibm)
    keepSkins.add(graftedSkin)
    n.setSkin(graftedSkin)
    detachSharedAttributes(mesh)
    for (const prim of mesh.listPrimitives()) {
      const orphaned = reskin(prim, remap, templateNodes.length)
      dropOrphanedTriangles(prim, orphaned)
    }
    scene.addChild(n)
    // Tag CT arm grafts so the runtime can switch arm sets by team.
    if (skinKind === 'ctarms') n.setName('ct_' + n.getName())
    grafted++
  }
  // Does the body doc already carry the magazine (clip/magazine-weighted
  // verts)? The decompiler exports the mag TWICE — integrated in body_hd
  // AND as a separate _mag doc with its own bind offset. Both follow the
  // mag bone during reload and drift apart into TWO visible magazines.
  // The game renders one: the body's own, riding the mag bone. Record the
  // count so the caller can skip the redundant _mag grafts.
  if (skinKind === 'weapon' && !opts.staticBone && magBone) {
    const mi = templateNodes.findIndex(n => n.getName() === magBone)
    if (mi >= 0) {
      let magVerts = 0
      for (const n of mergedIn) {
        const mesh = n.getMesh()
        if (!mesh || !n.getSkin()) continue
        for (const prim of mesh.listPrimitives()) {
          const si = prim.getAttribute('JOINTS_0')
          const w = prim.getAttribute('WEIGHTS_0')
          if (!si || !w) continue
          for (let v = 0; v < si.getCount(); v++) {
            if (si.getScalar(v * 4) === mi && w.getScalar(v * 4) > 0.5) magVerts++
          }
        }
      }
      bodyMagVerts = magVerts
    }
  }
  if (!grafted) throw new Error('no skinned mesh node grafted from ' + meshDocPath)
  // Drop the merged-in skin and its joint-node clones (not referenced any
  // more). KEEP the grafted mesh nodes (they carry the real geometry).
  // Disposing a skin keeps its IBM accessor — dispose that too (the CT
  // doc merges 65 skins' matrices, ~36 MB of orphaned data otherwise).
  const keptIbms = new Set()
  for (const skin of keepSkins) {
    const ibm = skin.getInverseBindMatrices()
    if (ibm) keptIbms.add(ibm)
  }
  for (const skin of doc.getRoot().listSkins().slice()) {
    if (keepSkins.has(skin)) continue
    const ibm = skin.getInverseBindMatrices()
    skin.dispose()
    if (ibm && !keptIbms.has(ibm)) ibm.dispose()
  }
  for (const n of mergedIn) {
    if (n.getMesh()) continue
    n.setMesh(null)
    n.setSkin(null)
    n.dispose()
  }
}

/** The app (viewmodel.ts) drives clips by normalized names ('shoot',
 *  'reload', 'idle', 'draw', 'inventory_inspect', 'dropped'). The weapon
 *  model docs embed their own weapon-only clips under those names — the
 *  FULL first-person clips (arms + weapon) must win them, so model-doc
 *  clips get a 'model_' prefix before the FP clips are merged. Source FP
 *  clips are named <anim>_<gun>; map by base name, keeping the original
 *  name on collision. */
const MODEL_DOC_CLIP = /^(shoot|reload|draw|idle|dropped|inventory_|lookat|bolt|shell|mag)/
const usedNormNames = new Set()
function normalizeClipName(raw) {
  const base = raw.split('/').pop() || raw
  const pri = [
    [/^shoot1/, 'shoot'],
    [/^shoot_left1|^shoot_right1/, 'shoot'],
    [/^reload_silent/, 'reload_silent'],
    [/^reload/, 'reload'],
    [/^idle(?=$|_|\d)/, 'idle'],  // knives use idle1_<knife>/idle2_<knife>
    [/^draw/, 'draw'],
    [/^lookat01/, 'inventory_inspect'],
    [/^dropped/, 'dropped'],
  ]
  for (const [re, name] of pri) {
    if (re.test(base)) {
      if (usedNormNames.has(name)) return base // collision: keep source name
      usedNormNames.add(name)
      return name
    }
  }
  return base
}
const templateClips = new Set()
{
  // Normalize the template doc's own idle animation first.
  for (const a of doc.getRoot().listAnimations()) {
    const norm = normalizeClipName(a.getName())
    a.setName(norm)
    templateClips.add(norm)
  }
}

const armsPath = path.join(modelDir, '..', 'shared', 'arms', 'weapon_arms.gltf')
const gltfs = fs.readdirSync(modelDir).filter(f => f.endsWith('.gltf') && !/_physics\.gltf$/.test(f))
const bodyGltf = gltfs.filter(f => !/_mag\.gltf$/.test(f))
  .sort((a, b) => (a.startsWith('weapon_') ? -1 : 1) - (b.startsWith('weapon_') ? -1 : 1))[0]
const magGltfs = gltfs.filter(f => /_mag\.gltf$/.test(f))
const armsRef = templateArmsSkin.listJoints().map(j => j.getName())
const weaponRef = templateWeaponSkin.listJoints().map(j => j.getName())
if (PACK_MODE !== 'weapon') await graftMesh(armsPath, templateArmsSkin, armsRef, 'arms')
// CT arm set: the SAS first-person arms (bare arm + hardknuckle gloves +
// sleeve), taken from the WORKING variant export — the base ctm_sas.gltf
// is broken (its buffer byteLength overruns the .bin, the FP meshes'
// JOINTS/WEIGHTS index a joint table the export never writes, and the
// real vertex data sits unrecoverable in a compressed tail region),
// while ctm_sas_variantf.gltf exports clean: byteLengths match, weights
// sum to 1, joint indices ≤ 73 within the 94-joint arm skin. Tagged
// 'ct_' so the runtime shows T or CT arms by team.
const ctArmsPath = process.env.CT_ARMS_GLTF
  ?? path.join(modelDir, '..', '..', '..', 'agents', 'models', 'ctm_sas', 'ctm_sas_variantf.gltf')
if (PACK_MODE !== 'weapon' && fs.existsSync(ctArmsPath)) {
  await graftMesh(ctArmsPath, templateArmsSkin, armsRef, 'ctarms', {
    dropAnims: true,
    meshFilter: /firstperson/,
  })
  // The variantf sleeve material paints the UKMTP camo pattern; the game's
  // DEFAULT SAS look is the base sleeve_ctm_sas material (blue/grey UK
  // shirt sleeves). All sleeve variants share the same mesh UVs — swap the
  // grafted sleeve prims onto a material with the default color texture,
  // keeping variantf's normal/occlusion maps (identical files).
  {
    const defaultSleevePng = process.env.SLEEVE_SAS_COLOR
      ?? path.join(modelDir, '..', '..', '..', 'characters', 'models', 'ctm_sas', 'sleeve', 'materials', 'sleeve_sas_color.png')
    if (fs.existsSync(defaultSleevePng)) {
      const sleeves = []
      for (const mesh of doc.getRoot().listMeshes()) {
        if (!/firstperson_sleeves/i.test(mesh.getName())) continue
        for (const prim of mesh.listPrimitives()) sleeves.push(prim)
      }
      const variantMat = sleeves[0]?.getMaterial()
      if (variantMat && /^sleeve_ctm_sas_variant/.test(variantMat.getName() ?? '')) {
        const tex = doc.createTexture('sleeve_sas_color')
          .setImage(fs.readFileSync(defaultSleevePng), 'image/png')
          .setMimeType('image/png')
        const mat = doc.createMaterial('sleeve_ctm_sas')
        mat.setBaseColorFactor(variantMat.getBaseColorFactor())
        mat.setBaseColorTexture(tex)
        mat.setNormalTexture(variantMat.getNormalTexture())
        mat.setMetallicRoughnessTexture(variantMat.getMetallicRoughnessTexture())
        mat.setOcclusionTexture(variantMat.getOcclusionTexture())
        mat.setMetallicFactor(variantMat.getMetallicFactor())
        mat.setRoughnessFactor(variantMat.getRoughnessFactor())
        for (const prim of sleeves) prim.setMaterial(mat)
        console.log('sleeve material: variantf UKMTP -> default sleeve_sas_color')
      }
    } else {
      console.log('default sleeve texture not found - keeping variantf camo sleeves')
    }
  }
} else {
  console.log('no CT arms export found - packing T arms only')
}
let weaponWorld = null
if (PACK_MODE !== 'arms') {
await graftMesh(path.join(modelDir, bodyGltf), templateWeaponSkin, weaponRef, 'weapon',
  { saveWorldMap: (m) => { weaponWorld = m } })
if (magBone && bodyMagVerts >= 500) {
  // The body doc already carries the mag (clip/magazine-skinned, rides the
  // mag bone) — the separate _mag doc is a duplicate with a second bind
  // offset that drifts apart from the body's mag during reloads.
  console.log(`skip _mag graft (body already carries ${bodyMagVerts} mag verts)`)
} else if (magBone) {
  for (const f of magGltfs) await graftMesh(path.join(modelDir, f), templateWeaponSkin, weaponRef, 'weapon',
    { staticBone: magBone, worldMap: weaponWorld })
} else {
  for (const f of magGltfs) await graftMesh(path.join(modelDir, f), templateWeaponSkin, weaponRef, 'weapon')
}
}

// ---- bring in every other clip's animations, re-targeted -------------------
// (arms mode ships no animations — the per-weapon GLBs carry the clips.)
if (PACK_MODE === 'arms') {
  for (const a of doc.getRoot().listAnimations()) a.dispose()
  // Orphaned skins beyond the kept set (the weapon skin has no meshes to
  // bind in arms mode).
  for (const skin of doc.getRoot().listSkins().slice()) {
    if (!keepSkins.has(skin)) skin.dispose()
  }
}
// The weapon model doc embedded weapon-only clips (shoot/reload/…) —
// prefix them so the full-rig FP clips own the normalized names.
for (const a of doc.getRoot().listAnimations()) {
  const base = a.getName().split('/').pop() || a.getName()
  if (MODEL_DOC_CLIP.test(base) && !base.startsWith('model_') && !templateClips.has(base)) a.setName('model_' + base)
}
for (const f of (PACK_MODE === 'arms' ? [] : clipFiles)) {
  if (f === idleFile) continue
  const clip = await io.read(path.join(clipsDir, f))
  const clipNodes = clip.getRoot().listNodes()
  const clipNodeNames = clipNodes.map(n => n.getName())
  const before = doc.getRoot().listNodes().length
  const animsBefore = doc.getRoot().listAnimations().length
  await mergeDocuments(doc, clip)
  const mergedIn = doc.getRoot().listNodes().slice(before)
  const mergedAnims = doc.getRoot().listAnimations().slice(animsBefore)
  const originalName = new Map()
  mergedIn.forEach((n, i) => { if (i < clipNodes.length) originalName.set(n, clipNodeNames[i]) })
  const templateByName = new Map(doc.getRoot().listNodes().slice(0, before).map(n => [n.getName(), n]))
  for (const anim of mergedAnims) {
    const copy = doc.createAnimation(normalizeClipName(anim.getName()))
    for (const channel of anim.listChannels()) {
      const target = channel.getTargetNode()
      const name = target ? originalName.get(target) : null
      const tpl = name ? templateByName.get(name) : null
      if (!tpl) continue
      const srcSampler = channel.getSampler()
      const sampler = doc.createAnimationSampler()
        .setInput(srcSampler.getInput())
        .setOutput(srcSampler.getOutput())
        .setInterpolation(srcSampler.getInterpolation())
      copy.addSampler(sampler)
      const ch = doc.createAnimationChannel()
        .setTargetPath(channel.getTargetPath())
        .setTargetNode(tpl)
        .setSampler(sampler)
      copy.addChannel(ch)
    }
    if (!copy.listChannels().length) copy.dispose()
    anim.dispose()
  }
  for (const skin of doc.getRoot().listSkins().slice()) {
    if (!keepSkins.has(skin)) skin.dispose()
  }
  for (const n of mergedIn) {
    n.setMesh(null)
    n.setSkin(null)
    n.dispose()
  }
}

// ---- weapon-chain frame fix ----------------------------------------------
// The Source 2 Viewer clip decompile re-bases the skeleton (it puts a
// constant 120° twist on 'root_motion' and moves 'wpn' to x=0.4318) but
// leaves the WEAPON-chain animation keys in the original un-twisted frame.
// Applying them as-is corrupts every weapon motion: the reload's ~45°
// muzzle-up swing renders as a flat ~13° wobble with a nose-down dip.
// Fix: for the reload clips (verified frame-by-frame against real CS2
// reload footage; the idle/draw/shoot keys are already consistent as-is)
// pre-multiply each weapon-root rotation key by the inverse twist.
{
  const wpnNode = doc.getRoot().listNodes().find(n => n.getName() === 'wpn')
  const weaponChain = new Set()
  if (wpnNode) {
    const walk = (n) => { weaponChain.add(n); for (const c of n.listChildren()) walk(c) }
    walk(wpnNode)
  }
  const rm = doc.getRoot().listNodes().find(n => n.getName() === 'root_motion')
  const qr = new THREE.Quaternion(...((rm?.getRotation()) ?? [0, 0, 0, 1]))
  const Cinv = new THREE.Quaternion(-qr.x, -qr.y, -qr.z, qr.w) // inverse twist
  // No conjugation: the decompiled keys, applied as-is, start the reload
  // from the idle carry pose (matching CS2 footage — the FP reload keeps
  // the gun in the carry pose while the HANDS do the mag work). Earlier
  // conjugation experiments (left/right multiply, deep bones, all clips)
  // all moved the base pose away from the carry pose — the apparent
  // "missing swing" was the mag-in-hand motion, not the gun's.
  const fixClips = new Set([])
  for (const a of doc.getRoot().listAnimations()) {
    if (!fixClips.has(a.getName())) continue
    for (const ch of a.listChannels()) {
      const t = ch.getTargetNode()
      // Only the wpn node's rotation keys need the frame fix (verified
      // frame-by-frame against CS2 reload footage); conjugating the deep
      // weapon-chain bones breaks the mag's bind (giant detached mag),
      // conjugating the whole chain or the translations flings the gun
      // off-frame.
      if (t !== wpnNode || ch.getTargetPath() !== 'rotation') continue
      const src = ch.getSampler()
      const inArr = Array.from(src.getInput().getArray())
      const outArr = Array.from(src.getOutput().getArray())
      for (let i = 0; i < outArr.length; i += 4) {
        const q = new THREE.Quaternion(outArr[i], outArr[i + 1], outArr[i + 2], outArr[i + 3])
        const p = q
        outArr[i] = p.x; outArr[i + 1] = p.y; outArr[i + 2] = p.z; outArr[i + 3] = p.w
      }
      const inAcc = doc.createAccessor().setType('SCALAR').setArray(new Float32Array(inArr))
      const outAcc = doc.createAccessor().setType('VEC4').setArray(new Float32Array(outArr))
      const sampler = doc.createAnimationSampler().setInput(inAcc).setOutput(outAcc).setInterpolation(src.getInterpolation())
      a.addSampler(sampler)
      ch.setSampler(sampler)
      if (!a.listChannels().some(c => c.getSampler() === src)) src.dispose()
    }
  }
}

// Drop materials, textures and images that no surviving real mesh needs.
// Character-doc grafts (CT arms) merge the whole model's material library —
// body/head/legs textures would bloat every weapon GLB by ~100 MB without
// this. Clip-placeholder meshes keep their own 'skeleton_material' and the
// character's body materials alive, so the keep list is built from the
// REAL meshes only: skinned meshes (our grafts) and the weapon body.
{
  const isPlaceholder = (mesh) => {
    for (const prim of mesh.listPrimitives()) if (prim.getMaterial()) {
      const m = prim.getMaterial().getName() ?? ''
      if (!/^skeleton_material$/.test(m)) return false
    }
    return true
  }
  const usedMats = new Set()
  for (const mesh of doc.getRoot().listMeshes()) {
    if (isPlaceholder(mesh)) continue
    for (const prim of mesh.listPrimitives()) {
      const m = prim.getMaterial()
      if (m) usedMats.add(m)
    }
  }
  for (const mat of doc.getRoot().listMaterials()) {
    if (!usedMats.has(mat)) mat.dispose()
  }
  // Textures referenced by any surviving material stay; the rest go
  // (their image bytes die with them — in this gltf-transform version the
  // texture itself holds the image, there are no separate Image nodes).
  const usedTex = new Set()
  for (const mat of doc.getRoot().listMaterials()) {
    for (const tex of [mat.getBaseColorTexture(), mat.getNormalTexture(), mat.getMetallicRoughnessTexture(), mat.getOcclusionTexture(), mat.getEmissiveTexture()]) {
      if (tex) usedTex.add(tex)
    }
  }
  for (const tex of doc.getRoot().listTextures()) {
    if (!usedTex.has(tex)) tex.dispose()
  }
}

// Single buffer for GLB, then drop unused properties.
// Also drop the extra scenes brought in by mergeDocuments — three.js parses
// every scene, and the merged clip scenes only carry stripped placeholders.
for (const s of doc.getRoot().listScenes().slice()) {
  if (s !== scene) s.dispose()
}
const bufs = doc.getRoot().listBuffers()
if (bufs.length > 1) {
  const target = bufs[0]
  for (const acc of doc.getRoot().listAccessors()) acc.setBuffer(target)
  for (const b of bufs.slice(1)) b.dispose()
}
// Drop the 'empty_mesh_reference' placeholder meshes the rig carries
// (a few probe vertices weighted onto bone 0; the game uses them as rig
// sanity markers, we don't need them and they render as stray dots).
for (const n of doc.getRoot().listNodes()) {
  const mesh = n.getMesh()
  if (mesh && /empty_mesh_reference/.test(mesh.getName() + '|' + n.getName())) {
    n.setMesh(null); n.setSkin(null); n.dispose()
  }
}
await dedup(doc); await prune(doc)
// Repack into a fresh buffer: disposed accessors' bytes still sit in the
// merged array (the GLB writer serializes the whole array). Moving every
// surviving accessor into a new buffer keeps only referenced data.
{
  const oldBufs = doc.getRoot().listBuffers()
  const fresh = doc.createBuffer()
  for (const acc of doc.getRoot().listAccessors()) acc.setBuffer(fresh)
  for (const b of oldBufs) b.dispose()
}
await io.write(outPath, doc)
console.log(`packed ${outPath}: ${fs.statSync(outPath).size} bytes, ${doc.getRoot().listAnimations().length} animations`)
