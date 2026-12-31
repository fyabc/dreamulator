import { expect, it } from 'vitest'
import { cosmicDistance, cosmicView, wheelZoomSpeed, ZOOM_SPEED } from './cosmicZoom'

function wheel(distance: number, delta: number, mode = 0) {
  const speed = wheelZoomSpeed(distance, delta, mode)
  return distance * 0.95 ** (-Math.sign(delta) * speed)
}

it('keeps all three native distance scales outside the handoffs', () => {
  expect(cosmicDistance(100, 50)).toBe('100.00 AU')
  expect(cosmicDistance(480, 50)).toBe('19.20 ly')
  expect(cosmicDistance(2600, 50)).toBe('52.00 kpc')
  expect(cosmicDistance(2600, 100)).toBe('26.00 kpc')
  expect(cosmicView(480).transition).toBe(false)
  expect(cosmicView(129).transition).toBe(true)
  expect(cosmicView(119).near).toBeLessThan(0.05)
})

it('spends more wheel travel on both bridges and reverses even across their edges', () => {
  let d = 2600
  let previous = Infinity
  let local = 0
  let deep = 0
  for (let i = 0; i < 65; i++) {
    const [n, unit] = cosmicDistance(d, 47).split(' ')
    const au = Number(n) * (unit === 'kpc' ? 206264806 : unit === 'ly' ? 63241 : 1)
    expect(au).toBeLessThan(previous)
    if (i > 0) expect(previous / au).toBeLessThan(2.1)
    previous = au
    const { near, far } = cosmicView(d)
    if (near > 0 && near < 1) local++
    if (far > 0 && far < 1) deep++
    const next = wheel(d, -100)
    expect(wheel(next, 100)).toBeCloseTo(d, 9)
    d = next
  }
  expect(local).toBeGreaterThanOrEqual(17)
  expect(deep).toBeGreaterThanOrEqual(17)
  expect(cosmicView(d).scale).toBe('system')
})

it('accumulates fractional trackpad deltas and limits big wheel messages', () => {
  for (const d of [0.00018, 111, 241, 820, 1660, 2600]) {
    const notch = wheel(d, -100)
    let small = d
    for (let i = 0; i < 10; i++) small = wheel(small, -10)
    expect(small).toBeCloseTo(notch, 8)
    expect(wheel(d, -3, 1)).toBeCloseTo(notch, 10)
    expect(wheel(d, -1200)).toBeCloseTo(notch, 10)
  }
  expect(wheelZoomSpeed(25, 100, 0)).toBeCloseTo(ZOOM_SPEED)
})
