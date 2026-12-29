import { expect, it } from 'vitest'
import type { CityPlan } from '../../api/city'
import { cityWalkHeading, cityOrbit, solarDayFraction, buildingFoundation, filterCityScatter, type CityOccupancy } from './cityGround'
import { VEGETATION_STRIDE } from './exploreTileProtocol'

const deg = Math.PI / 180
const ground: CityOccupancy = {
  rectangle: { west: -deg, east: deg, north: deg, south: -deg },
  size: 2,
  occupancy: new Uint8Array([255, 0, 127, 128]),
}

function record(lon: number, lat: number, kind: number) {
  return [lon, lat, 150, 6, kind, 1, 2, 3, 4, 5]
}

it('filters north-up tree, cluster and ground cover records without changing the retained attributes', () => {
  const park = record(0.5, 0.5, 2)
  const edge = record(-0.5, -0.5, 24)
  const outside = record(-2, 0.5, 11)
  const data = new Float32Array([
    ...record(-0.5, 0.5, 1), ...park, ...record(0.5, -0.5, 11),
    ...edge, ...record(-0.5, 0.5, 23), ...outside,
  ])
  const kept = filterCityScatter(data, ground)
  expect(kept.buffer).toBe(data.buffer)
  expect([...kept]).toEqual([...park, ...edge, ...outside])
  expect(filterCityScatter(kept, ground)).toBe(kept)
})

it('leaves ordinary exploration alone and permits an entirely paved view', () => {
  const data = new Float32Array(record(-0.5, 0.5, 21))
  expect(filterCityScatter(data)).toBe(data)
  expect(filterCityScatter(data, ground)).toHaveLength(0)
  expect(data).toHaveLength(VEGETATION_STRIDE)
})

it('uses the same local longitude on either side of the antimeridian', () => {
  const rectangle = { ...ground.rectangle, west: 180 * deg, east: 182 * deg }
  const data = new Float32Array(record(-179.5, 0.5, 1))
  expect(filterCityScatter(data, { ...ground, rectangle })).toHaveLength(0)
})

it('extends only the downhill foundation and retains roof height relative to the centre', () => {
  const heights = new Float32Array([25, 25, 25, 25, 25, 920, 918, 922, 919, 921])
  expect(buildingFoundation(heights, 0, 6)).toEqual({ base: 25, height: 6 })
  expect(buildingFoundation(heights, 1, 10)).toEqual({ base: 918, height: 12 })
})

it('keeps the tower clock on the local solar meridian across the date line', () => {
  expect(solarDayFraction(0, 1, 0)).toBe(0.5)
  expect(solarDayFraction(0, 0, 1)).toBe(0.25)
  expect(solarDayFraction(90, 1, 0)).toBe(0.75)
  expect(solarDayFraction(-180, 1, 0)).toBe(0)
  expect(solarDayFraction(180, 1, 0)).toBe(0)
  expect(solarDayFraction(42, 0, 0)).toBe(0.5)
})

it('frames off-centre blocks in wide and narrow views without fitting distant villages', () => {
  const plan = {
    blocks: [{ polygon: [[-100, -200], [700, -200], [700, 400], [-100, 400]] }],
    villages: [{ center: [8000, 6000] }],
  } as CityPlan
  const angle = Math.PI / 3
  for (const aspect of [0.5, 1, 2]) {
    const pose = cityOrbit(plan, aspect, angle, angle)
    expect(pose.east).toBe(300)
    const aim = pose.north + pose.aboveGround / Math.tan(angle)
    const project = (north: number) => (north - aim) * Math.sin(angle) /
      (pose.aboveGround / Math.sin(angle) + (north - aim) * Math.cos(angle))
    expect(project(448)).toBeCloseTo(-project(-248))
    const near = pose.aboveGround / Math.sin(angle) - 300 * Math.cos(angle)
    expect(near * Math.tan(angle / 2) * Math.min(1, aspect)).toBeGreaterThan(400)
    expect(near * Math.tan(angle / 2) / Math.max(1, aspect)).toBeGreaterThan(300 * Math.sin(angle))
    expect(pose.aboveGround).toBeLessThan(2000)
  }
})

it('faces two-sided frontage instead of the longer empty exit', () => {
  const plan = {
    streets: { lines: [
      { class: 'main', points: [[0, 0], [0, 400]], width_m: 10 },
      { class: 'main', points: [[0, 0], [5, 0], [100, 0]], width_m: 10 },
    ] },
    buildings: [{ footprint: [[25, 9]] }, { footprint: [[30, -8]] }],
  } as CityPlan
  expect(cityWalkHeading(plan)).toBeCloseTo(Math.PI / 2)
})
