import { expect, it } from 'vitest'
import { stockMapDate, stockMapMonthAt } from './stockMapCalendar'

it('tiles a full orbit with the research convention for fractional month boundaries', () => {
  const stepsPerOrbit = 35_063
  let step = 0
  for (let month = 1; month <= 12; month++) {
    const window = stockMapMonthAt(step, stepsPerOrbit)
    expect(window).toEqual({
      year: 1, month, fromStep: step, untilStep: Math.floor(month * stepsPerOrbit / 12),
    })
    expect(stockMapMonthAt(window.untilStep - 1, stepsPerOrbit)).toEqual(window)
    expect(stockMapDate(step, stepsPerOrbit, 900)).toEqual({ year: 1, month, day: 1, hour: 0, minute: 0 })
    step = window.untilStep
  }
  expect(step).toBe(stepsPerOrbit)
  expect(stockMapDate(step + 97, stepsPerOrbit, 900)).toEqual({ year: 2, month: 1, day: 2, hour: 0, minute: 15 })
})
