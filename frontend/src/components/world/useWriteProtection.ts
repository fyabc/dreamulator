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
  return world && plan.data?.build_origin?.protected_operations?.includes(operation)
    ? t(`build.writeProtection.${operation}`) : null
}
