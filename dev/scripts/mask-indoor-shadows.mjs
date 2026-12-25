#!/usr/bin/env node
import { rename, unlink, writeFile } from 'node:fs/promises'
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { MeshoptDecoder } from 'meshoptimizer'
import * as THREE from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import sharp from 'sharp'

const MAP = process.argv[2]
if (MAP !== 'de_mirage') throw new Error('Usage: node dev/scripts/mask-indoor-shadows.mjs de_mirage')

const ROOT = new URL('../assets/maps/', import.meta.url)
const GLB_PATH = new URL(`${MAP}.glb`, ROOT)
const SHADOW_PATH = new URL(`${MAP}.shadows.webp`, ROOT)
const TEMP_PATH = `${SHADOW_PATH.pathname}.verified.tmp`
const WIDTH = 2048
const HEIGHT = 2048
const OPEN_SKY_CHECKS = 20
const MAX_RAY_DISTANCE = 12000
const FLOOR_MATERIAL_RE = /(floor|ground|tile|sand|concrete|pavement|brick|stone|road)/i
const EXCLUDED_FLOOR_RE = /(decal|overlay|stain|trim|stair|step)/i
const EXCLUDED_OCCLUDER_RE = /(decal|overlay|stain|graffiti|glass|window|sky.?box|transparent)/i

await MeshoptDecoder.ready
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder })
const document = await io.read(GLB_PATH.pathname)
const scene = document.getRoot().listScenes()[0]
if (!scene) throw new Error(`${MAP}.glb has no scene`)

const sunDir = scene.getExtras()?.sun?.dir
if (!Array.isArray(sunDir) || sunDir.length < 3) throw new Error('scene.extras.sun.dir is missing')
const toSun = new THREE.Vector3(-sunDir[0], -sunDir[1], -sunDir[2]).normalize()

const decoded = new WeakMap()
function decode(accessor) {
  let result = decoded.get(accessor)
  if (result) return result
  const count = accessor.getCount()
  const size = accessor.getElementSize()
  result = new Float32Array(count * size)
  const target = []
  for (let i = 0; i < count; i++) {
    accessor.getElement(i, target)
    for (let c = 0; c < size; c++) result[i * size + c] = target[c]
  }
  decoded.set(accessor, result)
  return result
}

const primitives = []
const boundsMin = new THREE.Vector3(Infinity, Infinity, Infinity)
const boundsMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
let vertexCount = 0
let indexCount = 0
let opaqueTriangleCount = 0
let uv1TriangleCount = 0
const boundPoint = new THREE.Vector3()
const boundValues = []
scene.traverse(node => {
  const mesh = node.getMesh()
  if (!mesh) return
  const matrix = new THREE.Matrix4().fromArray(node.getWorldMatrix())
  for (const primitive of mesh.listPrimitives()) {
    const position = primitive.getAttribute('POSITION')
    if (!position || position.getElementSize() !== 3) continue
    const positions = decode(position)
    for (let i = 0; i < position.getCount(); i++) {
      position.getElement(i, boundValues)
      boundPoint.set(boundValues[0], boundValues[1], boundValues[2]).applyMatrix4(matrix)
      boundsMin.min(boundPoint)
      boundsMax.max(boundPoint)
    }

    if ((primitive.getMode() ?? 4) !== 4) continue
    const material = primitive.getMaterial()
    const materialName = material?.getName() ?? ''
    const nodeName = node.getName() ?? ''
    if (material && material.getAlphaMode() !== 'OPAQUE') continue
    if (material?.getBaseColorFactor()?.[3] < 0.999) continue
    if (EXCLUDED_OCCLUDER_RE.test(`${nodeName} ${materialName}`)) continue

    const index = primitive.getIndices()
    const count = index?.getCount() ?? position.getCount()
    if (count < 3) continue
    const uv1 = primitive.getAttribute('TEXCOORD_1')
    const record = {
      positions,
      positionCount: position.getCount(),
      indices: index ? decode(index) : null,
      indexCount: count,
      uv1: uv1 && uv1.getElementSize() >= 2 ? decode(uv1) : null,
      uvCount: uv1?.getElementSize() ?? 0,
      matrix,
      vertexOffset: vertexCount,
      materialName,
    }
    primitives.push(record)
    vertexCount += record.positionCount
    indexCount += count
    opaqueTriangleCount += Math.floor(count / 3)
    if (record.uv1) uv1TriangleCount += Math.floor(count / 3)
  }
})
if (!primitives.length) throw new Error('No opaque triangle primitives found')
console.log(`World-space AABB: min ${JSON.stringify(boundsMin.toArray())}, max ${JSON.stringify(boundsMax.toArray())}`)
console.log(`Opaque primitives: ${primitives.length}; triangles: ${opaqueTriangleCount}; UV1 triangles: ${uv1TriangleCount}`)
console.log(`Sun direction toward sky: [${toSun.toArray().map(v => v.toFixed(5)).join(', ')}]`)

