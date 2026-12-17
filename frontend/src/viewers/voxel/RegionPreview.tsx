/**
 * Local 3D surface view (phase 0, author ruling: abandon on-screen voxel). Both
 * refined and unrefined windows render as a smooth heightfield textured with the
 * client composer's surface picture, cropped to the selection by UV transform;
 * relief comes from the native-resolution truth-window crop with water clamped to
 * sea level. The voxel mesher stays for MC export / an optional style, not the
 * default screen picture, so mid-distance minification moiré and LOD ring popping
 * are gone. Ground skirt, daylight sky, fog and lights match the surrounding
 * terrain; walk mode clamps the eye to the smooth heightfield.
 */

import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import * as THREE from 'three'
import { createOvershootDetector } from '../map/crossScaleZoom'
import { api } from '../../api/client'
import { interpolate, readElevationPng, readNpyFloat32 } from '../packs/elevationRaster'
import { truthPalette } from '../packs/useRegionElevationSource'
import useCellIdMap from '../map/useCellIdMap'
import { useSurfacePicture } from '../map/useSurfacePicture'
import { oceanReflectance } from '../map/surfaceComposer'
import { usePaletteStore } from '../../stores/paletteStore'
import type { MapMetadata } from '../map/types'
import type { ExploreWindowRequest } from './useExploreSource'
import GroundSky from './GroundSky'
import TerrainSkirt from './TerrainSkirt'

const SEG = 256
const EYE_KM = 0.0017

/** Bilinear ground height (km above sea) on the clamped relief grid. */
function makeHeightAt(relief: Float32Array, seg: number, segY: number, spanKm: number, spanY: number, sea: number) {
  return (x: number, z: number): number => {
    const fx = Math.max(0, Math.min(seg, (x / spanKm + 0.5) * seg))
    const fz = Math.max(0, Math.min(segY, (0.5 - z / spanY) * segY))
    const i0 = Math.floor(fx)
    const j0 = Math.floor(fz)
    const i1 = Math.min(seg, i0 + 1)
    const j1 = Math.min(segY, j0 + 1)
    const tx = fx - i0
    const tz = fz - j0
    const h = (j: number, i: number) => Math.max(relief[j * (seg + 1) + i], sea)
    const top = h(j0, i0) * (1 - tx) + h(j0, i1) * tx
    const bot = h(j1, i0) * (1 - tx) + h(j1, i1) * tx
    return (top * (1 - tz) + bot * tz - sea) / 1000
  }
}

