const liquidCloudMassAbsorptionM2PerKg = 100
const diffusePathFactor = 1.66

export interface CloudLongwaveColumn {
  readonly layerCloudFraction: Float64Array
  readonly optics: { readonly kind: 'gray'; readonly emissivity: number }
    | { readonly kind: 'liquid'; readonly inCloudLiquidWaterPathKgPerM2: Float64Array }
}

/** Convert cloud fraction and cloud optics to one longwave transmission factor per layer. */
export function cloudLongwaveLayerTransmission(cloud: CloudLongwaveColumn, target = new Float64Array(cloud.layerCloudFraction.length)) {
  const { layerCloudFraction, optics } = cloud
  const interfaces = layerCloudFraction.length + 1
  if (interfaces < 2 || target.length !== layerCloudFraction.length
    || (optics.kind === 'liquid' && optics.inCloudLiquidWaterPathKgPerM2.length !== interfaces - 1)) {
    throw new RangeError('Invalid longwave cloud column dimensions')
  }
  if (optics.kind === 'gray' && !(optics.emissivity >= 0 && optics.emissivity <= 1)) {
    throw new RangeError('Invalid gray cloud emissivity')
  }
  for (const [layer, fraction] of layerCloudFraction.entries()) {
    if (!(fraction >= 0 && fraction <= 1)) throw new RangeError(`Invalid cloud fraction in layer ${layer}`)
    let emissivity: number
    if (optics.kind === 'gray') emissivity = optics.emissivity
    else {
      const path = optics.inCloudLiquidWaterPathKgPerM2[layer]
      if (!Number.isFinite(path) || path < 0) throw new RangeError(`Invalid cloud liquid water path in layer ${layer}`)
      emissivity = -Math.expm1(-diffusePathFactor * liquidCloudMassAbsorptionM2PerKg * path)
    }
    target[layer] = 1 - fraction * emissivity
  }
  return target
}

/** Apply the cloud factors along each path of the clear-sky transmission matrix. */
export function cloudLongwaveTransmission(clearSkyTransmission: Float64Array, cloud: CloudLongwaveColumn) {
  const interfaces = cloud.layerCloudFraction.length + 1
  if (clearSkyTransmission.length !== interfaces ** 2) throw new RangeError('Invalid longwave cloud column dimensions')
  const layerTransmission = cloudLongwaveLayerTransmission(cloud)
  const transmission = clearSkyTransmission.slice()
  for (let upper = 0; upper < interfaces - 1; upper++) {
    let cloudTransmission = 1
    for (let lower = upper + 1; lower < interfaces; lower++) {
      cloudTransmission *= layerTransmission[lower - 1]
      transmission[upper * interfaces + lower] *= cloudTransmission
    }
  }
  return transmission
}
