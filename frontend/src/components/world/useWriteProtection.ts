import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { buildPlanKey } from '../../api/buildJobs'
import { api } from '../../api/client'

export function useWriteProtection(world: string | undefined, branch: string | null, operation: 'region' | 'branch') {
  const { t } = useTranslation('worlds')
  const plan = useQuery({
    queryKey: buildPlanKey(world ?? '', branch),
    queryFn: () => api.getBuildPlan(world!, branch),
    enabled: !!world, staleTime: 10_000, retry: false,
  })
  const origin = plan.data?.build_origin
  if (!world || !origin?.protected_operations?.includes(operation)) return null
  return origin.pinned_layers?.length ? t('reuse.paused') : t(`build.writeProtection.${operation}`)
}
