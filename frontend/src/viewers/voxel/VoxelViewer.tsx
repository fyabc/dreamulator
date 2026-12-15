/**
 * Browser-local 3D voxel view (G3): an R3F Canvas over the streamed VXC1 chunks
 * of one refinement window. The Canvas mounts only once the manifest is ready
 * and is keyed by fingerprint, so a window change rebuilds the WebGL context
 * (the StrictMode texture-upload discipline from GlobeViewer).
 *
 * Cameras: orbit (default, drei OrbitControls) and walk (pointer-lock WASD, or
 * drag-look when pointer lock is unavailable — headless capture and touch).
 * Walk clamps the eye to the quantised surface of the finest resident chunk so
 * the camera never clips through rendered blocks; walking on water is declared
 * (no swimming in v1).
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { OrbitControls, PointerLockControls } from '@react-three/drei'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import { useTranslation } from 'react-i18next'
import CrossScaleZoomHint from '../../components/map/CrossScaleZoomHint'
import { createOvershootDetector } from '../map/crossScaleZoom'
import { api } from '../../api/client'
import { recipe } from '../../voxel-core/voxelRecipe.ts'
import { rect } from '../../td-core/tdWindow.ts'
import { VoxelStream, type ResidentChunk } from './voxelStream.ts'
import type { ChunkMesh, MeshBuffers } from './voxelMesher.ts'
import type { BrowserVoxelSource } from './browserVoxelSource.ts'
import { blockAtlas } from './voxelTextures.ts'
import GroundSky from './GroundSky.tsx'
import type { VoxelManifest, VoxelScope } from './voxelTypes.ts'
import type { VoxelMeshReply, VoxelMeshRequest, VoxelWorkerReply } from '../../workers/voxelChunk.worker.ts'

interface Props {
  manifest: VoxelManifest
  scope: VoxelScope
  walk: boolean
  lookDrag: boolean
  autoOrbit: boolean
  onWalkChange: (walk: boolean) => void
  onStale: () => void
  /** Continued wheel-out at max orbit distance crosses back to the region map. */
  onZoomOutPastMax?: () => void
  /** Browser voxel engine (static site / no-tiles fallback); replaces HTTP fetches. */
  localSource?: BrowserVoxelSource
}

const EYE_BLOCKS = 1.62
const WALK_SPEED_MS = 10
const SPRINT_MULT = 3
/** Metres of downward bias per LOD stride, so finer tops win the depth test. */
const LOD_BIAS_M = 0.06

