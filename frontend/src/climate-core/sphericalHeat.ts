import { earthOrogenPlanet } from './orogenPlanet.ts'

interface ComplexField {
  real: Float64Array
  imag: Float64Array
}

interface Transport {
  north: Float64Array
  south: Float64Array
  east: Float64Array
  west: Float64Array
  area: Float64Array
}

interface LineFactors {
  inverse: ComplexField
  upper: ComplexField
  correction: ComplexField
  closure: ComplexField
}

interface HeatLevel extends Transport {
  rows: number
  columns: number
  damping: Float64Array
  diagonal: Float64Array
  storage: Float64Array
  realOnly: boolean
  referenceRelaxation: boolean
  solution: ComplexField
  rhs: ComplexField
  residual: ComplexField
  lineFactors: LineFactors
  coarse?: { level: HeatLevel; ratio: number }
}

const heatToleranceWm2 = 2e-6

export interface HeatSolveOptions {
  initial?: ComplexField
  relativeTolerance?: number
  /** Absolute residual floor in the same units and norm as the equation's right-hand side. */
  absoluteTolerance?: number
  advection?: SphericalAdvection
  faceTransport?: SphericalFaceTransport
  /** Use shared face fluxes for a conserved substance. Each fraction belongs to the cell's east or north face. */
  conservative?: boolean
  openFaces?: { east: Float64Array; north: Float64Array }
  /** The caller handles nonlinear progress after an intentionally bounded linear iteration. */
  cycleBudget?: number
  /** Allow extra iterations while retaining the original residual check. */
  cycleLimit?: number
  /** Switch to fine-grid line solves after this many cycles, or sooner if the residual grows. */
  lineRelaxationAfter?: number
  /** Match the reference circulation hierarchy and residual norm at sensitive feedback boundaries. */
  referenceRelaxation?: boolean
  /** Read the original operator's last residual before discarding the level. */
  onResidual?: (field: ComplexField) => void
}

/** Cell-centred heat-carrying wind on the same grid as the temperature. */
export interface SphericalAdvection {
  eastMs: Float64Array
  northMs: Float64Array
  velocityScale: number
  radiusM?: number
}

/** Directional face rates use planet area as the common normalization of both neighbouring cells. */
export interface SphericalFaceTransport {
  eastForward: Float64Array
  eastBackward: Float64Array
  northForward: Float64Array
  northBackward: Float64Array
  scale: number
}

type Diffusivity = number | Float64Array

/** Allocate the real and imaginary components of a single harmonic field. */
function complexField(size: number): ComplexField {
  return { real: new Float64Array(size), imag: new Float64Array(size) }
}

/** Divide a shared meridional edge conductance by each receiving latitude band's area. */
export function meridionalTransport(rows: number, diffusivityWm2K: Diffusivity) {
  const north = new Float64Array(rows)
  const south = new Float64Array(rows)
  const area = new Float64Array(rows)
  const spacing = Math.PI / rows
  let previousEdge = 0
  for (let row = 0; row < rows; row++) {
    const edgeAngle = (row + 1) * spacing
    area[row] = Math.cos(row * spacing) - Math.cos(edgeAngle)
    const diffusivity = typeof diffusivityWm2K === 'number' ? diffusivityWm2K
      : (diffusivityWm2K[row] + diffusivityWm2K[Math.min(rows - 1, row + 1)]) / 2
    const nextEdge = row + 1 < rows ? diffusivity * Math.sin(edgeAngle) / spacing : 0
    north[row] = previousEdge / area[row]
    south[row] = nextEdge / area[row]
    previousEdge = nextEdge
  }
  return { north, south, area }
}