const worldPositions = new Float32Array(vertexCount * 3)
const worldIndices = new Uint32Array(indexCount)
const local = new THREE.Vector3()
let vertexWrite = 0
let indexWrite = 0
for (const primitive of primitives) {
  const { positions, positionCount, indices, indexCount: count, matrix, vertexOffset } = primitive
  for (let i = 0; i < positionCount; i++) {
    local.fromArray(positions, i * 3).applyMatrix4(matrix)
    const offset = (vertexOffset + i) * 3
    worldPositions[offset] = local.x
    worldPositions[offset + 1] = local.y
    worldPositions[offset + 2] = local.z
  }
  for (let i = 0; i < count; i++) worldIndices[indexWrite++] = vertexOffset + (indices ? indices[i] : i)
  vertexWrite += positionCount
}
if (vertexWrite !== vertexCount || indexWrite !== indexCount) throw new Error('Internal geometry count mismatch')
const bvhGeometry = new THREE.BufferGeometry()
bvhGeometry.setAttribute('position', new THREE.BufferAttribute(worldPositions, 3))
bvhGeometry.setIndex(new THREE.BufferAttribute(worldIndices, 1))
console.log('Building one opaque-world MeshBVH (targetLeafSize: 16)...')
const bvh = new MeshBVH(bvhGeometry, { targetLeafSize: 16, verbose: false })

const { data: shadowData, info } = await sharp(SHADOW_PATH.pathname)
  .greyscale()
  .raw()
  .toBuffer({ resolveWithObject: true })
if (info.width !== WIDTH || info.height !== HEIGHT || info.channels !== 1) {
  throw new Error(`Expected ${WIDTH}x${HEIGHT} grayscale atlas; got ${info.width}x${info.height}, ${info.channels} channels`)
}
const shadows = new Uint8Array(shadowData)
const before = new Uint8Array(shadows)
const ray = new THREE.Ray()
const rayOrigin = new THREE.Vector3()
const point = new THREE.Vector3()
const a = new THREE.Vector3()
const b = new THREE.Vector3()
const c = new THREE.Vector3()
const faceNormal = new THREE.Vector3()
const edge1 = new THREE.Vector3()
const edge2 = new THREE.Vector3()
const up = new THREE.Vector3(0, 1, 0)
function getWorldVertex(primitive, vertex, target) {
  return target.fromArray(worldPositions, (primitive.vertexOffset + vertex) * 3)
}
function getUV(primitive, index, target) {
  const offset = index * primitive.uvCount
  target[0] = primitive.uv1[offset]
  target[1] = primitive.uv1[offset + 1]
}
function triangle(primitive, i) {
  const ia = primitive.indices ? primitive.indices[i] : i
  const ib = primitive.indices ? primitive.indices[i + 1] : i + 1
  const ic = primitive.indices ? primitive.indices[i + 2] : i + 2
  getWorldVertex(primitive, ia, a)
  getWorldVertex(primitive, ib, b)
  getWorldVertex(primitive, ic, c)
  faceNormal.crossVectors(edge1.subVectors(b, a), edge2.subVectors(c, a))
  if (faceNormal.lengthSq() < 1e-16) return null
  faceNormal.normalize()
  return { ia, ib, ic }
}
function barycentricSetup(uvA, uvB, uvC) {
  const ax = uvA[0] * WIDTH, ay = uvA[1] * HEIGHT
  const bx = uvB[0] * WIDTH, by = uvB[1] * HEIGHT
  const cx = uvC[0] * WIDTH, cy = uvC[1] * HEIGHT
  const determinant = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
  if (Math.abs(determinant) < 1e-12) return null
  const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)))
  const maxX = Math.min(WIDTH - 1, Math.floor(Math.max(ax, bx, cx)))
  const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)))
  const maxY = Math.min(HEIGHT - 1, Math.floor(Math.max(ay, by, cy)))
  if (minX > maxX || minY > maxY) return null
  return { ax, ay, bx, by, cx, cy, determinant, minX, maxX, minY, maxY }
}
const uvA = [0, 0], uvB = [0, 0], uvC = [0, 0]

