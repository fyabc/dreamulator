/**
 * Cesium providers backed by the explore tile worker: terrain heights from the
 * truth/exchange raster with refinement-repository windows preferred where they
 * cover the tile, and imagery composed per tile by the shared client satellite
 * composer. Cesium owns the quadtree, screen-space-error LOD, streaming,
 * cross-fade and logarithmic depth; these two callbacks are the only place where
 * world data enters the globe.
 */

import './cesiumBase'
import {
  BoundingSphere, Cartesian3, Ellipsoid, Event, GeographicTilingScheme, ImageryProvider,
  OrientedBoundingBox, QuantizedMeshTerrainData, Rectangle, TerrainProvider,
  type Credit, type ImageryLayerFeatureInfo, type Request, type TilingScheme,
} from 'cesium'
import type { ExploreTerrainMesh, ExploreTileClient } from './exploreTileClient'
import { FILM_COAST_LEVEL, IMAGERY_TILE_PX, TERRAIN_TILE_SAMPLES } from './exploreTileProtocol'

/** Imagery colour comes from mesh cells plus truth, so tiles finer than this add
 *  requests without adding colour detail; terrain keeps refining past it. */
export const IMAGERY_MAX_LEVEL = 13

// Rendering budget for a ground-level camera, measured along a meridian.
// Avoid subdividing a 65 × 65 grid into centimetre-scale samples.
const MIN_TERRAIN_SPACING_M = 0.1

export interface ProviderCounters {
  terrainErrors: number
  imageryErrors: number
}

/** Releases finished tile payloads to Cesium at a bounded per-frame rate.
 *  Worker responses tend to arrive in bursts; resolving them all in one frame
 *  makes Cesium upload a batch of textures / meshes at once, causing 100 ms
 *  hitches during camera moves. Delivering a few tiles per frame keeps frames
 *  smooth without changing total throughput much. */
class TilePacer {
  private queue: Array<() => void> = []
  private scheduled = false
  constructor(private readonly perFrame: number) {}

  push<T>(value: T): Promise<T> {
    return new Promise<T>((resolve) => {
      this.queue.push(() => resolve(value))
      this.schedule()
    })
  }

  private schedule(): void {
    if (this.scheduled || !this.queue.length) return
    this.scheduled = true
    const run = () => {
      this.scheduled = false
      let budget = this.perFrame
      while (budget-- > 0 && this.queue.length) this.queue.shift()!()
      if (this.queue.length) this.schedule()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
    else setTimeout(run, 16)
  }
}

export function makeEllipsoid(radiusKm: number): Ellipsoid {
  const metres = Math.max(1, radiusKm) * 1000
  return new Ellipsoid(metres, metres, metres)
}

export function makeTilingScheme(ellipsoid: Ellipsoid): GeographicTilingScheme {
  return new GeographicTilingScheme({ ellipsoid, numberOfLevelZeroTilesX: 2, numberOfLevelZeroTilesY: 1 })
}

/** Shared triangles and edge vertex indices (edges sorted as Cesium's
 *  QuantizedMeshTerrainData expects: west/east by v ascending, north/south by u
 *  ascending). Vertex ids follow the worker layout: row 0 = north, col 0 = west. */
function regularGridTopology(n: number): {
  indices: Uint16Array
  west: number[]; south: number[]; east: number[]; north: number[]
} {
  const west: number[] = []
  const east: number[] = []
  const south: number[] = []
  const north: number[] = []
  for (let k = 0; k < n; k++) {
    west.push((n - 1 - k) * n)
    east.push((n - 1 - k) * n + (n - 1))
    north.push(k)
    south.push((n - 1) * n + k)
  }
  // Triangles counter-clockwise in u/v (row 0 = north, v = 1 - row/(n-1)).
  const indexCount = (n - 1) * (n - 1) * 6
  const indices = new Uint16Array(indexCount)
  let ip = 0
  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const nw = j * n + i
      const ne = nw + 1
      const sw = nw + n
      const se = sw + 1
      indices[ip++] = sw
      indices[ip++] = se
      indices[ip++] = ne
      indices[ip++] = sw
      indices[ip++] = ne
      indices[ip++] = nw
    }
  }
  return { indices, west, south, east, north }
}

