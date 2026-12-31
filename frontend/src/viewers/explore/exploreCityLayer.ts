/** City plan overlay for the seamless explorer: draped plan imagery plus 3D buildings. */

import {
  Primitive, Rectangle, SingleTileImageryProvider,
  type ImageryLayer, type Viewer,
} from 'cesium'
import type { CityPlan } from '../../api/city'
import { buildingBatches, describeBuildings } from '../city/cityBuildings'
import { nearbyCanopies } from '../city/cityCanopies'
import { renderCityGround } from '../city/cityMapRenderer'
import { streetTreeSites } from '../city/streetTrees'
import { VEGETATION_STRIDE } from './exploreTileProtocol'
import { createBuildingAppearance, makeBuildingChunk, makeCanopies } from './exploreBuildings'
import { solarDayFraction } from './cityGround'
import type { CityOccupancy } from './cityGround'
import type { ExploreTileClient } from './exploreTileClient'

export interface CityGeoAnchor {
  lat: number
  lon: number
}

/** Convert plan-local metres (x east, y north) around the city anchor to lon/lat. */
export function localMetersToLonLat(
  anchor: CityGeoAnchor,
  x_m: number,
  y_m: number,
  radiusKm: number,
): [number, number] {
  const radiusM = Math.max(radiusKm, 1) * 1000
  const lat = anchor.lat + (y_m / radiusM) * (180 / Math.PI)
  const latRad = ((anchor.lat + lat) / 2) * (Math.PI / 180)
  const metersPerDegLon = Math.max((Math.PI / 180) * radiusM * Math.cos(latRad), 1e-3)
  const lon = anchor.lon + x_m / metersPerDegLon
  return [lon, lat]
}

export interface ExploreCityLayerHandle {
  setSun: (sun: { x: number; y: number }) => void
  dispose: () => void
  refreshHeights: () => void
  ground: CityOccupancy
  mask: HTMLCanvasElement
  inlay: [number, number, number]
  readonly streetTrees: Float32Array
}

