/** Integrate incident shortwave over an interval of a circular, coplanar solar day. */
export function circularSolarPhaseMean(midpointZenith: Float64Array, quarterDayLaterZenith: Float64Array,
  normalIrradianceWm2: number, halfPhaseRad: number) {
  const incomingShortwaveWPerM2 = new Float64Array(midpointZenith.length)
  const opticalZenithCosine = new Float64Array(midpointZenith.length)
  for (const [i, midpoint] of midpointZenith.entries()) {
    // The sample a quarter solar day later supplies the sine component.
    const quadrature = quarterDayLaterZenith[i]
    const amplitude = Math.hypot(midpoint, quadrature)
    const hourAngle = Math.atan2(-quadrature, midpoint)
    const start = Math.max(-Math.PI / 2, hourAngle - halfPhaseRad)
    const end = Math.min(Math.PI / 2, hourAngle + halfPhaseRad)
    const width = end - start
    if (width <= 0 || amplitude === 0) continue

    const middle = (start + end) / 2
    const cosMiddle = Math.cos(middle)
    const firstMoment = 2 * cosMiddle * Math.sin(width / 2)
    // Avoid subtracting nearly equal values in a sliver of sunlight.
    const sinCorrection = width < .01 ? width ** 3 * (-1 / 6 + width ** 2 / 120) : Math.sin(width) - width
    const secondMoment = width * cosMiddle ** 2 + .5 * Math.cos(2 * middle) * sinCorrection
    incomingShortwaveWPerM2[i] = normalIrradianceWm2 * amplitude * firstMoment / (2 * halfPhaseRad)
    opticalZenithCosine[i] = Math.min(1, amplitude * secondMoment / firstMoment)
  }
  return { incomingShortwaveWPerM2, opticalZenithCosine }
}