const REGULAR_GRID = regularGridTopology(TERRAIN_TILE_SAMPLES)

function octEncodeByte(x: number, y: number, z: number, out: Uint8Array, offset: number): void {
  const inv = 1 / Math.max(1e-9, Math.hypot(x, y, z))
  const ex = x * inv, ey = y * inv, ez = z * inv
  const s = 1 / (Math.abs(ex) + Math.abs(ey) + Math.abs(ez))
  let px = ex * s
  let py = ey * s
  if (ez < 0) {
    const ox = px
    px = (1 - Math.abs(py)) * (ox < 0 ? -1 : 1)
    py = (1 - Math.abs(ox)) * (py < 0 ? -1 : 1)
  }
  out[offset] = Math.round((Math.max(-1, Math.min(1, px)) * 0.5 + 0.5) * 255)
  out[offset + 1] = Math.round((Math.max(-1, Math.min(1, py)) * 0.5 + 0.5) * 255)
}

// Cesium treats a single zero as "no texture", which links a second set of
// globe and shadow programs as soon as an inland tile enters a coastal view.
// A constant 2x2 texture samples exactly zero, including at the tile edges.
const dryMask = new Uint8Array(4)
export function terrainWaterMask(mask: Uint8Array) {
  return mask.length === 1 && mask[0] === 0 ? dryMask : mask
}

/** Terrain provider returning QuantizedMeshTerrainData with per-vertex normals and water mask
 *  so Cesium's vertex-lighting path shades relief with the real sun direction
 *  (the worker builds the mesh and normals; this provider wraps it in Cesium's
 *  terrain-data contract). */
class ExploreTerrainProvider {
  readonly errorEvent = new Event()
  readonly hasWaterMask = true
  readonly hasVertexNormals = true
  readonly availability = undefined
  readonly credit = undefined as unknown as Credit
  readonly ready = true

  private readonly levelZeroMaximumGeometricError: number
  private readonly levelZeroWidthM: number
  private readonly detailLevel: number
  private readonly pacer = new TilePacer(4)