/** Build a hierarchy on the same sphere, retaining the area-weighted storage on each coarse cell. */
function buildLevel(
  rows: number, columns: number, damping: Float64Array, storage: Float64Array,
  meridionalDiffusivity: Diffusivity, zonalDiffusivity: Diffusivity, realOnly: boolean, options?: HeatSolveOptions,
): HeatLevel {
  const { advection, conservative, openFaces, faceTransport, referenceRelaxation = false } = options ?? {}
  const radiusM = advection?.radiusM ?? earthOrogenPlanet.radiusM
  const band = meridionalTransport(rows, meridionalDiffusivity)
  if (referenceRelaxation) {
    const spacing = Math.PI / rows
    const geometry = 2 * Math.sin(spacing / 2) / spacing
    for (let row = 0; row < rows; row++) {
      band.north[row] *= geometry
      band.south[row] *= geometry
    }
  }
  const longitudeSpacing = 2 * Math.PI / columns
  const points = rows * columns
  const level: HeatLevel = {
    north: new Float64Array(points), south: new Float64Array(points),
    east: new Float64Array(points), west: new Float64Array(points),
    area: band.area, rows, columns, damping: conservative ? damping.slice() : damping,
    storage, realOnly, referenceRelaxation, diagonal: new Float64Array(points),
    solution: complexField(points), rhs: complexField(points), residual: complexField(points),
    lineFactors: {
      inverse: complexField(points), upper: complexField(points),
      correction: complexField(points), closure: complexField(rows),
    },
  }
  const meridionalScale = (advection?.velocityScale ?? 0) / (radiusM * Math.PI / rows)
  for (let row = 0; row < rows; row++) {
    const zonalSpacing = Math.sin(Math.PI * (row + 0.5) / rows) * longitudeSpacing
    const zonalScale = (advection?.velocityScale ?? 0) / (radiusM * zonalSpacing)
    const zonalDiffusion = (typeof zonalDiffusivity === 'number' ? zonalDiffusivity : zonalDiffusivity[row])
      / zonalSpacing ** 2
    for (let point = row * columns; point < (row + 1) * columns; point++) {
      if (conservative) {
        const left = point % columns === 0 ? point + columns - 1 : point - 1
        const right = point % columns === columns - 1 ? point - columns + 1 : point + 1
        const eastOpen = openFaces?.east[point] ?? 1
        const westOpen = openFaces?.east[left] ?? 1
        const northOpen = row > 0 ? openFaces?.north[point] ?? 1 : 0
        const southOpen = row + 1 < rows ? openFaces?.north[point + columns] ?? 1 : 0
        const velocityEast = advection?.eastMs[point] ?? 0
        const velocityNorth = advection?.northMs[point] ?? 0
        const northFaceScale = (advection?.velocityScale ?? 0) * Math.sin(Math.PI * row / rows)
          / (radiusM * band.area[row])
        const southFaceScale = (advection?.velocityScale ?? 0) * Math.sin(Math.PI * (row + 1) / rows)
          / (radiusM * band.area[row])
        const e = eastOpen * zonalScale * (velocityEast + (advection?.eastMs[right] ?? 0)) / 2
        const w = westOpen * zonalScale * (velocityEast + (advection?.eastMs[left] ?? 0)) / 2
        const n = northOpen * northFaceScale * (velocityNorth + (advection?.northMs[point - columns] ?? 0)) / 2
        const s = southOpen * southFaceScale * (velocityNorth + (advection?.northMs[point + columns] ?? 0)) / 2
        level.west[point] = zonalDiffusion * westOpen + Math.max(w, 0)
        level.east[point] = zonalDiffusion * eastOpen + Math.max(-e, 0)
        level.north[point] = band.north[row] * northOpen + Math.max(-n, 0)
        level.south[point] = band.south[row] * southOpen + Math.max(s, 0)
        level.damping[point] += e - w + n - s
        if (faceTransport) {
          const inverseArea = faceTransport.scale * (2 * columns) / band.area[row]
          const forwardEast = faceTransport.eastForward[point]
          const backwardWest = faceTransport.eastBackward[left]
          const forwardNorth = row > 0 ? faceTransport.northForward[point] : 0
          const backwardSouth = row + 1 < rows ? faceTransport.northBackward[point + columns] : 0
          const incomingWest = faceTransport.eastForward[left]
          const incomingEast = faceTransport.eastBackward[point]
          const incomingNorth = row > 0 ? faceTransport.northBackward[point] : 0
          const incomingSouth = row + 1 < rows ? faceTransport.northForward[point + columns] : 0
          level.west[point] += incomingWest * inverseArea
          level.east[point] += incomingEast * inverseArea
          level.north[point] += incomingNorth * inverseArea
          level.south[point] += incomingSouth * inverseArea
          level.damping[point] += inverseArea * (forwardEast + backwardWest + forwardNorth + backwardSouth
            - incomingWest - incomingEast - incomingNorth - incomingSouth)
        }
        level.diagonal[point] = level.damping[point] + level.west[point] + level.east[point]
          + level.north[point] + level.south[point]
        continue
      }
      const eastward = (advection?.eastMs[point] ?? 0) * zonalScale
      const northward = (advection?.northMs[point] ?? 0) * meridionalScale
      level.west[point] = zonalDiffusion + Math.max(eastward, 0)
      level.east[point] = zonalDiffusion + Math.max(-eastward, 0)
      level.north[point] = row > 0 ? band.north[row] + Math.max(-northward, 0) : 0
      level.south[point] = row + 1 < rows ? band.south[row] + Math.max(northward, 0) : 0
      level.diagonal[point] = damping[point] + level.west[point] + level.east[point]
        + level.north[point] + level.south[point]
    }
  }
  for (let row = 0; row < rows; row++) factorLine(level, row)
  const ratio = (referenceRelaxation ? [2] : [2, 3, 5]).find(value =>
    rows % value === 0 && columns % value === 0 && columns / value >= 3 && (!referenceRelaxation || rows / value >= 12))
  if (ratio !== undefined) {
    const coarseStorage = new Float64Array(points / ratio ** 2)
    const coarseDamping = new Float64Array(coarseStorage.length)
    restrict(level, ratio, storage, coarseStorage)
    restrict(level, ratio, damping, coarseDamping)
    let coarseAdvection: SphericalAdvection | undefined
    if (advection) {
      const eastMs = new Float64Array(coarseStorage.length)
      const northMs = new Float64Array(coarseStorage.length)
      restrict(level, ratio, advection.eastMs, eastMs)
      restrict(level, ratio, advection.northMs, northMs)
      coarseAdvection = { ...advection, eastMs, northMs }
    }
    let coarseFaces: HeatSolveOptions['openFaces']
    if (openFaces) {
      const east = new Float64Array(coarseStorage.length)
      const north = new Float64Array(coarseStorage.length)
      const coarseColumns = columns / ratio
      for (let row = 0; row < rows; row += ratio) {
        for (let column = 0; column < columns; column += ratio) {
          const coarsePoint = row / ratio * coarseColumns + column / ratio
          for (let local = 0; local < ratio; local++) {
            east[coarsePoint] += openFaces.east[(row + local) * columns + column + ratio - 1] / ratio
            north[coarsePoint] += openFaces.north[row * columns + column + local] / ratio
          }
        }
      }
      coarseFaces = { east, north }
    }
    level.coarse = {
      level: buildLevel(rows / ratio, columns / ratio, coarseDamping, coarseStorage,
        restrictDiffusivity(meridionalDiffusivity, ratio), restrictDiffusivity(zonalDiffusivity, ratio), realOnly,
        { advection: coarseAdvection, conservative, openFaces: coarseFaces,
          faceTransport: faceTransport && restrictFaceTransport(faceTransport, rows, columns, ratio), referenceRelaxation }),
      ratio,
    }
  }
  return level
}

