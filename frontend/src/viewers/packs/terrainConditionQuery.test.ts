import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { mapBuildOutputs } from '../../api/buildJobs'
import { terrainConditionQuery } from './terrainConditionQuery'

const source = { world: 'a', planet: 'terra', branch: 'child', buildRevision: 'first',
  window: { centerLat: 12, centerLon: 179, radiusKm: 6371, extentKmX: 120, extentKmY: 92 } }

describe('regional condition queries', () => {
  it('separates revisions, trials, origins and branches even during the fresh period', async () => {
    const client = new QueryClient()
    const first = terrainConditionQuery(source, 23)
    const read = (key: typeof first, value: number) => client.fetchQuery({
      queryKey: [...key.queryKey], staleTime: typeof key.staleTime === 'number' ? key.staleTime : 0, queryFn: async () => value,
    })
    expect(await read(first, 1)).toBe(1)
    expect(await read(terrainConditionQuery(source, 23), 2)).toBe(1)
    expect(await read(terrainConditionQuery({ ...source, buildRevision: 'next' }, 23), 2)).toBe(2)
    expect(await read(terrainConditionQuery({ ...source, branch: null }, 23), 3)).toBe(3)
    expect(await read(terrainConditionQuery({ ...source, climateResult: 'saved' }, 23), 4)).toBe(4)
    expect(await read(terrainConditionQuery(source, 23, { row: 0, col: 0 }), 5)).toBe(5)
    const other = terrainConditionQuery({ ...source, world: 'b' }, 23)
    expect(await read(other, 6)).toBe(6)
    await Promise.all(mapBuildOutputs.map(name => client.invalidateQueries({ queryKey: [name, source.world] })))
    expect(await read(first, 7)).toBe(7)
    expect(await read(other, 8)).toBe(6)
    client.clear()
  })
})
