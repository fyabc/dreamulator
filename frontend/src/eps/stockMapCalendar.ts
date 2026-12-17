export const stockMapTimestepsMinutes = [5, 10, 15, 20, 30, 45] as const
export type StockMapTimestepMinutes = typeof stockMapTimestepsMinutes[number]
export const defaultStockMapTimestepMinutes: StockMapTimestepMinutes = 45
export const legacyStockMapTimestepMinutes: StockMapTimestepMinutes = 15

export function validStockMapTimestep(value: unknown): value is StockMapTimestepMinutes {
  return stockMapTimestepsMinutes.some(minutes => minutes === value)
}

export interface StockMapMonth {
  year: number
  month: number
  fromStep: number
  untilStep: number
}

/** Use the same whole-step orbital bins as the stock monthly research sampler. */
export function stockMapMonthAt(step: number, stepsPerOrbit: number): StockMapMonth {
  const orbit = Math.floor(step / stepsPerOrbit)
  const origin = orbit * stepsPerOrbit
  const month = Math.ceil((step - origin + 1) * 12 / stepsPerOrbit)
  return {
    year: orbit + 1, month,
    fromStep: origin + Math.floor((month - 1) * stepsPerOrbit / 12),
    untilStep: origin + Math.floor(month * stepsPerOrbit / 12),
  }
}

/** Report the model date using the same month boundaries as the accumulator. */
export function stockMapDate(step: number, stepsPerOrbit: number, secondsPerStep: number) {
  const { year, month, fromStep } = stockMapMonthAt(step, stepsPerOrbit)
  const elapsed = (step - fromStep) * secondsPerStep
  return { year, month, day: Math.floor(elapsed / 86400) + 1, hour: Math.floor(elapsed % 86400 / 3600),
    minute: Math.floor(elapsed % 3600 / 60) }
}
