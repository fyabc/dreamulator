export interface ClimateRasterTerrain {
  elevation: Float32Array
  width: number
  height: number
  minM: number
  maxM: number
  seaLevelM: number
}

export function rasterHeightAboveSea(terrain: ClimateRasterTerrain, width: number, height: number) {
  const span = terrain.maxM - terrain.minM
  if (width === terrain.width && height === terrain.height) {
    return (column: number, row: number) =>
      terrain.minM + terrain.elevation[row * width + column] * span - terrain.seaLevelM
  }
  return (column: number, row: number) => {
    // Bilinear sample of the fine terrain raster: nearest sampling would turn
    // the lapse correction into repeated source-pixel blocks at 4K output.
    const x = ((column + 0.5) * terrain.width / width) - 0.5
    const y = Math.max(0, Math.min(terrain.height - 1, ((row + 0.5) * terrain.height / height) - 0.5))
    const x0 = Math.floor(x)
    const x1 = (x0 + 1) % terrain.width
    const wx0 = ((x0 % terrain.width) + terrain.width) % terrain.width
    const tx = x - x0
    const y0 = Math.floor(y)
    const y1 = Math.min(terrain.height - 1, y0 + 1)
    const ty = y - y0
    const a = terrain.elevation[y0 * terrain.width + wx0]
    const b = terrain.elevation[y0 * terrain.width + x1]
    const c = terrain.elevation[y1 * terrain.width + wx0]
    const d = terrain.elevation[y1 * terrain.width + x1]
    const value = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty
    return terrain.minM + value * span - terrain.seaLevelM
  }
}

// The climate model treats inland lakes as continental, not marine. A stale
// lake bit on an explicit ocean cell must never turn the open sea into a lake.
export function inlandLake(cell: { is_lake?: boolean; water_class?: string }) {
  return Boolean(cell.is_lake && cell.water_class !== 'ocean')
}

export function aboveSea(heightM: number) {
  return heightM > 0
}

/** Where a fine coast crosses a model cell, a four-corner footprint can miss
 * the requested side entirely. Search at most three mean cell diameters in
 * the ID raster. Never propagate a distant continent across an isolated gap. */
export function coastalSource(width: number, height: number, cells: number,
  source: (x: number, y: number) => number, usable: (index: number) => boolean) {
  const radius = Math.min(Math.ceil(width / 2), Math.ceil(3 * width / Math.sqrt(Math.PI * cells)))
  return (x: number, y: number) => {
    let best = -1, distance = radius * radius + 1
    for (let r = 1; r * r < distance; r++) {
      for (let dy = Math.max(-r, -y); dy <= Math.min(r, height - 1 - y); dy++) {
        const step = Math.abs(dy) === r ? 1 : r * 2
        for (let dx = -r; dx <= r; dx += step) {
          const d = dx * dx + dy * dy
          if (d >= distance) continue
          const i = source((x + dx + width) % width, y + dy)
          if (i < 0 || !usable(i)) continue
          best = i
          distance = d
        }
      }
    }
    return best
  }
}

/** Expand confirmed freshwater seeds over submerged pixels of the same
 * basin. Never seed a lake from elevation alone or enter an ocean cell.
 * Start with all seeds so liquid and frozen regions meet at the closest one. */
export function extendLakes(lakes: Uint8Array, width: number, canFlood: (i: number) => boolean) {
  let front: number[] = []
  for (let i = 0; i < lakes.length; i++) if (lakes[i] && canFlood(i)) front.push(i)
  while (front.length) {
    const next: number[] = []
    const visit = (i: number, lake: number) => {
      if (!lakes[i] && canFlood(i)) {
        lakes[i] = lake
        next.push(i)
      }
    }
    for (const i of front) {
      const x = i % width
      visit(x ? i - 1 : i + width - 1, lakes[i])
      visit(x + 1 < width ? i + 1 : i - width + 1, lakes[i])
      if (i >= width) visit(i - width, lakes[i])
      if (i + width < lakes.length) visit(i + width, lakes[i])
    }
    front = next
  }
}
