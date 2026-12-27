/** Equal-angle global cell centres ordered from north to south. */
export function latitudeCentersDeg(rows: number): Float64Array {
  return Float64Array.from({ length: rows }, (_, row) => 90 - (row + 0.5) * 180 / rows)
}

/** Average fine cells by spherical area into an aligned coarse grid. */
export function averageClimateGrid(field: Float64Array, columns: number, ratio: number): Float64Array {
  const coarseColumns = columns / ratio
  const coarseRows = field.length / columns / ratio
  const weights = latitudeCentersDeg(coarseRows * ratio).map(latitude => Math.cos(latitude * Math.PI / 180))
  const mean = new Float64Array(coarseRows * coarseColumns)
  for (let row = 0; row < coarseRows; row++) {
    let totalWeight = 0
    // Match the numerator's addition order so all-land cells average to exactly 1.
    // Even a one-ulp overshoot makes the sea share negative in the pressure model.
    for (let localRow = 0; localRow < ratio; localRow++) {
      const weight = weights[row * ratio + localRow]
      for (let localColumn = 0; localColumn < ratio; localColumn++) totalWeight += weight
    }
    for (let column = 0; column < coarseColumns; column++) {
      let total = 0
      for (let localRow = 0; localRow < ratio; localRow++) {
        const fineRow = row * ratio + localRow
        const start = fineRow * columns + column * ratio
        for (let localColumn = 0; localColumn < ratio; localColumn++) {
          total += weights[fineRow] * field[start + localColumn]
        }
      }
      mean[row * coarseColumns + column] = total / totalWeight
    }
  }
  return mean
}

/** Interpolate between coarse cell centres, with wrapped longitude and constant polar extension. */
export function refineClimateGrid(
  field: Float64Array, columns: number, ratio: number, target: Float64Array, offset: number,
): void {
  if (ratio === 1) {
    target.set(field, offset)
    return
  }
  const rows = field.length / columns
  for (let row = 0; row < rows * ratio; row++) {
    const y = Math.max(0, Math.min(rows - 1, (row + 0.5) / ratio - 0.5))
    const north = Math.floor(y)
    const south = Math.min(north + 1, rows - 1)
    const fy = y - north
    for (let column = 0; column < columns * ratio; column++) {
      const x = (column + 0.5) / ratio - 0.5
      const west = Math.floor(x)
      const fx = x - west
      const i = (west + columns) % columns
      const j = (i + 1) % columns
      target[offset + row * columns * ratio + column] =
        (1 - fy) * ((1 - fx) * field[north * columns + i] + fx * field[north * columns + j])
        + fy * ((1 - fx) * field[south * columns + i] + fx * field[south * columns + j])
    }
  }
}
