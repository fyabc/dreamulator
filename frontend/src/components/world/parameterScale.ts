/** Slider bounds cover common values. Only explicit limits constrain fine adjustments. */
export interface ParameterScale {
  range: readonly [number, number]
  log?: boolean
  step: number | ((value: number) => number)
  min?: number
  max?: number
}

const clean = (n: number) => Number(n.toPrecision(14))
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n))

/** One increment is 0.1–1% of the positive value, expressed as a decimal power. */
export function magnitudeStep(value: number) {
  return value > 0 && Number.isFinite(value) ? Number('1e' + (Math.floor(Math.log10(value)) - 2)) : 0.001
}

export function adjustment(scale: ParameterScale, value: number) {
  return typeof scale.step === 'function' ? scale.step(value) : scale.step
}

// Native spin buttons snap to multiples of step relative to min. Preserve the
// authored offset (e.g. 4365 K + 10 K = 4375 K) even before the field blurs.
export function spinMinimum(scale: ParameterScale, value: number) {
  if (scale.min === undefined || !Number.isFinite(value) || value <= scale.min) return scale.min
  const step = adjustment(scale, value)
  const ticks = clean((value - scale.min) / step)
  return clean(scale.min + (ticks - Math.floor(ticks)) * step)
}

export function nudge(scale: ParameterScale, value: number, steps: number) {
  const next = clean(value + steps * adjustment(scale, value))
  const limited = clamp(next, scale.min ?? -Infinity, scale.max ?? Infinity)
  // A precise typed value may be smaller than a single keyboard step.
  return (steps < 0 && limited > value) || (steps > 0 && limited < value) ? value : limited
}

export function sliderPosition({ range: [low, high], log }: ParameterScale, value: number) {
  const x = clamp(value, low, high)
  return log ? Math.log(x / low) / Math.log(high / low) : (x - low) / (high - low)
}

export function sliderValue(scale: ParameterScale, position: number) {
  const [low, high] = scale.range
  const x = scale.log ? low * (high / low) ** position : low + (high - low) * position
  const step = adjustment(scale, x)
  return clamp(clean(Math.round(x / step) * step), low, high)
}