  constructor(
    private readonly client: ExploreTileClient,
    private readonly ellipsoid: Ellipsoid,
    private readonly scheme: TilingScheme,
    private readonly counters: ProviderCounters,
  ) {
    this.levelZeroWidthM = 2 * Math.PI * ellipsoid.maximumRadius / scheme.getNumberOfXTilesAtLevel(0)
    const spacingM = this.levelZeroWidthM / (TERRAIN_TILE_SAMPLES - 1)
    // Keep normal imagery selection through the coarse levels on small worlds.
    this.detailLevel = Math.max(IMAGERY_MAX_LEVEL, Math.floor(Math.log2(spacingM / MIN_TERRAIN_SPACING_M)))
    this.levelZeroMaximumGeometricError = TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
      ellipsoid,
      TERRAIN_TILE_SAMPLES,
      scheme.getNumberOfXTilesAtLevel(0),
    )
  }

  get tilingScheme(): TilingScheme {
    return this.scheme
  }

  getLevelMaximumGeometricError(level: number): number {
    // At the target spacing use one quantized vertex step as the residual
    // error. Cesium also divides by this value to select imagery, so it must
    // stay positive. A camera inside a tile's bounds can still refine it.
    if (level >= this.detailLevel) return this.levelZeroWidthM / 2 ** level / 32767
    return this.levelZeroMaximumGeometricError / 2 ** level
  }

  getTileDataAvailable(): undefined {
    return undefined
  }

  loadTileDataAvailability(): undefined {
    return undefined
  }

  requestTileGeometry(x: number, y: number, level: number, _request?: Request): Promise<QuantizedMeshTerrainData> {
    const rect = this.scheme.tileXYToRectangle(x, y, level)
    return this.client
      .terrainMesh({
        x, y, level,
        west: rect.west, south: rect.south, east: rect.east, north: rect.north,
        width: TERRAIN_TILE_SAMPLES, height: TERRAIN_TILE_SAMPLES,
      })
      .then(mesh => this.pacer.push(mesh))
      .then(mesh => this.toData(mesh, rect, level))
      .catch(() => {
        // A failed tile must not leave a hole in the globe: sea level is the
        // same fallback the unrefined path uses, and the HUD counts the error.
        this.counters.terrainErrors++
        return this.flatData(rect, level)
      })
  }

  private skirtHeight(level: number): number {
    // Seams still need the full skirt even when we limit refinement.
    return this.levelZeroMaximumGeometricError / 2 ** level * 5.0
  }

  private toData(mesh: ExploreTerrainMesh, rect: Rectangle, level: number): QuantizedMeshTerrainData {
    const bs = mesh.boundingSphere
    const h = mesh.horizonOcclusionPoint
    const skirt = this.skirtHeight(level)
    return new QuantizedMeshTerrainData({
      minimumHeight: mesh.minHeight,
      maximumHeight: mesh.maxHeight,
      quantizedVertices: mesh.quantizedVertices,
      encodedNormals: mesh.encodedNormals,
      // Cesium reads these arrays and clones them for its mesh worker.
      indices: REGULAR_GRID.indices,
      westIndices: REGULAR_GRID.west,
      southIndices: REGULAR_GRID.south,
      eastIndices: REGULAR_GRID.east,
      northIndices: REGULAR_GRID.north,
      westSkirtHeight: skirt,
      southSkirtHeight: skirt,
      eastSkirtHeight: skirt,
      northSkirtHeight: skirt,
      boundingSphere: new BoundingSphere(new Cartesian3(bs.center[0], bs.center[1], bs.center[2]), bs.radius),
      orientedBoundingBox: OrientedBoundingBox.fromRectangle(rect, mesh.minHeight, mesh.maxHeight, this.ellipsoid),
      horizonOcclusionPoint: new Cartesian3(h[0], h[1], h[2]),
      waterMask: terrainWaterMask(mesh.waterMask),
    })
  }

  /** Error fallback: one flat 2x2 quad at sea level with geodetic-up normals. */
  private flatData(rect: Rectangle, level: number): QuantizedMeshTerrainData {
    const qv = new Uint16Array(12)
    qv.set([0, 32767, 0, 32767], 0)
    qv.set([32767, 32767, 0, 0], 4)
    // NW, NE, SW, SE in vertex-id order (row 0 = north, col 0 = west).
    const lonLat: Array<[number, number]> = [
      [rect.west, rect.north],
      [rect.east, rect.north],
      [rect.west, rect.south],
      [rect.east, rect.south],
    ]
    const normals = new Uint8Array(8)
    for (let k = 0; k < 4; k++) {
      const lon = lonLat[k][0]
      const lat = lonLat[k][1]
      octEncodeByte(
        Math.cos(lat) * Math.cos(lon),
        Math.cos(lat) * Math.sin(lon),
        Math.sin(lat),
        normals,
        k * 2,
      )
    }
    const indices = new Uint16Array([2, 3, 1, 2, 1, 0])
    const center = this.ellipsoid.cartographicToCartesian(Rectangle.center(rect))
    const corner = this.ellipsoid.cartographicToCartesian(Rectangle.northeast(rect))
    const radius = Cartesian3.distance(center, corner) + 1
    const up = Cartesian3.normalize(center, new Cartesian3())
    const horizon = Cartesian3.multiplyByScalar(up, 1e6, new Cartesian3())
    const skirt = this.skirtHeight(level)
    return new QuantizedMeshTerrainData({
      minimumHeight: 0,
      maximumHeight: 0,
      quantizedVertices: qv,
      encodedNormals: normals,
      indices,
      westIndices: [2, 0],
      southIndices: [2, 3],
      eastIndices: [3, 1],
      northIndices: [0, 1],
      westSkirtHeight: skirt,
      southSkirtHeight: skirt,
      eastSkirtHeight: skirt,
      northSkirtHeight: skirt,
      boundingSphere: new BoundingSphere(center, radius),
      orientedBoundingBox: OrientedBoundingBox.fromRectangle(rect, 0, 0, this.ellipsoid),
      horizonOcclusionPoint: horizon,
      waterMask: dryMask,
    })
  }
}

