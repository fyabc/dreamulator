import { bakeCellLayer, bakeTerrainBuffers, type TerrainJob } from './terrainBuffers'
import { scalarColor, type ScalarScale } from './scalarLayers'
import type { CellIdMap } from './useCellIdMap'

interface ClimateJob {
  ids: Uint32Array
  values: Float64Array
  scale: ScalarScale
  width: number
  height: number
  cellIdMap: CellIdMap
  flipHorizontal: boolean
}

self.onmessage = ({ data }: MessageEvent<TerrainJob | ClimateJob>) => {
  if ('values' in data) {
    const { ids, values, scale, width, height, cellIdMap, flipHorizontal } = data
    const colors = new Map<number, [number, number, number]>()
    for (let i = 0; i < ids.length; i++) {
      if (Number.isFinite(values[i])) colors.set(ids[i], scalarColor(scale, values[i]))
    }
    const pixels = colors.size ? bakeCellLayer(colors, width, height, cellIdMap, flipHorizontal) : null
    self.postMessage(pixels, { transfer: pixels ? [pixels.buffer] : [] })
    return
  }
  const buffers = bakeTerrainBuffers(data)
  const transfer = Object.values(buffers).flatMap(v => v instanceof Uint8Array ? [v.buffer] : [])
  self.postMessage(buffers, { transfer })
}
