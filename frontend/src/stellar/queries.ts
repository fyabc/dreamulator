import type { QueryClient } from '@tanstack/react-query'
import type { StellarSettings } from './model'
import { climateInputKey, climateTrialOptionsKey } from '../api/climateTrials'
import { projectKey } from '../projects/projectStore'

export const queryKey = (world: string, branch: string | null) => ['stellarParameters', world, branch]

export function invalidateSystem(client: QueryClient, world: string, branch: string | null, updated: StellarSettings) {
  client.setQueryData(queryKey(world, branch), updated)
  for (const key of [['planets', world], ['worldParameters', world], ['parameterLab', world], ['systemCatalog', world], ['buildPlan', world],
    ['world', world], projectKey(world), climateInputKey(world), climateTrialOptionsKey(world)]) {
    void client.invalidateQueries({ queryKey: key })
  }
}
