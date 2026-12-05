// Scene engine shell: SceneApi (per-scene handles the render loop touches)
// and SceneRuntime (per-frame React-driven state). The controller itself
// lands here as the extraction continues.
import * as THREE from 'three'
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { ViewmodelManager } from '../viewmodel'
import type { ChunkPvs, DetailCullEntry } from '../mapChunks'
import type { SilhouetteRig } from './xray'
import type { Round, PlayerState, PlayerConnectionEvent, GameEvent } from '../schema'
import type { RoundMeta, GrenadePath } from '../schema'

export type ThrowRow = { roundIndex: number; meta: RoundMeta; path: GrenadePath; index: number }
export type SmokeCloud = { mesh: THREE.Mesh; start: number; end: number }

export type SceneApi = { scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; controls: OrbitControls; mesh: THREE.Object3D | null; collisionMesh: THREE.Mesh | null; player: THREE.Mesh; playerGroup: THREE.Group; playerMeshes: Map<string, THREE.Mesh>; trajectories: THREE.Group; projectile: THREE.Mesh; projectileModels: Map<string, THREE.Mesh>; projectilePool: Map<string, THREE.Object3D>; smokes: SmokeCloud[]; raf: number; lastFrameAt:number; lastMode:string; invalidate:()=>void; viewmodel: ViewmodelManager | null; vmCamera: THREE.PerspectiveCamera; labelPlayers: PlayerState[]; labelFollowId: string; labelFollowedSide: 'CT'|'T'|null; labelNames: Map<string,{name:string;compColor?:number}>; bombCarrierId: string|undefined; lastDemoT: number; lastVmFov: number; hideViewmodelForScope: boolean; bombMesh: THREE.Group; bombGlow: THREE.Sprite|null; kitTemplate: THREE.Mesh|null; kitMeshes: Map<string, THREE.Group>; detailCullMeshes: DetailCullEntry[]; pvs: ChunkPvs|null; vmScene: THREE.Scene; sil: SilhouetteRig }
export type SceneRuntime = { round?: Round; row?: ThrowRow; timeRef: React.MutableRefObject<number>; cameraMode: string; followId: string; playing: boolean; speed:number; fpsEnabled:boolean; xrayEnabled:boolean; lookOffset:React.MutableRefObject<{yaw:number;pitch:number}>; movementKeys:React.MutableRefObject<Set<string>>; connectionHistory:Map<string,PlayerConnectionEvent[]>; demoTickRate:number; zoomEventCache?: { round: Round; index: Map<string, GameEvent[]> } }