/** Aggregate directional fine faces that lie on the coarse boundaries. */
function restrictFaceTransport(faces: SphericalFaceTransport, rows: number, columns: number, ratio: number) {
  const coarseColumns = columns / ratio
  const count = rows * columns / ratio ** 2
  const coarse: SphericalFaceTransport = { eastForward: new Float64Array(count), eastBackward: new Float64Array(count),
    northForward: new Float64Array(count), northBackward: new Float64Array(count), scale: faces.scale }
  for (let row = 0; row < rows; row += ratio) {
    for (let column = 0; column < columns; column += ratio) {
      const i = row / ratio * coarseColumns + column / ratio
      for (let offset = 0; offset < ratio; offset++) {
        const east = (row + offset) * columns + column + ratio - 1
        const north = row * columns + column + offset
        coarse.eastForward[i] += faces.eastForward[east]
        coarse.eastBackward[i] += faces.eastBackward[east]
        coarse.northForward[i] += faces.northForward[north]
        coarse.northBackward[i] += faces.northBackward[north]
      }
    }
  }
  return coarse
}

/** Average the coefficient of each set of latitude rows for a coarse operator. */
function restrictDiffusivity(values: Diffusivity, ratio: number): Diffusivity {
  if (typeof values === 'number') return values
  return Float64Array.from({ length: values.length / ratio }, (_, row) => {
    let sum = 0
    for (let local = 0; local < ratio; local++) sum += values[row * ratio + local]
    return sum / ratio
  })
}

