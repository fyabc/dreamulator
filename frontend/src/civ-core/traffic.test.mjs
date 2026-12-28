import { expect, it } from 'vitest'
import { demandRanks, traffic } from './traffic.mjs'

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