/** First-person walk on the smooth heightfield: WASD + drag-look, eye clamped. */
function WalkRig({ relief, seg, segY, spanKm, spanY, sea }: {
  relief: Float32Array
  seg: number
  segY: number
  spanKm: number
  spanY: number
  sea: number
}) {
  const { camera, gl } = useThree()
  const keys = useRef(new Set<string>())
  const look = useRef({ yaw: 0, pitch: -0.05, dragging: false, lx: 0, ly: 0 })
  const heightAt = useMemo(() => makeHeightAt(relief, seg, segY, spanKm, spanY, sea), [relief, seg, segY, spanKm, spanY, sea])
  useEffect(() => {
    camera.position.set(0, heightAt(0, 0) + EYE_KM, 0)
    camera.rotation.set(look.current.pitch, look.current.yaw, 0, 'YXZ')
    const down = (e: KeyboardEvent) => { keys.current.add(e.code) }
    const up = (e: KeyboardEvent) => { keys.current.delete(e.code) }
    const el = gl.domElement
    const pd = (e: PointerEvent) => {
      look.current.dragging = true
      look.current.lx = e.clientX
      look.current.ly = e.clientY
      el.setPointerCapture(e.pointerId)
    }
    const pm = (e: PointerEvent) => {
      if (!look.current.dragging) return
      look.current.yaw -= (e.clientX - look.current.lx) * 0.005
      look.current.pitch = Math.max(-1.4, Math.min(1.4, look.current.pitch - (e.clientY - look.current.ly) * 0.005))
      look.current.lx = e.clientX
      look.current.ly = e.clientY
    }
    const pu = () => { look.current.dragging = false }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    el.addEventListener('pointerdown', pd)
    el.addEventListener('pointermove', pm)
    el.addEventListener('pointerup', pu)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      el.removeEventListener('pointerdown', pd)
      el.removeEventListener('pointermove', pm)
      el.removeEventListener('pointerup', pu)
      keys.current.clear()
    }
  }, [camera, gl, heightAt])
  useFrame((_, delta) => {
    const k = keys.current
    const sprint = k.has('ShiftLeft') || k.has('ShiftRight') ? 3 : 1
    const step = 0.01 * sprint * Math.min(delta, 0.1)
    const yaw = look.current.yaw
    const fwd = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw))
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x)
    const move = new THREE.Vector3()
    if (k.has('KeyW') || k.has('ArrowUp')) move.add(fwd)
    if (k.has('KeyS') || k.has('ArrowDown')) move.sub(fwd)
    if (k.has('KeyD') || k.has('ArrowRight')) move.add(right)
    if (k.has('KeyA') || k.has('ArrowLeft')) move.sub(right)
    if (move.lengthSq() > 0) {
      move.normalize().multiplyScalar(step)
      camera.position.x = Math.max(-spanKm / 2 * 0.98, Math.min(spanKm / 2 * 0.98, camera.position.x + move.x))
      camera.position.z = Math.max(-spanY / 2 * 0.98, Math.min(spanY / 2 * 0.98, camera.position.z + move.z))
    }
    const eye = heightAt(camera.position.x, camera.position.z) + EYE_KM
    camera.position.y += (eye - camera.position.y) * Math.min(1, delta * 12)
    camera.rotation.set(look.current.pitch, look.current.yaw, 0, 'YXZ')
  })
  return null
}

/** Wheel-out past the orbit cap hands off to the region workbench; camera
 *  altitude is reported (throttled) so the URL carries continuous height. */
function CameraBridge({ walk, onZoomOutPastMin, onHeightChange }: {
  walk: boolean
  onZoomOutPastMin?: () => void
  onHeightChange?: (h: number) => void
}) {
  const { camera, gl, controls } = useThree()
  const detector = useMemo(() => createOvershootDetector(), [])
  const lastEmit = useRef(0)
  const lastHeight = useRef(0)
  useEffect(() => {
    const el = gl.domElement
    const onWheel = (e: WheelEvent) => {
      if (walk || !onZoomOutPastMin) return
      const c = controls as unknown as { target: THREE.Vector3; maxDistance: number } | null
      if (!c) return
      const atMax = camera.position.distanceTo(c.target) >= c.maxDistance - 1
      if (e.deltaY > 0 && atMax) {
        if (detector.push(e.deltaY).triggered) onZoomOutPastMin()
      } else detector.reset()
    }
    el.addEventListener('wheel', onWheel, { passive: true })
    return () => el.removeEventListener('wheel', onWheel)
  }, [gl, camera, controls, walk, onZoomOutPastMin, detector])
  useFrame(() => {
    if (!onHeightChange) return
    const h = camera.position.length()
    const now = performance.now()
    if (now - lastEmit.current > 250 && Math.abs(h - lastHeight.current) > 0.01) {
      lastEmit.current = now
      lastHeight.current = h
      onHeightChange(h)
    }
  })
  return null
}