/** Restrict a fine field to coarse cell averages using spherical area. */
function restrict(level: HeatLevel, ratio: number, fine: Float64Array, coarse: Float64Array) {
  const columns = level.columns / ratio
  for (let row = 0; row < level.rows; row += ratio) {
    let area = 0
    for (let dy = 0; dy < ratio; dy++) area += level.area[row + dy]
    for (let column = 0; column < level.columns; column += ratio) {
      let sum = 0
      for (let dy = 0; dy < ratio; dy++) {
        const base = (row + dy) * level.columns + column
        for (let dx = 0; dx < ratio; dx++) sum += level.area[row + dy] * fine[base + dx]
      }
      coarse[row / ratio * columns + column / ratio] = sum / (area * ratio)
    }
  }
}

/** Factor a longitude ring with its wraparound entries represented by a rank-one correction. */
function factorLine(level: HeatLevel, row: number) {
  const { columns, east, west, diagonal, storage, realOnly, lineFactors: factors } = level
  const base = row * columns
  const end = base + columns - 1
  const wrap = west[base] / diagonal[base]
  for (let index = base; index <= end; index++) {
    let real = diagonal[index]
    let imag = storage[index]
    if (index === base) {
      real += diagonal[base]
    } else {
      real += west[index] * factors.upper.real[index - 1]
      imag += west[index] * factors.upper.imag[index - 1]
    }
    if (index === end) real += wrap * east[end]
    const norm = real * real + imag * imag
    factors.inverse.real[index] = realOnly ? 1 / real : real / norm
    factors.upper.real[index] = -east[index] * factors.inverse.real[index]
    if (!realOnly) {
      factors.inverse.imag[index] = -imag / norm
      factors.upper.imag[index] = -east[index] * factors.inverse.imag[index]
    }
  }
  factors.correction.real[base] = -diagonal[base]
  factors.correction.real[end] = -east[end]
  solveLine(factors.correction, factors, base, end, west, realOnly)
  const real = 1 + factors.correction.real[base] + wrap * factors.correction.real[end]
  const imag = factors.correction.imag[base] + wrap * factors.correction.imag[end]
  const norm = real * real + imag * imag
  factors.closure.real[row] = realOnly ? 1 / real : real / norm
  if (!realOnly) factors.closure.imag[row] = -imag / norm
}

/** Apply the factored tridiagonal inverse to one longitude row. */
function solveLine(
  field: ComplexField, factors: LineFactors, base: number, end: number, west: Float64Array, realOnly: boolean,
) {
  if (realOnly) {
    const values = field.real
    values[base] *= factors.inverse.real[base]
    for (let index = base + 1; index <= end; index++) {
      values[index] = (values[index] + west[index] * values[index - 1]) * factors.inverse.real[index]
    }
    for (let index = end - 1; index >= base; index--) {
      values[index] -= factors.upper.real[index] * values[index + 1]
    }
    return
  }
  for (let index = base; index <= end; index++) {
    const real = field.real[index] + (index === base ? 0 : west[index] * field.real[index - 1])
    const imag = field.imag[index] + (index === base ? 0 : west[index] * field.imag[index - 1])
    field.real[index] = real * factors.inverse.real[index] - imag * factors.inverse.imag[index]
    field.imag[index] = imag * factors.inverse.real[index] + real * factors.inverse.imag[index]
  }
  for (let index = end - 1; index >= base; index--) {
    field.real[index] -= factors.upper.real[index] * field.real[index + 1]
      - factors.upper.imag[index] * field.imag[index + 1]
    field.imag[index] -= factors.upper.real[index] * field.imag[index + 1]
      + factors.upper.imag[index] * field.real[index + 1]
  }
}

