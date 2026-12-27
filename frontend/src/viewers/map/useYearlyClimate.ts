/** Cell climate descriptions, annual precipitation reference periods and UCC. */
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'

export function useYearlyClimate(
  worldName: string | undefined,
  planetId: string | null | undefined,
  branch: string | null,
  enabled: boolean,
) {
  const { data } = useQuery({
    queryKey: ['yearlyClimate', worldName, planetId, branch],
    queryFn: () => api.getYearlyClimate(worldName!, planetId!, branch),
    enabled: enabled && !!worldName && !!planetId,
    retry: false,
  })
  return data ?? null
}
