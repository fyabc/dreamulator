import { useQuery } from '@tanstack/react-query'
import { api, ApiError } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import { isStaticMode } from '../../api/mode'
import { getProject, projectKey } from '../../projects/projectStore'

/** A browser world is unbuilt until its saved build produced an astronomy catalog. */
export function isBrowserSystemCatalogUnbuilt(browserWorld: boolean, browserBuilt: boolean,
  catalog: { stars?: unknown[] | null; bodies?: unknown[] | null } | undefined) {
  const empty = !!catalog && !catalog.stars?.length && !catalog.bodies?.length
  return browserWorld && (!browserBuilt || empty)
}

/** Share the astronomy catalog and distinguish an unbuilt layer from a failed request. */
export function useWorldSystemCatalog(world: string | undefined, branch: string | null) {
  const staticMode = isStaticMode()
  const catalog = useQuery({
    queryKey: ['systemCatalog', world, branch],
    queryFn: () => api.getSystemCatalog(world!, branch),
    enabled: !!world, retry: false,
  })
  const missing = catalog.error instanceof ApiError && catalog.error.status === 404
  const plan = useQuery({
    queryKey: buildPlanKey(world ?? '', branch),
    queryFn: () => api.getBuildPlan(world!, branch),
    enabled: !!world && missing, retry: false, staleTime: 10_000,
  })
  const project = useQuery({
    queryKey: projectKey(world ?? ''), queryFn: () => getProject(world!),
    enabled: staticMode && !!world, retry: false,
  })
  const browserWorld = Boolean(project.data && !project.data.published)
  const browserUnbuilt = isBrowserSystemCatalogUnbuilt(browserWorld, Boolean(project.data?.build), catalog.data)
  const planUnbuilt = missing && plan.data && !plan.data.read_only &&
    plan.data.layers.some(layer => layer.name === 'astronomy' && layer.derived_fresh === 'absent')
  return {
    catalog: catalog.data,
    error: catalog.error,
    retry: () => { void catalog.refetch() },
    loading: catalog.isLoading || (missing && plan.isPending) || (staticMode && project.isPending),
    unbuilt: browserUnbuilt || Boolean(planUnbuilt),
    browserWorld,
  }
}