/** Relax alternate latitude rows, solving the strongly coupled longitude direction implicitly. */
function relax(level: HeatLevel, firstRow: number) {
  const { columns, rows, diagonal, solution, rhs, north, south, west, lineFactors, realOnly, referenceRelaxation } = level
  const { real, imag } = solution
  const length = referenceRelaxation ? rows : Math.ceil((rows - firstRow) / 2)
  for (let step = 0; step < length; step++) {
    const row = referenceRelaxation ? (firstRow === 0 ? step : rows - step - 1) : 2 * step + firstRow
    const base = row * columns
    const end = base + columns - 1
    const northOffset = row > 0 ? -columns : 0
    const southOffset = row + 1 < rows ? columns : 0
    for (let index = base; index <= end; index++) {
      real[index] = rhs.real[index] + north[index] * real[index + northOffset] + south[index] * real[index + southOffset]
      if (!realOnly) {
        imag[index] = rhs.imag[index] + north[index] * imag[index + northOffset] + south[index] * imag[index + southOffset]
      }
    }
    solveLine(solution, lineFactors, base, end, west, realOnly)
    const wrap = west[base] / diagonal[base]
    const closureReal = real[base] + wrap * real[end]
    const correction = lineFactors.correction
    if (realOnly) {
      const factor = closureReal * lineFactors.closure.real[row]
      for (let index = base; index <= end; index++) real[index] -= factor * correction.real[index]
    } else {
      const closureImag = imag[base] + wrap * imag[end]
      const factorReal = closureReal * lineFactors.closure.real[row] - closureImag * lineFactors.closure.imag[row]
      const factorImag = closureImag * lineFactors.closure.real[row] + closureReal * lineFactors.closure.imag[row]
      for (let index = base; index <= end; index++) {
        real[index] -= factorReal * correction.real[index] - factorImag * correction.imag[index]
        imag[index] -= factorImag * correction.real[index] + factorReal * correction.imag[index]
      }
    }
  }
}

/** Evaluate the original energy residual, using temperature differences across each face. */
function residual(level: HeatLevel, useNorm = false): number {
  const { columns, rows, damping, storage, north, south, east, west, solution, rhs, realOnly } = level
  let maximum = 0
  let sumSquares = 0
  for (let row = 0; row < rows; row++) {
    const weight = level.referenceRelaxation ? Math.sin(Math.PI * (row + 0.5) / rows) : 1
    const base = row * columns
    const northOffset = row > 0 ? -columns : 0
    const southOffset = row + 1 < rows ? columns : 0
    for (let column = 0; column < columns; column++) {
      const index = base + column
      const left = base + (column === 0 ? columns - 1 : column - 1)
      const right = base + (column + 1 === columns ? 0 : column + 1)
      const real = solution.real[index]
      const imag = solution.imag[index]
      const valueReal = rhs.real[index] - (damping[index] * real - storage[index] * imag
        + north[index] * (real - solution.real[index + northOffset])
        + south[index] * (real - solution.real[index + southOffset])
        + west[index] * (real - solution.real[left]) + east[index] * (real - solution.real[right]))
      const valueImag = realOnly ? 0 : rhs.imag[index] - (damping[index] * imag + storage[index] * real
        + north[index] * (imag - solution.imag[index + northOffset])
        + south[index] * (imag - solution.imag[index + southOffset])
        + west[index] * (imag - solution.imag[left]) + east[index] * (imag - solution.imag[right]))
      level.residual.real[index] = valueReal
      if (!realOnly) level.residual.imag[index] = valueImag
      if (useNorm) {
        sumSquares += weight * (valueReal * valueReal + valueImag * valueImag)
      } else {
        maximum = Math.max(maximum, Math.abs(valueReal), Math.abs(valueImag))
      }
    }
  }
  return useNorm ? Math.sqrt(sumSquares) : maximum
}

/** Add a bilinearly interpolated coarse correction with periodic longitude. */
function prolong(level: HeatLevel, coarse: HeatLevel, ratio: number, fine: Float64Array, correction: Float64Array) {
  for (let row = 0; row < level.rows; row++) {
    const y = Math.max(0, Math.min(coarse.rows - 1, (row + 0.5) / ratio - 0.5))
    const top = Math.floor(y)
    const bottom = Math.min(top + 1, coarse.rows - 1)
    const fy = y - top
    for (let column = 0; column < level.columns; column++) {
      const x = (column + 0.5) / ratio - 0.5
      const left = Math.floor(x)
      const a = left < 0 ? coarse.columns - 1 : left
      const b = (a + 1) % coarse.columns
      const fx = x - left
      const upper = correction[top * coarse.columns + a] * (1 - fx) + correction[top * coarse.columns + b] * fx
      const lower = correction[bottom * coarse.columns + a] * (1 - fx) + correction[bottom * coarse.columns + b] * fx
      fine[row * level.columns + column] += upper * (1 - fy) + lower * fy
    }
  }
}