// Establish that the BVH and the sun direction really report open sky before masking.
let openSkyRayPasses = 0
let openSkyCandidates = 0
for (const primitive of primitives) {
  if (!primitive.uv1 || !FLOOR_MATERIAL_RE.test(primitive.materialName) || EXCLUDED_FLOOR_RE.test(primitive.materialName)) continue
  for (let i = 0; i + 2 < primitive.indexCount && openSkyRayPasses < OPEN_SKY_CHECKS; i += 3) {
    const ids = triangle(primitive, i)
    if (!ids) continue
    const areaXZ = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x)) * 0.5
    if (areaXZ <= 20 || faceNormal.y <= 0.9 || faceNormal.dot(toSun) <= 0) continue
    point.copy(a).add(b).add(c).multiplyScalar(1 / 3)
    rayOrigin.copy(point).addScaledVector(up, 0.5)
    ray.set(rayOrigin, up)
    if (bvh.raycastFirst(ray, THREE.DoubleSide, 0.5, 512)) continue
    openSkyCandidates++
    rayOrigin.copy(point).addScaledVector(faceNormal, 0.5)
    ray.set(rayOrigin, toSun)
    if (!bvh.raycastFirst(ray, THREE.DoubleSide, 0.5, MAX_RAY_DISTANCE)) openSkyRayPasses++
  }
  if (openSkyRayPasses >= OPEN_SKY_CHECKS) break
}
console.log(`Open-sky ray checks: ${openSkyRayPasses}/${OPEN_SKY_CHECKS} passed (${openSkyCandidates} upward-open candidates checked)`)
if (openSkyRayPasses < OPEN_SKY_CHECKS) throw new Error(`Only ${openSkyRayPasses}/${OPEN_SKY_CHECKS} open-sky sun rays passed; atlas left untouched`)

function atlasValue(uvx, uvy, buffer) {
  const x = Math.max(0, Math.min(WIDTH - 1, Math.floor(uvx * WIDTH)))
  const y = Math.max(0, Math.min(HEIGHT - 1, Math.floor(uvy * HEIGHT)))
  return buffer[y * WIDTH + x]
}
function proxyStatistics(buffer) {
  const roof = []
  const open = []
  let proxyTriangles = 0
  for (const primitive of primitives) {
    if (!primitive.uv1 || !FLOOR_MATERIAL_RE.test(primitive.materialName) || EXCLUDED_FLOOR_RE.test(primitive.materialName)) continue
    for (let i = 0; i + 2 < primitive.indexCount; i += 3) {
      const ids = triangle(primitive, i)
      if (!ids) continue
      const areaXZ = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x)) * 0.5
      if (areaXZ <= 20 || faceNormal.y <= 0.9) continue
      getUV(primitive, ids.ia, uvA)
      getUV(primitive, ids.ib, uvB)
      getUV(primitive, ids.ic, uvC)
      const raster = barycentricSetup(uvA, uvB, uvC)
      if (!raster) continue

      proxyTriangles++
      const { ax, ay, bx, by, cx, cy, determinant, minX, maxX, minY, maxY } = raster
      // Classify each texel on its own overhead ray: a floor triangle can reach
      // outside the roof, and those texels are sunlit by design.
      for (let y = minY; y <= maxY; y++) {
        const py = y + 0.5
        for (let x = minX; x <= maxX; x++) {
          const px = x + 0.5
          const wa = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / determinant
          const wb = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / determinant
          const wc = 1 - wa - wb
          if (wa < -1e-8 || wb < -1e-8 || wc < -1e-8) continue
          point.set(
            a.x * wa + b.x * wb + c.x * wc,
            a.y * wa + b.y * wb + c.y * wc,
            a.z * wa + b.z * wb + c.z * wc,
          )
          rayOrigin.copy(point).addScaledVector(up, 0.5)
          ray.set(rayOrigin, up)
          const overhead = bvh.raycastFirst(ray, THREE.DoubleSide, 0.5, 512)
          rayOrigin.copy(point).addScaledVector(faceNormal, 0.5)
          ray.set(rayOrigin, toSun)
          const sunBlocked = !!bvh.raycastFirst(ray, THREE.DoubleSide, 0.5, MAX_RAY_DISTANCE)
          if (overhead?.face?.normal?.y < -0.9) {
            // A texel under a roof must be occluded in the atlas.
            if (sunBlocked) roof.push(buffer[y * WIDTH + x])
          } else if (!overhead && !sunBlocked) {
            // A texel with clear sky above and a clear sun ray must be sunlit.
            open.push(buffer[y * WIDTH + x])
          }
        }
      }
    }
  }
  function summarize(values) {
    if (!values.length) return { count: 0, mean: null, p25: null, median: null, p75: null }
    const sorted = [...values].sort((x, y) => x - y)
    return {
      count: values.length,
      mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      p25: sorted[Math.floor((sorted.length - 1) * 0.25)],
      median: sorted[Math.floor((sorted.length - 1) * 0.5)],
      p75: sorted[Math.floor((sorted.length - 1) * 0.75)],
    }
  }
  return { floorTriangles: proxyTriangles, roofProxy: summarize(roof), openProxy: summarize(open) }
}
function validateStats(stats, stage) {
  if (!stats.roofProxy.count || !stats.openProxy.count) throw new Error(`${stage}: roof/open proxy has no samples`)
  if (!(stats.roofProxy.mean > 235)) throw new Error(`${stage}: roof-proxy mean ${stats.roofProxy.mean.toFixed(2)} is not above 235/255`)
  if (!(stats.openProxy.mean < 165)) throw new Error(`${stage}: open-proxy mean ${stats.openProxy.mean.toFixed(2)} is not below 165/255`)
}

