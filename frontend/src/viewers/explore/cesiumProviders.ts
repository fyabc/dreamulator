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
  CustomHeightmapTerrainProvider, Ellipsoid, Event, GeographicTilingScheme, ImageryProvider,
  Rectangle, type Credit, type ImageryLayerFeatureInfo, type Request, type TilingScheme,
} from 'cesium'
import type { ExploreTileClient } from './exploreTileClient'

export const TERRAIN_TILE_SAMPLES = 65
export const IMAGERY_TILE_PX = 256
/** Imagery colour comes from mesh cells plus truth, so tiles finer than this add
 *  requests without adding colour detail; terrain keeps refining past it. */
export const IMAGERY_MAX_LEVEL = 13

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

export function makeTerrainProvider(
  client: ExploreTileClient,
  ellipsoid: Ellipsoid,
  tilingScheme: TilingScheme,
  counters: ProviderCounters,
): CustomHeightmapTerrainProvider {
  const size = TERRAIN_TILE_SAMPLES
  const pacer = new TilePacer(4)
  return new CustomHeightmapTerrainProvider({
    width: size,
    height: size,
    ellipsoid,
    tilingScheme,
    callback: (x, y, level) => {
      const rect = tilingScheme.tileXYToRectangle(x, y, level)
      return client
        .heights({ x, y, level, west: rect.west, south: rect.south, east: rect.east, north: rect.north, width: size, height: size })
        .then(data => pacer.push(data))
        .catch(() => {
          // A failed tile must not leave a hole in the globe: sea level is the
          // same fallback the unrefined path uses, and the HUD counts the error.
          counters.terrainErrors++
          return new Float32Array(size * size)
        })
    },
  })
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
      .imagery({ x, y, level, west: rect.west, south: rect.south, east: rect.east, north: rect.north, width: size, height: size })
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
): ImageryProvider {
  return new ComposerImageryProvider(client, tilingScheme, counters, grid) as unknown as ImageryProvider
}