/** Remove the large-scale residual on coarser grids between longitude-line relaxation sweeps. */
function cycle(level: HeatLevel) {
  if (level.coarse === undefined) {
    for (let sweep = 0; sweep < (level.referenceRelaxation ? 48 : 24); sweep++) relax(level, sweep % 2)
    return
  }
  const { level: coarse, ratio } = level.coarse
  relax(level, 0)
  relax(level, 1)
  residual(level)
  restrict(level, ratio, level.residual.real, coarse.rhs.real)
  coarse.solution.real.fill(0)
  if (!level.realOnly) {
    restrict(level, ratio, level.residual.imag, coarse.rhs.imag)
    coarse.solution.imag.fill(0)
  }
  cycle(coarse)
  prolong(level, coarse, ratio, level.solution.real, coarse.solution.real)
  if (!level.realOnly) prolong(level, coarse, ratio, level.solution.imag, coarse.solution.imag)
  relax(level, 1)
  relax(level, 0)
}

/** Solve one two-dimensional heat harmonic and replace its forcing with the temperature response. */
export function solveSphericalHeat(
  forcing: ComplexField, rows: number, columns: number, capacity: Float64Array, damping: number | Float64Array,
  meridionalDiffusivity: Diffusivity, zonalDiffusivity: Diffusivity, frequency: number,
  options?: HeatSolveOptions,
) {
  if (options?.faceTransport && !options.conservative) {
    throw new RangeError('Shared face transport requires the conservative spherical solver')
  }
  const reaction = typeof damping === 'number' ? new Float64Array(rows * columns).fill(damping) : damping
  const realOnly = frequency === 0 && forcing.imag.every(value => value === 0)
    && (!options?.initial || options.initial.imag.every(value => value === 0))
  const level = buildLevel(rows, columns, reaction, capacity.map(value => value * frequency),
    meridionalDiffusivity, zonalDiffusivity, realOnly, options)
  level.rhs.real.set(forcing.real)
  level.rhs.imag.set(forcing.imag)
  if (options?.initial) {
    level.solution.real.set(options.initial.real)
    level.solution.imag.set(options.initial.imag)
  }
  const useNorm = options?.relativeTolerance !== undefined
  let threshold = options?.absoluteTolerance ?? heatToleranceWm2
  if (!Number.isFinite(threshold) || threshold < 0) throw new RangeError('Invalid absolute residual tolerance')
  if (options?.relativeTolerance !== undefined) {
    let energy = 0
    for (let index = 0; index < forcing.real.length; index++) {
      energy += forcing.real[index] ** 2 + forcing.imag[index] ** 2
    }
    threshold = Math.max(Math.sqrt(energy) * options.relativeTolerance, threshold)
  }
  let error = residual(level, useNorm)
  const cycleLimit = options?.cycleBudget ?? options?.cycleLimit ?? 80
  let lineAfter = options?.lineRelaxationAfter ?? Infinity
  for (let iteration = 0; iteration < cycleLimit && error > threshold; iteration++) {
    if (iteration < lineAfter) {
      cycle(level)
    } else {
      relax(level, 0)
      relax(level, 1)
    }
    const previous = error
    error = residual(level, useNorm)
    if (options?.lineRelaxationAfter !== undefined && iteration < lineAfter && !(error < previous)) {
      // The coarse correction can amplify polar transport errors. Restart from the
      // original estimate on the fine grid, with the same operator and tolerance.
      lineAfter = iteration + 1
      level.solution.real.set(options.initial?.real ?? new Float64Array(rows * columns))
      level.solution.imag.set(options.initial?.imag ?? new Float64Array(rows * columns))
      error = residual(level, useNorm)
    }
  }
  if (!Number.isFinite(error) || (options?.cycleBudget === undefined && error > threshold)) {
    throw new Error(`Spherical heat solve did not converge (residual ${error} W/m²)`)
  }
  options?.onResidual?.(level.residual)
  forcing.real.set(level.solution.real)
  forcing.imag.set(level.solution.imag)
  return error
}