const beforeStats = proxyStatistics(before)
let testedPixels = 0
let rayHits = 0
let changedPixels = 0
const triangleCount = primitives.reduce((sum, primitive) => sum + (primitive.uv1 ? Math.floor(primitive.indexCount / 3) : 0), 0)
let processedTriangles = 0
for (const primitive of primitives) {
  if (!primitive.uv1 || !FLOOR_MATERIAL_RE.test(primitive.materialName) || EXCLUDED_FLOOR_RE.test(primitive.materialName)) continue
  for (let i = 0; i + 2 < primitive.indexCount; i += 3) {
    const ids = triangle(primitive, i)
    if (!ids) continue
    const areaXZ = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x)) * 0.5
    if (areaXZ <= 20 || faceNormal.y <= 0.9) continue
    getUV(primitive, ids.ia, uvA)
    getUV(primitive, ids.ib, uvB)
    getUV(primitive, ids.ic, uvC)
    const raster = barycentricSetup(uvA, uvB, uvC)
    if (!raster) continue
    const { ax, ay, bx, by, cx, cy, determinant, minX, maxX, minY, maxY } = raster
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5
      for (let x = minX; x <= maxX; x++) {
        const pixel = y * WIDTH + x
        if (shadows[pixel] === 255) continue
        const px = x + 0.5
        const wa = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / determinant
        const wb = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / determinant
        const wc = 1 - wa - wb
        if (wa < -1e-8 || wb < -1e-8 || wc < -1e-8) continue
        testedPixels++
        point.set(
          a.x * wa + b.x * wb + c.x * wc,
          a.y * wa + b.y * wb + c.y * wc,
          a.z * wa + b.z * wb + c.z * wc,
        )
        rayOrigin.copy(point).addScaledVector(faceNormal, 0.5)
        ray.set(rayOrigin, toSun)
        if (bvh.raycastFirst(ray, THREE.DoubleSide, 0.5, MAX_RAY_DISTANCE)) {
          if (shadows[pixel] !== 255) changedPixels++
          shadows[pixel] = 255
          rayHits++
        }
      }
    }
    processedTriangles++
  }
  if (processedTriangles && processedTriangles % 100000 === 0) {
    console.log(`Rasterized ${processedTriangles}/${triangleCount} UV1 triangles...`)
  }
}

const afterStats = proxyStatistics(shadows)
for (let i = 0; i < shadows.length; i++) {
  if (shadows[i] < before[i]) throw new Error(`Texel ${i} got darker (${before[i]} -> ${shadows[i]}); the mask must only add occlusion`)
}
console.log(`Rasterized ${processedTriangles} UV1 triangles; ${testedPixels} visible shadow samples ray-tested; ${rayHits} rays hit opaque geometry; ${changedPixels} atlas texels marked occluded.`)
console.log('Roof/open shadow proxies (grayscale 0-255):')
console.log('  before:', JSON.stringify(beforeStats))
console.log('  after: ', JSON.stringify(afterStats))
validateStats(afterStats, 'In-memory mask validation')

// Encode losslessly and check decoded sample values too; do not replace the source
// until every threshold has passed.
const encoded = await sharp(Buffer.from(shadows), { raw: { width: WIDTH, height: HEIGHT, channels: 1 } })
  .webp({ lossless: true })
  .toBuffer()
const { data: savedData, info: savedInfo } = await sharp(encoded)
  .greyscale()
  .raw()
  .toBuffer({ resolveWithObject: true })
if (savedInfo.width !== WIDTH || savedInfo.height !== HEIGHT || savedInfo.channels !== 1) {
  throw new Error('Encoded WebP dimensions/channels changed; atlas left untouched')
}
const savedStats = proxyStatistics(new Uint8Array(savedData))
validateStats(savedStats, 'Encoded WebP validation')
await writeFile(TEMP_PATH, encoded)
try {
  await rename(TEMP_PATH, SHADOW_PATH.pathname)
} catch (error) {
  await unlink(TEMP_PATH).catch(() => {})
  throw error
}
console.log('  saved: ', JSON.stringify(savedStats))
console.log(`Saved verified ${SHADOW_PATH.pathname} (lossless WebP)`)