export default function RegionPreview({ request, meta, horizon, zenith, walk = false, onZoomOutPastMin, onHeightChange }: {
  request: ExploreWindowRequest
  meta: MapMetadata | undefined
  horizon: THREE.Color
  zenith: THREE.Color
  walk?: boolean
  onZoomOutPastMin?: () => void
  onHeightChange?: (h: number) => void
}) {
  const { t } = useTranslation('map')
  const { world, planet, branch, selection } = request
  const spanY = selection.spanKmY ?? selection.spanKm
  const palette = truthPalette(meta)
  const mesh = useQuery({
    queryKey: ['previewMesh', world, planet, branch],
    queryFn: () => api.getCvtMesh(world, planet, branch),
    enabled: !!meta, retry: false, staleTime: Infinity,
  })
  const cellIdMap = useCellIdMap({ cvtMesh: mesh.data ?? null, width: 2048, height: 1024 })
  const biomeById = useMemo(() => {
    const m = new Map<number, string>()
    for (const c of mesh.data?.cells ?? []) m.set(c.id, c.biome ?? '')
    return m
  }, [mesh.data])
  const reflTables = usePaletteStore(s => s.tables)
  const surface = useSurfacePicture({
    world, planet, branch,
    mesh: mesh.data, cellIdMap,
    width: 2048, height: 1024,
    seaLevelM: meta?.sea_level_m ?? 0,
    elevMinM: palette?.min ?? -1,
    elevMaxM: palette?.max ?? 1,
    enabled: !!meta && !!mesh.data,
  })
  // Fast unrefined base ground: cheap 4K exchange + coarse composer picture, so a
  // complete terrain is on screen before the (slower) refined relief arrives and
  // the refined window never appears as a plane floating in void.
  const exchangeRaster = useQuery({
    queryKey: ['skirtExchange', world, planet, branch],
    queryFn: async () => {
      const blob = await api.getElevationBlob(world, planet, branch)
      return readElevationPng(blob, meta?.elevation_min_m ?? -1, meta?.elevation_max_m ?? 1)
    },
    enabled: !!meta, retry: false, staleTime: Infinity,
  })
  const coarseSurface = useSurfacePicture({
    world, planet, branch,
    mesh: mesh.data, cellIdMap: null,
    width: 512, height: 256,
    seaLevelM: meta?.sea_level_m ?? 0,
    elevMinM: palette?.min ?? -1,
    elevMaxM: palette?.max ?? 1,
    enabled: !!mesh.data && !!exchangeRaster.data,
    coarseOnly: true,
    coarseElevation: exchangeRaster.data
      ? { values: exchangeRaster.data.values, width: exchangeRaster.data.width, height: exchangeRaster.data.height }
      : null,
  })
  const relief = useQuery({
    queryKey: ['previewRelief', world, planet, branch, selection.lat, selection.lon, selection.spanKm, spanY, 'repo512'],
    queryFn: async () => {
      // Refined windows read the SAME repository window npy the region map
      // inspector reads (same endpoint AND same params: size 512, spanY, no
      // size_y), so carved seas / relief / coastline match the region map exactly.
      // Other size/snapped params land on truth-fallback tiles and disagree.
      // Unrefined/static fall back to the truth-window crop.
      const refined = await api.getRefinementRepoWindow(world, planet, selection.lat, selection.lon,
        selection.spanKm, request.tier, 512, branch, spanY)
      if (refined) {
        const { values, width, height } = await readNpyFloat32(refined)
        const water = new Uint8Array(values.length)
        const depth = new Float32Array(values.length)
        for (let k = 0; k < values.length; k++) {
          water[k] = values[k] < sea ? 255 : 0
          depth[k] = Math.max(0, sea - values[k])
        }
        return { data: values, seg: width - 1, segY: height - 1, water, depth }
      }
      const { blob, bounds } = await api.getTruthWindowBlob(world, planet, {
        lat: selection.lat, lon: selection.lon, spanKm: selection.spanKm, spanKmY: spanY,
      }, branch)
      if (!blob || !bounds || !palette) throw new Error('preview relief unavailable')
      const raster = await readElevationPng(blob, palette.min, palette.max)
      const out = new Float32Array((SEG + 1) * (SEG + 1))
      const halfLon = (selection.spanKm / 2) / (111.32 * Math.cos(selection.lat * Math.PI / 180))
      const halfLat = (spanY / 2) / 110.57
      for (let j = 0; j <= SEG; j++) {
        const lat = selection.lat + halfLat - (j / SEG) * 2 * halfLat
        for (let i = 0; i <= SEG; i++) {
          const lon = selection.lon - halfLon + (i / SEG) * 2 * halfLon
          const col = (lon - bounds.lon0) / (bounds.lon1 - bounds.lon0) * (raster.width - 1)
          const row = (bounds.lat0 - lat) / (bounds.lat0 - bounds.lat1) * (raster.height - 1)
          out[j * (SEG + 1) + i] = interpolate(raster, col, row, false)
        }
      }
      const water = new Uint8Array((SEG + 1) * (SEG + 1))
      const depth = new Float32Array((SEG + 1) * (SEG + 1))
      for (let k = 0; k < water.length; k++) {
        water[k] = out[k] < sea ? 255 : 0
        depth[k] = Math.max(0, sea - out[k])
      }
      return { data: out, seg: SEG, segY: SEG, water, depth }
    },
    enabled: !!meta && !!palette, retry: false, staleTime: Infinity,
  })
  // The repository window npy covers exactly the requested selection window, so
  // the relief plane / albedo / skirt all use the selection extent (km).
  const winX = selection.spanKm
  const winY = spanY
  // Bake the window albedo into one canvas texture: composer surface colour per
  // grid pixel, with refined/truth water overridden to ocean colour (the composer
  // colour is truth-based and would paint land over carved seas). A plain
  // CanvasTexture with standard mipmaps avoids clone/alpha-plane artefacts at
  // distance.
  const texture = useMemo(() => {
    if (!surface || !relief.data) return null
    const img = surface.image as { data: Uint8Array; width: number; height: number }
    const seg = relief.data.seg
    const segY = relief.data.segY
    const w = seg + 1
    const h = segY + 1
    const halfLon = (winX / 2) / (111.32 * Math.cos(selection.lat * Math.PI / 180))
    const halfLat = (winY / 2) / 110.57
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')!
    const image = ctx.createImageData(w, h)
    for (let j = 0; j < h; j++) {
      const lat = selection.lat + halfLat - (j / segY) * 2 * halfLat
      const sv = Math.max(0, Math.min(img.height - 1, Math.round((lat + 90) / 180 * (img.height - 1))))
      for (let i = 0; i < w; i++) {
        const lon = selection.lon - halfLon + (i / seg) * 2 * halfLon
        const su = Math.max(0, Math.min(img.width - 1, Math.round((lon + 180) / 360 * (img.width - 1))))
        const si = (sv * img.width + su) * 4
        const o = (j * w + i) * 4
        if (relief.data.water[j * w + i]) {
          // Same ocean depth ramp as the composer / unrefined skirt, so refined
          // and unrefined seas match instead of a flat override colour.
          // Cap displayed depth at the ramp's mid scale so carved seas read like
          // the surrounding ocean instead of abyssal navy.
          const oc = oceanReflectance(Math.min(relief.data.depth[j * w + i], 500))
          image.data[o] = Math.round(oc[0] * 255)
          image.data[o + 1] = Math.round(oc[1] * 255)
          image.data[o + 2] = Math.round(oc[2] * 255)
        } else {
          let r = img.data[si]
          let g = img.data[si + 1]
          let b = img.data[si + 2]
          // Refined land sitting over truth sea: the composer (truth-based) pixel
          // is ocean there; substitute the biome reflectance (same source as the
          // composer's land colour) so refined land reads as land, not blue steps.
          if (b > r && b > 60 && cellIdMap) {
            const id = cellIdMap[sv * img.width + su]
            const biome = biomeById.get(id) ?? ''
            const t = reflTables.reflectance[biome] ?? reflTables.reflectance.grassland ?? [0.42, 0.4, 0.3]
            r = Math.round(t[0] * 255)
            g = Math.round(t[1] * 255)
            b = Math.round(t[2] * 255)
          }
          image.data[o] = r
          image.data[o + 1] = g
          image.data[o + 2] = b
        }
        image.data[o + 3] = 255
      }
    }
    ctx.putImageData(image, 0, 0)
    const t = new THREE.CanvasTexture(canvas)
    t.colorSpace = THREE.SRGBColorSpace
    t.generateMipmaps = true
    t.minFilter = THREE.LinearMipmapLinearFilter
    t.magFilter = THREE.LinearFilter
    t.anisotropy = 8
    return t
  }, [surface, relief.data, selection.lat, selection.lon, winX, winY, cellIdMap, biomeById, reflTables])
  const sea = meta?.sea_level_m ?? 0
  const geometry = useMemo(() => {
    if (!relief.data) return null
    const seg = relief.data.seg
    const geo = new THREE.PlaneGeometry(winX, winY, seg, relief.data.segY)
    const pos = geo.attributes.position
    for (let k = 0; k < pos.count; k++) {
      // Plane rows run north-to-south in UV order; relief array matches.
      // Water clamps to sea level so the ocean reads as a flat surface.
      pos.setZ(k, (Math.max(relief.data.data[k], sea) - sea) / 1000)
    }
    pos.needsUpdate = true
    geo.computeVertexNormals()
    return geo
  }, [relief.data, winX, winY, sea])
  const span = Math.max(winX, winY)
  const ready = Boolean(texture && geometry && relief.data)
  // Capture aid: ?dist=N scales the initial camera distance (1 = default).
  const distMul = Number(new URLSearchParams(window.location.search).get('dist')) || 1
  // far must exceed max camera distance + sky-dome radius, else the dome's far
  // cap is far-plane clipped and shows the black background as a "dome".
  return (
    <>
    <Canvas camera={{ position: [0, winY * 0.12 * distMul, winX * 1.2 * distMul], fov: 50, near: 0.05, far: span * 24 }}>
      <fog attach="fog" args={[horizon, span * 1.2, span * 5]} />
      <GroundSky span={span} unitM={1000} horizon={horizon} zenith={zenith} />
      <TerrainSkirt world={world} planet={planet} branch={branch}
        lat={selection.lat} lon={selection.lon} spanKm={winX} spanKmY={winY}
        unitM={1000} exaggeration={1} radiusKm={request.radiusKm} surface={coarseSurface}
        ringFactor={5} disc useExchange yBias={-0.5} />
      {geometry && texture && (
        <mesh geometry={geometry} rotation={[-Math.PI / 2, 0, 0]}>
          <meshLambertMaterial map={texture} />
        </mesh>
      )}
      <hemisphereLight args={['#bcd8ff', '#3a3f35', 0.55]} />
      <directionalLight position={[600, 1000, 400]} intensity={1.7} />
      <TerrainSkirt world={world} planet={planet} branch={branch}
        lat={selection.lat} lon={selection.lon} spanKm={winX} spanKmY={winY}
        unitM={1000} exaggeration={1} radiusKm={request.radiusKm} surface={surface} ringFactor={5} yBias={-0.05} />
      <CameraBridge walk={walk} onZoomOutPastMin={onZoomOutPastMin} onHeightChange={onHeightChange} />
      {walk && relief.data
        ? <WalkRig relief={relief.data.data} seg={relief.data.seg} segY={relief.data.segY} spanKm={winX} spanY={winY} sea={sea} />
        : <OrbitControls makeDefault target={[0, 0, 0]} maxDistance={span * 5} maxPolarAngle={Math.PI / 2 - 0.02} />}
    </Canvas>
    {!ready && (
      <p role="status" className="pointer-events-none absolute left-3 top-3 z-[460] w-fit rounded border border-space-border bg-space-panel/90 px-2 py-1 text-xs text-gray-300">
        {t('explore.loading')}
      </p>
    )}
    </>
  )
}
