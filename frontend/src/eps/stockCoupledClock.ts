export interface StockCoupledClock {
  readonly startStep: number
  readonly nominalStepS: number
  readonly spectralStepS: number
  readonly landStepS: number
  readonly iceStepS: number
  readonly oceanStepS: number
}

/** Derive native step numbering and physical and spectral intervals from the elapsed model time. */
export function stockCoupledStepClock(clock: StockCoupledClock, elapsedS: number) {
  const { startStep, nominalStepS, spectralStepS, landStepS, iceStepS, oceanStepS } = clock
  const completedSteps = elapsedS / nominalStepS
  const nextStep = startStep + completedSteps
  if (![nominalStepS, spectralStepS, landStepS, iceStepS, oceanStepS].every(value => value > 0 && Number.isFinite(2 * value))
    || !Number.isSafeInteger(nominalStepS) || !Number.isSafeInteger(startStep) || startStep < 0
    || !Number.isSafeInteger(completedSteps) || completedSteps < 0 || !Number.isSafeInteger(nextStep * nominalStepS)) {
    throw new RangeError('Invalid stock coupled clock or off-step checkpoint')
  }
  return { completedSteps, nextStep, spectralSpanS: 2 * spectralStepS, physicalSpanS: 2 * nominalStepS, filterHistory: true }
}
