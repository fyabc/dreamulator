import { useQuery } from '@tanstack/react-query'
import { api, ApiError } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import { isStaticMode } from '../../api/mode'
import { getProject, projectKey } from '../../projects/projectStore'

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
  const browserUnbuilt = browserWorld && !!catalog.data &&
    !catalog.data.stars?.length && !catalog.data.bodies?.length
  const planUnbuilt = missing && plan.data && !plan.data.read_only &&
    plan.data.layers.some(layer => layer.name === 'astronomy' && layer.derived_fresh === 'absent')
  return {
    catalog: catalog.data,
    error: catalog.error,
    loading: catalog.isLoading || (missing && plan.isPending) || (staticMode && project.isPending),
    unbuilt: browserUnbuilt || Boolean(planUnbuilt),
    browserWorld,
  }
}
