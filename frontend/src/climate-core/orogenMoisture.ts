// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
/** The head of the tropical circulation and the highs bounding it, in degrees north. */
export interface TemperatureBelts {
  itczDeg: number
  northHighDeg: number
  southHighDeg: number
}

const months = 12
const defaultBelts: TemperatureBelts = { itczDeg: 0, northHighDeg: 30, southHighDeg: -30 }

/** Tropical moisture feedback tapers from the convective core to either subtropical high. */
function tropicalWeight(latitudeDeg: number, belt: TemperatureBelts): number {
  const side = latitudeDeg >= belt.itczDeg
    ? belt.northHighDeg - belt.itczDeg : belt.itczDeg - belt.southHighDeg
  const taper = Math.max(0, Math.min(1, 2 * Math.abs(latitudeDeg - belt.itczDeg) / Math.max(5, side) - 1))
  return 1 - taper * taper * (3 - 2 * taper)
}

/** Precompute the humidity regime, land moisture and shortwave cloud adjustment. */
export function prepareTemperatureMoisture(
  latitude: Float64Array, columns: number, land: Float64Array,
  rainMmPerMonth: Float64Array | undefined, windBelts: readonly TemperatureBelts[] | undefined,
) {
  const belts = windBelts ?? Array<TemperatureBelts>(months).fill(defaultBelts)
  const yearly: TemperatureBelts = {
    itczDeg: belts.reduce((sum, belt) => sum + belt.itczDeg / months, 0),
    northHighDeg: belts.reduce((sum, belt) => sum + belt.northHighDeg / months, 0),
    southHighDeg: belts.reduce((sum, belt) => sum + belt.southHighDeg / months, 0),
  }
  const tropicalYear = latitude.map(phi => tropicalWeight(phi * 180 / Math.PI, yearly))
  const tropicalMonths = belts.map(belt => latitude.map(phi => tropicalWeight(phi * 180 / Math.PI, belt)))
  const landWetness = new Float64Array(land.length).fill(0.5)
  if (!rainMmPerMonth) return { tropicalYear, tropicalMonths, landWetness, cloudAlbedo: undefined }

  const rainfall = new Float64Array(land.length)
  const cloudAlbedo = new Float64Array(rainMmPerMonth.length)
  const area = latitude.map(phi => Math.cos(phi))
  for (let month = 0; month < months; month++) {
    const previous = (month + months - 1) % months
    const offset = month * land.length
    let cloudSum = 0
    let landArea = 0
    for (let point = 0; point < land.length; point++) {
      rainfall[point] += rainMmPerMonth[offset + point]
      const rain = (rainMmPerMonth[offset + point] + rainMmPerMonth[previous * land.length + point]) / 2
      const cloud = -Math.expm1(-Math.max(0, rain) / 100)
      cloudAlbedo[offset + point] = cloud
      const weight = land[point] * area[Math.floor(point / columns)]
      cloudSum += cloud * weight
      landArea += weight
    }
    const mean = landArea > 0 ? cloudSum / landArea : 0
    for (let point = 0; point < land.length; point++) {
      const anomaly = cloudAlbedo[offset + point] - mean
      const reduction = windBelts && anomaly > 0 ? 0.8 * tropicalMonths[previous][Math.floor(point / columns)] : 0
      cloudAlbedo[offset + point] = 0.262 * anomaly * (1 - reduction)
    }
  }
  for (let point = 0; point < land.length; point++) landWetness[point] = -Math.expm1(-rainfall[point] / 800)
  return { tropicalYear, tropicalMonths, landWetness, cloudAlbedo }
}

/** Derivative of the saturation curve used to scale the seasonal evaporative damping. */
function saturationSlope(temperatureC: number): number {
  const t = Math.max(-40, Math.min(40, temperatureC))
  return Math.exp(17.67 * t / (t + 243.5)) * (17.67 * 243.5) / (t + 243.5) ** 2
}

const saturationSlope25 = saturationSlope(25)

/** Compute the seasonal heat-loss coefficient for moist land and open water. */
export function dampSeasonalWm2K(temperatureC: number, moisture: number, tropical: number): number {
  return tropical === 0 ? 0 : 15 * tropical * moisture * saturationSlope(temperatureC) / saturationSlope25
}

/** Fraction of available energy going to equilibrium evaporation at this temperature. */
function equilibriumEvaporationShare(temperatureC: number): number {
  const t = Math.max(-40, Math.min(45, temperatureC))
  const slope = 4098 * 0.6108 * Math.exp(17.27 * t / (t + 237.3)) / (t + 237.3) ** 2
  return slope / (slope + 0.0665)
}

const evaporationShare25 = equilibriumEvaporationShare(25)

/** Diagnose cooling of wet land after the harmonics have been sampled. */
export function wetLandCoolingC(temperatureC: number, rainMm: number, land: number, tropicalSun: number): number {
  if (land === 0 || tropicalSun === 0) return 0
  const wetness = -Math.expm1(-Math.max(0, rainMm) / 100)
  return 2 * land * tropicalSun / 400 * equilibriumEvaporationShare(temperatureC) / evaporationShare25 * wetness
}
