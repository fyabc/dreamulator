import type { DryCoreConfig } from './dryCore'
import { TRIPLE_POINT_K, TRIPLE_POINT_VAPOR_PRESSURE_PA, TETENS_SLOPE, TETENS_TEMPERATURE_OFFSET_K } from './moistColumn'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { stockSublimationHeatJPerKg, stockVaporHeatCapacityJPerKgK, stockVaporizationHeatJPerKg,
  stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'
import { stockColumnBoundaryWgsl } from './stockColumnBoundaryWgsl'
import { stockColumnConvectionWgsl } from './stockColumnConvectionWgsl'
import { stockColumnFalloutWgsl } from './stockColumnFalloutWgsl'
import type { StockColumnLayout } from './stockColumnWebGpuLayout'

/** Evaluate the fixed sigma geometry in double precision before compiling the column kernels. */
function stockColumnCoefficients({ gravityMPerS2: gravity, gasConstantJPerKgK: gas, specificHeatJPerKgK: heatCapacity }: DryCoreConfig) {
  const width = SIGMA_LAYER_WIDTH
  const kappa = gas / heatCapacity
  const heightScale = gas * 250 / gravity
  const sigma = SIGMA_CENTERS
  const exner = sigma.map(value => value ** kappa)
  const exnerFace = sigma.slice(1).map((_, upper) => ((upper + 1) * width) ** kappa)
  const interfaces = Array.from({ length: SIGMA_LAYER_COUNT + 1 }, (_, face) => face / SIGMA_LAYER_COUNT)
  const widths = interfaces.slice(1).map((lower, layer) => lower - interfaces[layer])
  const adjust = interfaces.slice(1).map((lower, layer) => ((lower + interfaces[layer]) / 2) ** kappa)
  const heights = exnerFace.map((_, upper) => -heightScale * Math.log((upper + 1) * width))
  const similarity = heights.map((height, upper) => {
    const spacing = heightScale * Math.log(sigma[upper + 1] / sigma[upper])
    return Math.sqrt((Math.expm1(Math.log1p(spacing / height) / 3) / spacing) ** 3 / height)
  })
  /** Limit vertical mixing by the surface height and the asymptotic mixing length. */
  const lengths = (limit: number) => heights.map(height => (1 / (1 / limit + 1 / (0.4 * height))) ** 2)
  return { SIGMA: sigma, EXNER: exner, FACE_EXNER: exnerFace, DRY_WIDTH: widths, DRY_EXNER: adjust,
    DRY_HEAT: adjust.map((factor, layer) => factor * widths[layer]), SIMILARITY: similarity,
    MOMENTUM_LENGTH_SQUARED: lengths(160), SCALAR_LENGTH_SQUARED: lengths(160 * Math.sqrt(1.5 * 5)),
    LIFT_FACTOR: sigma.slice(0, -1).map((value, layer) => (value / sigma[layer + 1]) ** kappa),
    SIGMA_SPACING: sigma.slice(0, -1).map((value, upper) => sigma[upper + 1] - value),
    CLOUD_THICKNESS: sigma.map((value, layer) => Math.log((layer + 1) * width / (layer === 0 ? value : layer * width))) }
}

/** Assemble the shared bindings, static geometry and the three stock column kernels. */
export function stockColumnShader(workgroupSize: number, layout: StockColumnLayout, config: DryCoreConfig) {
  const fields = { ...layout.input, ...layout.output, ...layout.scratch }
  const offsets = Object.entries(fields).map(([name, offset]) => `const col_${name} = ${offset}u;`).join('\n')
  const tables = Object.entries(stockColumnCoefficients(config)).map(([name, values]) =>
    `const ${name} = array<f32, ${values.length}>(${values.map(value => `f32(${value})`).join(', ')});`).join('\n')
  const gas = config.gasConstantJPerKgK
  const bottomSigma = SIGMA_CENTERS[SIGMA_LAYER_COUNT - 1]
  const values = {
    WIDTH: SIGMA_LAYER_WIDTH, GRAVITY: config.gravityMPerS2, GAS: gas, CP: config.specificHeatJPerKgK,
    RATIO: gas / stockWaterVaporGasConstantJPerKgK, VIRTUAL: stockWaterVaporGasConstantJPerKgK / gas - 1,
    TRIPLE: TRIPLE_POINT_K, VAPOR_CP: stockVaporHeatCapacityJPerKgK, VAPORIZATION: stockVaporizationHeatJPerKg,
    SUBLIMATION: stockSublimationHeatJPerKg, BOTTOM_POTENTIAL: bottomSigma ** (-gas / config.specificHeatJPerKgK),
    LOG_BOTTOM_SIGMA: Math.log(bottomSigma), TETENS_PRESSURE: TRIPLE_POINT_VAPOR_PRESSURE_PA,
    TETENS_COEFFICIENT: TETENS_SLOPE, TETENS_OFFSET: TETENS_TEMPERATURE_OFFSET_K,
    TETENS_DERIVATIVE: TETENS_SLOPE * (TRIPLE_POINT_K - TETENS_TEMPERATURE_OFFSET_K),
  }
  const constants = Object.entries(values).map(([name, value]) => `const ${name}: f32 = ${value};`).join('\n')
  return [offsets, tables, constants, `const COLUMN_WORKGROUP = ${workgroupSize}u;`,
    stockColumnBoundaryWgsl, stockColumnConvectionWgsl, stockColumnFalloutWgsl].join('\n')
}