function geometryOf(buffers: MeshBuffers): THREE.BufferGeometry | null {
  if (!buffers.positions.length) return null
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(buffers.positions, 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(buffers.normals, 3))
  geometry.setAttribute('color', new THREE.BufferAttribute(buffers.colors, 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(buffers.uvs, 2))
  return geometry
}

export default function VoxelViewer({ manifest, scope, walk, lookDrag, autoOrbit, onWalkChange, onStale, onZoomOutPastMax, localSource }: Props) {
  const { t } = useTranslation('map')
  const [zoomOutProgress, setZoomOutProgress] = useState(0)
  const spanM = Math.max(manifest.window.spanKm, manifest.window.spanKmY) * 1000
  const fitDistance = (spanM / (2 * Math.tan(THREE.MathUtils.degToRad(20)))) * 1.05
  const targetY = (manifest.baseLandY - manifest.seaLevelY) * manifest.vScale
  return (
    <>
      <Canvas
        key={manifest.fingerprint}
        camera={{ position: [-fitDistance * 0.45, fitDistance * 0.72, fitDistance * 0.62], fov: 40, near: 0.5, far: spanM * 6 }}
        gl={{ antialias: true, logarithmicDepthBuffer: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.0 }}
        style={{ background: '#030308' }}
      >
        <VoxelScene manifest={manifest} scope={scope} walk={walk} lookDrag={lookDrag}
          autoOrbit={autoOrbit} onWalkChange={onWalkChange} onStale={onStale}
          onZoomOutPastMax={onZoomOutPastMax} onZoomOutProgress={setZoomOutProgress}
          localSource={localSource} targetY={targetY} spanM={spanM} />
      </Canvas>
      {onZoomOutPastMax && zoomOutProgress > 0 && (
        <CrossScaleZoomHint label={t('local3d.transitionToRegion')} progress={zoomOutProgress} />
      )}
    </>
  )
}

interface SceneProps extends Props {
  targetY: number
  spanM: number
  onZoomOutProgress: (progress: number) => void
}

function VoxelScene({ manifest, scope, walk, lookDrag, autoOrbit, onWalkChange, onStale, onZoomOutPastMax, onZoomOutProgress, localSource, targetY, spanM }: SceneProps) {
  const { camera, gl } = useThree()
  const rootRef = useRef<THREE.Group>(null)
  const controlsRef = useRef<OrbitControlsImpl>(null)
  const streamRef = useRef<VoxelStream | null>(null)
  const groupsRef = useRef(new Map<string, THREE.Group>())
  const keysRef = useRef(new Set<string>())
  const lastStreamUpdate = useRef(0)
  const overviewReady = useRef(false)
  const firstMeshMarked = useRef(false)
  const walkState = useRef({ yaw: 0, pitch: 0, dragging: false, lastX: 0, lastY: 0 })

  const materials = useMemo(() => {
    const atlas = new THREE.CanvasTexture(blockAtlas().canvas)
    atlas.magFilter = THREE.NearestFilter
    atlas.minFilter = THREE.NearestFilter
    atlas.colorSpace = THREE.SRGBColorSpace
    atlas.generateMipmaps = false
    return {
      atlas,
      solid: new THREE.MeshLambertMaterial({ map: atlas, vertexColors: true }),
      water: new THREE.MeshLambertMaterial({ map: atlas, vertexColors: true, transparent: true, opacity: 0.75, depthWrite: false }),
      plants: new THREE.MeshLambertMaterial({ map: atlas, vertexColors: true, side: THREE.DoubleSide, alphaTest: 0.5 }),
    }
  }, [])
  useEffect(() => () => {
    materials.solid.dispose()
    materials.water.dispose()
    materials.plants.dispose()
    materials.atlas.dispose()
  }, [materials])

  // A small mesher worker pool per scene; replies resolve by requestId. The
  // overview of a large window is ~1000 chunks, so one worker would starve.
  const workersRef = useRef<Worker[]>([])
  const meshWaiters = useRef(new Map<number, (reply: VoxelMeshReply) => void>())
  const nextMeshId = useRef(1)
  const nextWorker = useRef(0)
  useEffect(() => {
    const count = Math.max(2, Math.min(4, (navigator.hardwareConcurrency ?? 4) - 2))
    const workers = Array.from({ length: count }, () =>
      new Worker(new URL('../../workers/voxelChunk.worker.ts', import.meta.url), { type: 'module' }))
    workersRef.current = workers
    for (const worker of workers) {
      worker.onmessage = ({ data }: MessageEvent<VoxelWorkerReply>) => {
        // localChunk replies belong to the browser source, not the mesher waiters.
        if (data.kind === 'localChunk') return
        const waiter = meshWaiters.current.get(data.requestId)
        if (!waiter) return
        meshWaiters.current.delete(data.requestId)
        if (data.kind === 'meshed') waiter(data)
      }
    }
    localSource?.attach(workers)
    return () => {
      for (const worker of workers) worker.terminate()
      workersRef.current = []
      meshWaiters.current.clear()
    }
  }, [localSource])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    overviewReady.current = false
    firstMeshMarked.current = false
    const mesh = (bytes: ArrayBuffer, cx: number, cz: number, lod: number): Promise<ChunkMesh> =>
      new Promise((resolve, reject) => {
        const workers = workersRef.current
        if (!workers.length) { reject(new Error('mesher worker gone')); return }
        const worker = workers[nextWorker.current++ % workers.length]
        const requestId = nextMeshId.current++
        const timer = setTimeout(() => {
          meshWaiters.current.delete(requestId)
          reject(new Error('mesh timeout'))
        }, 30_000)
        meshWaiters.current.set(requestId, (reply) => {
          clearTimeout(timer)
          resolve(reply)
        })
        const request: VoxelMeshRequest = {
          kind: 'mesh', requestId, chunk: bytes, cx, cz, lod,
          vScale: manifest.vScale, hScaleM: manifest.hScaleM, seaLevelY: manifest.seaLevelY,
          blocksX: manifest.blocksX, blocksZ: manifest.blocksZ,
        }
        worker.postMessage(request, { transfer: [bytes] })
      })

    const buildGroup = (entry: ResidentChunk): THREE.Group => {
      const group = new THREE.Group()
      const stride = 2 ** entry.lod
      group.position.y = -LOD_BIAS_M * stride
      const solid = geometryOf(entry.mesh.solid)
      if (solid) group.add(new THREE.Mesh(solid, materials.solid))
      const water = geometryOf(entry.mesh.water)
      if (water) {
        const waterMesh = new THREE.Mesh(water, materials.water)
        waterMesh.renderOrder = 1
        group.add(waterMesh)
      }
      const plants = geometryOf(entry.mesh.plants)
      if (plants) group.add(new THREE.Mesh(plants, materials.plants))
      return group
    }
    const disposeGroup = (group: THREE.Group): void => {
      for (const child of group.children) {
        if (child instanceof THREE.Mesh) child.geometry.dispose()
      }
    }

    const stream = new VoxelStream(manifest, {
      fetchChunk: (lod, cx, cz, signal) => localSource
        ? localSource.chunkBytes(lod, cx, cz)
        : api.getVoxelChunk(scope.world, scope.planet, scope.tier, lod, cz, cx, manifest.fingerprint, scope.branch, signal),
      mesh,
      onAdd: (key, entry) => {
        const group = buildGroup(entry)
        group.visible = entry.visible
        groupsRef.current.set(key, group)
        root.add(group)
        if (!firstMeshMarked.current) {
          firstMeshMarked.current = true
          performance.mark('voxel-first-mesh')
          ;(window as unknown as { __voxelReady?: number }).__voxelReady = performance.now()
        }
      },
      onVisibility: (key, visible) => {
        const group = groupsRef.current.get(key)
        if (group) group.visible = visible
      },
      onRemove: (key) => {
        const group = groupsRef.current.get(key)
        if (!group) return
        root.remove(group)
        disposeGroup(group)
        groupsRef.current.delete(key)
      },
      onStale,
    })
    streamRef.current = stream

    // Progressive first picture: the coarsest LOD streams chunk-by-chunk (the
    // distance gate keeps finer LODs out at overview distance), so terrain
    // appears within a second and fills in centre-out instead of waiting for a
    // whole-window overview encode. The overview endpoint remains for warm
    // single-request loads and the future static/pre-export path.
    overviewReady.current = true

    return () => {
      stream.dispose()
      streamRef.current = null
      for (const group of groupsRef.current.values()) disposeGroup(group)
      groupsRef.current.clear()
    }
  }, [manifest, scope, materials, onStale, localSource])

  // Continued wheel-out at the orbit distance cap crosses back to the region
  // map (the zoom chain's local3d → region step).
  useEffect(() => {
    if (!onZoomOutPastMax) return
    const element = gl.domElement
    const detector = createOvershootDetector()
    let timer: ReturnType<typeof setTimeout> | undefined
    const onWheel = (event: WheelEvent): void => {
      const controls = controlsRef.current
      if (!controls || walk) return
      const atMax = camera.position.distanceTo(controls.target) >= spanM * 2 - 1
      if (event.deltaY > 0 && atMax) {
        const step = detector.push(event.deltaY)
        onZoomOutProgress(step.progress)
        if (timer) clearTimeout(timer)
        if (step.triggered) {
          onZoomOutPastMax()
          onZoomOutProgress(0)
        } else {
          timer = setTimeout(() => onZoomOutProgress(0), 650)
        }
      } else {
        detector.reset()
        onZoomOutProgress(0)
      }
    }
    element.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      element.removeEventListener('wheel', onWheel)
      if (timer) clearTimeout(timer)
    }
  }, [walk, gl, camera, spanM, onZoomOutPastMax, onZoomOutProgress])

  // Walk-mode keyboard state.
  useEffect(() => {
    const down = (event: KeyboardEvent): void => { keysRef.current.add(event.code) }
    const up = (event: KeyboardEvent): void => { keysRef.current.delete(event.code) }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      keysRef.current.clear()
    }
  }, [])

  // Entering walk: step into the window and stand on the ground under the
  // camera. Before any chunk is resident the land percentile is the stand-in
  // height (sea level would put the eye inside the terrain on land windows).
  useEffect(() => {
    if (!walk) return
    const stream = streamRef.current
    const hM = manifest.hScaleM
    const halfX = manifest.blocksX / 2 * hM
    const halfZ = manifest.blocksZ / 2 * hM
    camera.position.x = Math.max(-halfX * 0.98, Math.min(halfX * 0.98, camera.position.x))
    camera.position.z = Math.max(-halfZ * 0.98, Math.min(halfZ * 0.98, camera.position.z))
    const col = camera.position.x / hM + manifest.blocksX / 2
    const row = camera.position.z / hM + manifest.blocksZ / 2
    const ground = stream?.sampleGround(col, row)
    const top = ground
      ? Math.max(ground.surfY + 1, ground.waterTop > ground.surfY ? ground.waterTop + 1 : ground.surfY + 1)
      : manifest.baseLandY + 1
    camera.position.y = (top - manifest.seaLevelY) * manifest.vScale + EYE_BLOCKS * manifest.vScale
    // Keep the yaw the orbit view had, but level the pitch: the overview camera
    // looks down at the window, which would stare at the ground in walk mode.
    const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ')
    walkState.current.yaw = euler.y
    walkState.current.pitch = -0.08
    camera.rotation.set(walkState.current.pitch, walkState.current.yaw, 0, 'YXZ')
  }, [walk, camera, manifest])

  // Drag-look (pointer-lock-free walk): first-class mode for touch and capture.
  useEffect(() => {
    if (!walk || !lookDrag) return
    const element = gl.domElement
    const state = walkState.current
    const onDown = (event: PointerEvent): void => {
      state.dragging = true
      state.lastX = event.clientX
      state.lastY = event.clientY
      element.setPointerCapture(event.pointerId)
    }
    const onMove = (event: PointerEvent): void => {
      if (!state.dragging) return
      state.yaw -= (event.clientX - state.lastX) * 0.005
      state.pitch = Math.max(-1.4, Math.min(1.4, state.pitch - (event.clientY - state.lastY) * 0.005))
      state.lastX = event.clientX
      state.lastY = event.clientY
      camera.rotation.set(state.pitch, state.yaw, 0, 'YXZ')
    }
    const onUp = (): void => { state.dragging = false }
    // Esc leaves walk before the workspace's clean-mode Esc handler sees it.
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onWalkChange(false)
      }
    }
    element.addEventListener('pointerdown', onDown)
    element.addEventListener('pointermove', onMove)
    element.addEventListener('pointerup', onUp)
    window.addEventListener('keydown', onKey, true)
    return () => {
      element.removeEventListener('pointerdown', onDown)
      element.removeEventListener('pointermove', onMove)
      element.removeEventListener('pointerup', onUp)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [walk, lookDrag, gl, camera, onWalkChange])

  useFrame((_, delta) => {
    const stream = streamRef.current
    if (!stream) return
    const hM = manifest.hScaleM
    const now = performance.now()

    if (walk) {
      const keys = keysRef.current
      const forward = new THREE.Vector3()
      camera.getWorldDirection(forward)
      forward.y = 0
      if (forward.lengthSq() < 1e-8) forward.set(0, 0, -1)
      forward.normalize()
      const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0))
      const move = new THREE.Vector3()
      if (keys.has('KeyW') || keys.has('ArrowUp')) move.add(forward)
      if (keys.has('KeyS') || keys.has('ArrowDown')) move.sub(forward)
      if (keys.has('KeyD') || keys.has('ArrowRight')) move.add(right)
      if (keys.has('KeyA') || keys.has('ArrowLeft')) move.sub(right)
      if (move.lengthSq() > 0) {
        const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight') ? SPRINT_MULT : 1
        move.normalize().multiplyScalar(WALK_SPEED_MS * sprint * Math.min(delta, 0.1))
        camera.position.add(move)
        const halfX = manifest.blocksX / 2 * hM
        const halfZ = manifest.blocksZ / 2 * hM
        camera.position.x = Math.max(-halfX, Math.min(halfX, camera.position.x))
        camera.position.z = Math.max(-halfZ, Math.min(halfZ, camera.position.z))
      }
      const col = camera.position.x / hM + manifest.blocksX / 2
      const row = camera.position.z / hM + manifest.blocksZ / 2
      const ground = stream.sampleGround(col, row)
      const top = ground
        ? Math.max(ground.surfY + 1, ground.waterTop > ground.surfY ? ground.waterTop + 1 : ground.surfY + 1)
        : manifest.baseLandY + 1
      const eye = (top - manifest.seaLevelY) * manifest.vScale + EYE_BLOCKS * manifest.vScale
      // Smooth the step so quantised block edges do not jolt the camera.
      camera.position.y += (eye - camera.position.y) * Math.min(1, delta * 12)
    }

    if (!overviewReady.current || now - lastStreamUpdate.current < 200) return
    lastStreamUpdate.current = now
    const controls = controlsRef.current
    const focus = walk || !controls ? camera.position : controls.target
    const distance = walk ? 160 * hM : camera.position.distanceTo(controls!.target)
    const halfCols = Math.max(96, Math.min(Math.max(manifest.blocksX, manifest.blocksZ) / 2, distance / hM * 0.9))
    const camCol = focus.x / hM + manifest.blocksX / 2
    const camRow = focus.z / hM + manifest.blocksZ / 2
    stream.update(camCol, camRow, rect(camRow - halfCols, camCol - halfCols, halfCols * 2, halfCols * 2), distance / hM)
  })

  // Capture/acceptance handle: camera pose and the ground clamp under it.
  useEffect(() => {
    const handle = {
      camera,
      ground: () => {
        const hM = manifest.hScaleM
        return streamRef.current?.sampleGround(
          camera.position.x / hM + manifest.blocksX / 2,
          camera.position.z / hM + manifest.blocksZ / 2,
        ) ?? null
      },
      residents: () => streamRef.current?.resident.size ?? 0,
    }
    ;(window as unknown as { __voxelDebug?: typeof handle }).__voxelDebug = handle
    return () => {
      delete (window as unknown as { __voxelDebug?: typeof handle }).__voxelDebug
    }
  }, [camera, manifest])

  const light = recipe.light
  const lightPos: [number, number, number] = [light.dir[0] * 1000, light.dir[2] * 1000, light.dir[1] * 1000]
  return (
    <>
      <fog attach="fog" args={['#030308', spanM * 1.2, spanM * 4]} />
      <GroundSky spanM={spanM} />
      <hemisphereLight args={['#bcd8ff', '#3a3f35', 0.55]} />
      <directionalLight position={lightPos} intensity={1.7} />
      <group ref={rootRef} />
      {!walk && (
        <OrbitControls ref={controlsRef} makeDefault enableDamping dampingFactor={0.08}
          target={[0, targetY, 0]} minDistance={5} maxDistance={spanM * 2}
          maxPolarAngle={Math.PI / 2 - 0.02} autoRotate={autoOrbit} autoRotateSpeed={0.5} />
      )}
      {walk && !lookDrag && <PointerLockControls makeDefault onUnlock={() => onWalkChange(false)} />}
    </>
  )
}
