import { expect, it } from 'vitest'
import { transportRanks } from './network.mjs'
import { competingRoads, demandRanks, traffic } from './traffic.mjs'

it('allocates destination demand and includes journeys through the intermediate village', () => {
  const sites = [100, 1, 100].map(population => ({ population }))
  const links = [{ i: 0, k: 1, cost: 90 }, { i: 1, k: 2, cost: 90 }]
  const local = traffic(sites, links, 50)
  expect([...local]).toEqual([100.5, 100.5])
  const through = traffic(sites, links, 100)
  expect(through[0]).toBeCloseTo(100.5 + 100 * 25 / 26)
  expect(through[1]).toBeCloseTo(through[0])
  expect([...traffic(sites, [], 100)]).toEqual([])
})

it('routes demand around high costs, keeps islands separate and reproduces the same ranks', () => {
  const sites = [100, 5, 100, 300].map(population => ({ population }))
  const links = [{ i: 0, k: 1, cost: 90 }, { i: 1, k: 2, cost: 100 }, { i: 0, k: 2, cost: 225 }]
  const flows = traffic(sites, links, 250)
  expect(flows[2]).toEqual(0)
  expect(traffic(sites.slice(0, 3), links, 250)).toEqual(flows)
  expect([...demandRanks([1, 1, 1, 6, 10])]).toEqual([0, 0, 0, 1, 2])
  expect([...demandRanks([0, 0])]).toEqual([0, 0])
})

it('credits the winning parallel mode, including onward trips in both directions', () => {
  const sites = [100, 0, 100].map(population => ({ population }))
  const road = { i: 0, k: 1, cost: 70 }
  const ferry = { i: 0, k: 1, cost: 40, rank: 0 }
  const feeder = { i: 1, k: 2, cost: 15 }
  expect([...traffic(sites, [road, feeder, ferry], 100)]).toEqual([0, 200, 200])
  expect([...traffic(sites, [{ ...road, cost: 40 }, feeder, ferry], 100)]).toEqual([200, 200, 0])
})

it('compares both port approaches, crossing and transfer costs before skipping construction', () => {
  const direct = { i: 0, k: 3, cost: 200 }
  const approaches = [{ i: 1, k: 0, cost: 40 }, { i: 2, k: 3, cost: 60 }]
  const roads = [direct, ...approaches]
  const voyage = cost => [{ i: 1, k: 2, cost, rank: 0 }]
  expect(competingRoads(4, roads, voyage(99), 100)).toEqual(approaches)
  expect(competingRoads(4, roads, voyage(100), 100)).toEqual(roads)
  expect(competingRoads(4, roads, voyage(110), 100)).toEqual(roads)
  expect(competingRoads(4, roads, voyage(99), 200)).toEqual(roads)
  expect(competingRoads(4, roads, [], 100)).toEqual(roads)
  expect(competingRoads(4, [direct], voyage(10), 100)).toEqual([direct])
})

it('keeps a complete path even if a cheaper voyage replaces several nested links', () => {
  const feeder = { i: 1, k: 2, cost: 50 }
  const roads = [{ i: 0, k: 2, cost: 300 }, { i: 0, k: 1, cost: 200 }, feeder]
  expect(competingRoads(3, roads, [{ i: 0, k: 1, cost: 100 }], 100)).toEqual([feeder])
})

it('does not promote an unused road between major hubs when land is expensive or a ship wins', () => {
  const sites = ['a', 'b'].map(id => ({ id, population: 100, major: true }))
  const hubs = new Set(['a', 'b'])
  const link = { i: 0, k: 1, cost: 80, tree: true }
  const voyage = { i: 0, k: 1, cost: 60, rank: 0 }
  expect(transportRanks(sites, [link], [voyage], hubs, 100).ranks[0]).toBe(0)
  expect(transportRanks(sites, [{ ...link, cost: 300 }], [], hubs, 100).ranks[0]).toBe(0)
  expect(transportRanks(sites, [link], [], hubs, 100).ranks[0]).toBe(1)
})

it('lets a long inland leg compete for the same remote destination as a voyage', () => {
  const sites = [100, 0, 100].map(population => ({ population }))
  const road = { i: 0, k: 2, cost: 310 }
  const approach = { i: 0, k: 1, cost: 40 }
  const voyage = { i: 1, k: 2, cost: 300, rank: 2 }
  const load = traffic(sites, [road, approach, voyage], 100)
  expect(load[0]).toBeGreaterThan(0)
  expect(load[0] + load[2]).toBeCloseTo(200)
})
