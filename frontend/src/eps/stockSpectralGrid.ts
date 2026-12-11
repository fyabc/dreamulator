export const stockSpectralGrids = {
  21: { truncation: 21, latitudes: 32, longitudes: 64 },
  42: { truncation: 42, latitudes: 64, longitudes: 128 },
} as const

export type StockSpectralResolution = keyof typeof stockSpectralGrids

export const defaultStockSpectralResolution = 21

let resolution: StockSpectralResolution = defaultStockSpectralResolution
let locked = false

/** Select a Worker grid before its numerical modules allocate spectral tables. */
export function selectStockSpectralGrid(next: StockSpectralResolution): void {
  if (next !== 21 && next !== 42) throw new RangeError('Unsupported EPS spectral resolution')
  if (locked) throw new Error('EPS spectral grid is already initialized')
  resolution = next
  locked = true
}

/** Freeze the grid of this module graph, including the default used by existing probes. */
export function initializeStockSpectralGrid() {
  locked = true
  return stockSpectralGrids[resolution]
}
