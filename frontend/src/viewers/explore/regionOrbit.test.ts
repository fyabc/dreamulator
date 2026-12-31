import { describe, expect, it } from 'vitest'
import { regionOrbit } from './regionOrbit'

const angle = Math.PI / 3
describe('regional map target', () => {
  it.each([
    [7.296964, 6816970, 4941, 955],
    [-40, 2000000, 8000, 0],
    [73, 6371000, 1000, 4700],
  ])('centres the target at latitude %d on a spherical world', async (lat, radius, height, ground) => {
    const camera = await regionOrbit(lat, radius, height, angle, async () => ground)
    const arc = (lat - camera.lat) * Math.PI / 180
    const north = (radius + ground) * Math.sin(arc)
    const down = radius + camera.height - (radius + ground) * Math.cos(arc)
    expect(camera.height).toBeGreaterThan(ground)
    expect(camera.pitch).toBeCloseTo(-angle)
    expect(Math.atan2(down, north)).toBeCloseTo(angle, 8)
  })

  it('looks straight down if terrain obscures the target or a probe fails', async () => {
    for (const obstruction of [3500, NaN]) {
      const camera = await regionOrbit(0, 6371000, 2000, angle,
        async lat => lat < 0 ? obstruction : 125)
      expect(camera).toMatchObject({ lat: 0, pitch: -Math.PI / 2, ground: 125 })
    }
  })

  it('never moves through the pole', async () => {
    const camera = await regionOrbit(-89.99, 6371000, 8000, angle, async () => 0)
    expect(camera.lat).toBe(-89.99)
    expect(camera.pitch).toBe(-Math.PI / 2)
  })
})
