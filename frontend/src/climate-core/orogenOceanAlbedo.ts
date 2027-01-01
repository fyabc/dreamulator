// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { earthOrogenPlanet, type OrogenPlanet } from './orogenPlanet.ts'

const minimumWavelengthUm = 0.316
const visibleCutoffUm = 0.75
const maximumWavelengthUm = 100
const planckExponentUmK = 14387.7735383
const referencePressureHpa = 1011
const referenceGravityMs2 = 9.80665
// Effective cloud optical depth from paired shortwave replays over open ocean.
const cloudOpticalDepth = 0.265

/** Integrate blackbody power and its wavelength-to-the-minus-four moment on a log grid. */
function bandMoments(temperatureK: number, firstUm: number, lastUm: number) {
  const samples = 1024
  const width = Math.log(lastUm / firstUm) / samples
  let power = 0
  let scattering = 0
  for (let i = 0; i < samples; i++) {
    const wavelength = firstUm * Math.exp((i + 0.5) * width)
    const exponent = (planckExponentUmK / wavelength) / temperatureK
    if (exponent > 700) continue
    // Integration in log wavelength and removal of the common temperature factor.
    const energy = (exponent === 0 ? 1 : exponent / Math.expm1(exponent)) / wavelength ** 3
    power += energy
    scattering += energy / wavelength ** 4
  }
  return { power: power * width, scattering: scattering * width }
}

function stellarShortwave(temperatureK: number) {
  const visible = bandMoments(temperatureK, minimumWavelengthUm, visibleCutoffUm)
  const infrared = bandMoments(temperatureK, visibleCutoffUm, maximumWavelengthUm)
  const power = visible.power + infrared.power
  return power > 0
    ? { visible: visible.power / power, scattering: (visible.scattering + infrared.scattering) / power }
    : { visible: 0, scattering: 0 }
}

const solarShortwave = stellarShortwave(earthOrogenPlanet.stellarTemperatureK)

/** Map a Planck spectrum onto the stock visible/infrared split and Rayleigh optics. */
export function stellarShortwaveOptics(temperatureK: number) {
  const star = stellarShortwave(temperatureK)
  // Each stock optical band receives 50% of the reference beam.
  // Change their relative incident weights by the corresponding Planck ratios.
  const visible = star.visible / solarShortwave.visible
  const infrared = (1 - star.visible) / (1 - solarShortwave.visible)
  return {
    visibleIrradianceFraction: visible / (visible + infrared),
    rayleighSpectralScale: star.visible > 0
      ? (star.scattering / solarShortwave.scattering) * (solarShortwave.visible / star.visible)
      : 0,
  }
}

/** Estimate the daily ocean reflectance shift from a solar-spectrum baseline at the same air mass. */
export function openOceanSpectralAlbedo(planet: OrogenPlanet) {
  if (planet.stellarTemperatureK === earthOrogenPlanet.stellarTemperatureK) return () => 0
  const star = stellarShortwave(planet.stellarTemperatureK)
  const rayleighScale = star.visible > 0
    ? (star.scattering / solarShortwave.scattering) * (solarShortwave.visible / star.visible)
    : 0
  const columnMassScale = (planet.meanSeaLevelPressureHpa / referencePressureHpa)
    * (referenceGravityMs2 / planet.gravityMs2)
  if (columnMassScale === 0) return () => 0
  return (latitudeRad: number, declinationRad: number) => {
    const meanZenithCosine = Math.sin(latitudeRad) * Math.sin(declinationRad)
    const amplitude = Math.cos(latitudeRad) * Math.cos(declinationRad)
    const sunset = Math.acos(Math.max(-1, Math.min(1, -meanZenithCosine / amplitude)))
    let reflected = 0
    let incident = 0
    const samples = 16
    for (let i = 0; i < samples; i++) {
      const mu = meanZenithCosine + amplitude * Math.cos((i + 0.5) * sunset / samples)
      if (mu <= 0) continue
      // The clear-sky fit normalizes optical depth by surface pressure divided by gravity.
      const opticalPath = Math.log1p(-0.219 / (1 + 0.816 * mu)) * columnMassScale
      const actual = rayleighScale > 0 ? -star.visible * Math.expm1(rayleighScale * opticalPath) : 0
      const solar = -solarShortwave.visible * Math.expm1(opticalPath)
      const cloudTransmission = Math.exp(-cloudOpticalDepth / mu)
      reflected += mu * (actual - solar) * cloudTransmission
      incident += mu
    }
    return incident > 0 ? reflected / incident : 0
  }
}
