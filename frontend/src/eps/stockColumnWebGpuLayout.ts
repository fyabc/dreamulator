import { SIGMA_LAYER_COUNT as levels } from './sigmaColumn'

export const columnParameterCount = 4 + levels

/** Lay out the shared radiation input, readback fields and GPU-only column intermediates. */
export function stockColumnLayout(afterInput: number, afterRadiation: number) {
  const east = afterInput
  const north = east + levels
  const transport = north + levels
  const surface = transport + levels
  const temperature = afterRadiation
  const humidity = temperature + levels
  const eastOut = humidity + levels
  const northOut = eastOut + levels
  const cloud = northOut + levels
  const liquid = cloud + levels
  const exchange = liquid + levels
  const rain = exchange + 5
  const status = rain + 3
  const mixedTemperature = status + 1
  const mixedHumidity = mixedTemperature + levels
  const supply = mixedHumidity + levels
  const convectedTemperature = supply + levels
  const convectedHumidity = convectedTemperature + levels
  const rainSource = convectedHumidity + levels
  const cloudFlags = rainSource + levels
  const adjustedTemperature = cloudFlags + levels
  const adjustedHumidity = adjustedTemperature + levels
  const dryEastRate = adjustedHumidity + levels
  const dryNorthRate = dryEastRate + levels
  const dryHeatRate = dryNorthRate + levels
  const surfaceForcing = dryHeatRate + levels
  return {
    input: { east, north, transport, surface },
    output: { temperature, humidity, eastOut, northOut, cloud, liquid, exchange, rain, status },
    scratch: { mixedTemperature, mixedHumidity, supply, convectedTemperature, convectedHumidity, rainSource, cloudFlags,
      adjustedTemperature, adjustedHumidity, dryEastRate, dryNorthRate, dryHeatRate, surfaceForcing },
    inputFields: surface + 9,
    readbackFields: status + 1,
    storageFields: surfaceForcing + 8,
  }
}

export type StockColumnLayout = ReturnType<typeof stockColumnLayout>