export function makeTerrainProvider(
  client: ExploreTileClient,
  ellipsoid: Ellipsoid,
  tilingScheme: TilingScheme,
  counters: ProviderCounters,
): TerrainProvider {
  return new ExploreTerrainProvider(client, ellipsoid, tilingScheme, counters) as unknown as TerrainProvider
}

/** Duck-typed imagery provider. Cesium's `ImageryProvider` base class throws on
 *  instantiation (it is an interface in class form), so the contract is
 *  implemented directly rather than by `extends`. */
class ComposerImageryProvider {
  readonly errorEvent = new Event()
  readonly hasAlphaChannel = false
  readonly tileWidth = IMAGERY_TILE_PX
  readonly tileHeight = IMAGERY_TILE_PX
  readonly minimumLevel = 0
  readonly maximumLevel = IMAGERY_MAX_LEVEL
  readonly ready = true
  readonly tileDiscardPolicy = undefined
  readonly proxy = undefined
  readonly credit = undefined as unknown as Credit

  private pacer = new TilePacer(3)

  constructor(
    private client: ExploreTileClient,
    private scheme: TilingScheme,
    private counters: ProviderCounters,
    private grid: boolean,
    private filming: boolean,
  ) {}

  get tilingScheme(): TilingScheme {
    return this.scheme
  }

  get rectangle(): Rectangle {
    return this.scheme.rectangle
  }

  getTileCredits(): Credit[] {
    return []
  }

  pickFeatures(): Promise<ImageryLayerFeatureInfo[]> | undefined {
    return undefined
  }

  requestImage(x: number, y: number, level: number, _request?: Request): Promise<ImageBitmap> {
    const rect = this.scheme.tileXYToRectangle(x, y, level)
    const size = IMAGERY_TILE_PX
    return this.client
      .imagery({
        x, y, level, filmCoast: this.filming && level < FILM_COAST_LEVEL,
        west: rect.west, south: rect.south, east: rect.east, north: rect.north, width: size, height: size,
      })
      .then(rgba => this.pacer.push(rgba))
      .then(async (rgba) => {
        const data = new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer), size, size)
        if (!this.grid) {
          // Cesium treats provider images as already flipY-oriented; compensate so
          // north-up composed tiles land north-up on the globe.
          return createImageBitmap(data, { imageOrientation: 'flipY' })
        }
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const ctx = canvas.getContext('2d')!
        ctx.putImageData(data, 0, 0)
        ctx.strokeStyle = 'rgba(0,255,136,0.85)'
        ctx.lineWidth = 2
        ctx.strokeRect(1, 1, size - 2, size - 2)
        ctx.fillStyle = 'rgba(0,0,0,0.55)'
        ctx.fillRect(4, 4, 118, 22)
        ctx.fillStyle = '#7fffcf'
        ctx.font = '14px monospace'
        ctx.fillText(`L${level} x${x} y${y}`, 8, 20)
        return createImageBitmap(canvas, { imageOrientation: 'flipY' })
      })
      .catch((error: unknown) => {
        this.counters.imageryErrors++
        this.errorEvent.raiseEvent(error)
        throw error
      })
  }
}

export function makeImageryProvider(
  client: ExploreTileClient,
  tilingScheme: TilingScheme,
  counters: ProviderCounters,
  grid = false,
  filming = false,
): ImageryProvider {
  return new ComposerImageryProvider(client, tilingScheme, counters, grid, filming) as unknown as ImageryProvider
}