export function createExploreCityLayer(
  viewer: Viewer,
  plan: CityPlan,
  radiusKm: number,
  client: ExploreTileClient,
  onTreesReady: () => void,
): ExploreCityLayerHandle {
  const scene = viewer.scene
  const ellipsoid = scene.globe.ellipsoid
  const anchor: CityGeoAnchor = {
    lat: Number(plan.anchor?.lat) || 0,
    lon: Number(plan.anchor?.lon) || 0,
  }
  const primitives: Primitive[] = []
  let disposed = false

  const { bounds, image: textureCanvas, mask, occupancy, batches: groundLayers, inlay } = renderCityGround(plan)
  const sites = streetTreeSites(plan, groundLayers)
  const [west, south] = localMetersToLonLat(anchor, bounds.minX, bounds.minY, radiusKm)
  const [east, north] = localMetersToLonLat(anchor, bounds.maxX, bounds.maxY, radiusKm)
  const rectangle = Rectangle.fromDegrees(west, south, east, north)
  // The provider requires a URL even for a local tile. Return the original
  // canvas on every request (including imagery rebuilds) to skip PNG encoding
  // and decoding and keep the same north-up orientation.
  const provider = new SingleTileImageryProvider({
    url: 'about:blank',
    rectangle,
    tileWidth: textureCanvas.width,
    tileHeight: textureCanvas.height,
    ellipsoid,
  })
  provider.requestImage = () => Promise.resolve(textureCanvas)
  let imageryLayer: ImageryLayer | null = viewer.imageryLayers.addImageryProvider(provider)
  let reAddTimer: number | null = null
  const onLayerRemoved = (removed: ImageryLayer) => {
    if (disposed || removed !== imageryLayer) return
    if (reAddTimer !== null) window.clearTimeout(reAddTimer)
    reAddTimer = window.setTimeout(() => {
      reAddTimer = null
      if (disposed || viewer.isDestroyed()) return
      imageryLayer = viewer.imageryLayers.addImageryProvider(provider)
    }, 0)
  }
  // The viewer may already be destroyed when the city overlay unmounts.
  const unsubscribe = viewer.imageryLayers.layerRemoved.addEventListener(onLayerRemoved)

  const poses = describeBuildings(plan, 'explorer')
  const batches = Array.from(buildingBatches(poses, 768))
  const appearance = createBuildingAppearance()
  // One worker round trip for all centres and corners. Keep the current
  // primitive until a changed terrain field actually requires replacement.
  const treeOffset = poses.length * 5
  const points = new Float64Array((treeOffset + sites.length) * 2)
  sites.forEach(([x, y], i) => points.set(localMetersToLonLat(anchor, x, y, radiusKm), (treeOffset + i) * 2))
  const records = new Float32Array(sites.length * VEGETATION_STRIDE)
  let streetTrees = records.subarray(0, 0)
  poses.forEach(({ cx, cy, corners }, index) => {
    const offset = index * 10
    points.set(localMetersToLonLat(anchor, cx, cy, radiusKm), offset)
    for (let i = 0; i < 4; i++) {
      points.set(localMetersToLonLat(anchor, ...corners[i], radiusKm), offset + 2 + i * 2)
    }
  })
  let previous: Float32Array | undefined
  const query = nearbyCanopies(poses)
  let canopies: Primitive | undefined
  const stopCanopies = scene.preUpdate.addEventListener(() => {
    if (!previous || disposed) return
    const { longitude, latitude, height } = scene.camera.positionCartographic
    const delta = longitude - anchor.lon * Math.PI / 180
    const meanLat = (latitude + anchor.lat * Math.PI / 180) / 2
    const x = Math.atan2(Math.sin(delta), Math.cos(delta)) * Math.cos(meanLat) * radiusKm * 1000
    const y = (latitude - anchor.lat * Math.PI / 180) * radiusKm * 1000
    const batch = query(x, y, height, previous)
    if (!batch) return
    if (canopies) scene.primitives.remove(canopies)
    canopies = batch.length ? scene.primitives.add(new Primitive({
      ...makeCanopies(batch, points, previous, ellipsoid),
      asynchronous: false, allowPicking: false, compressVertices: false,
    })) : undefined
  })
  let revision = 0
  const placeBuildings = (samples?: Float32Array) => {
    if (disposed || scene.isDestroyed()) return
    const last = previous
    if (last && samples?.every((h, i) => Math.abs(h - last[i]) < 0.05)) return
    previous = samples
    if (sites.length) {
      let used = 0
      for (let i = 0; samples && i < sites.length; i++) {
        const j = treeOffset + i, height = samples[j]
        if (!Number.isFinite(height) || height <= 0) continue
        // Use the same height, sprites, lighting and shadow pass as natural trees.
        records.set([points[j * 2], points[j * 2 + 1], height, 5.1, i % 3, 0, 0, 0, height, 0], used)
        used += VEGETATION_STRIDE
      }
      streetTrees = records.subarray(0, used)
      onTreesReady()
    }
    for (const primitive of primitives) scene.primitives.remove(primitive)
    primitives.length = 0
    for (const batch of batches) {
      const geometry = makeBuildingChunk(batch, poses, points, samples, ellipsoid)
      const primitive = new Primitive({
        geometryInstances: geometry,
        appearance,
        asynchronous: false,
        allowPicking: false,
        compressVertices: false,
      })
      scene.primitives.add(primitive)
      primitives.push(primitive)
    }
  }
  const refreshHeights = () => {
    if (!points.length || disposed) return
    const request = ++revision
    void client.cityHeights(rectangle, points).then(samples => {
      if (request === revision) placeBuildings(samples)
    }, () => {
      if (request === revision && !primitives.length) placeBuildings()
    })
  }
  refreshHeights()

  return {
    setSun(sun) {
      // Noon when the city's meridian passes through the substellar point.
      appearance.material.uniforms.citySolarDay = solarDayFraction(anchor.lon, sun.x, sun.y)
    },
    refreshHeights,
    ground: { rectangle, size: mask.width, occupancy },
    get streetTrees() { return streetTrees },
    inlay,
    mask,
    dispose: () => {
      if (disposed) return
      disposed = true
      if (reAddTimer !== null) window.clearTimeout(reAddTimer)
      unsubscribe()
      stopCanopies()
      if (imageryLayer && !viewer.isDestroyed() && viewer.imageryLayers.contains(imageryLayer)) {
        viewer.imageryLayers.remove(imageryLayer, true)
      }
      imageryLayer = null
      if (!scene.isDestroyed()) {
        if (canopies) scene.primitives.remove(canopies)
        for (const primitive of primitives) scene.primitives.remove(primitive)
      }
      appearance.material.destroy()
    },
  }
}
