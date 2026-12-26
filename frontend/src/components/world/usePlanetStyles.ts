import { useMemo } from 'react'
import type { CatalogBody } from '../../api/catalogAdapter'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import type { BodyStyle } from '../../viewers/celestial/surface'

/** The orbit catalogue's body_type classifies planets vs satellites.
 * Surface appearance and unrounded spin periods come from planet inputs. */
export function usePlanetStyles(
  world: string | undefined, branch: string | null | undefined, bodies?: readonly CatalogBody[],
) {
  const { data } = useQuery<(BodyStyle & { id: string })[]>({
    queryKey: ['planets', world, branch],
    queryFn: () => api.getPlanets(world!, branch),
    enabled: !!world,
    retry: false,
  })
  return useMemo(() => {
    const authored = new Map(data?.map(row => [row.id, row]))
    return (bodies ?? []).map(body => {
      const row = authored.get(body.id)
      return {
        id: body.id,
        body_type: body.body_type ?? row?.body_type,
        planet_type: row?.planet_type ?? body.body_type,
        axial_tilt_deg: row?.axial_tilt_deg ?? body.physical?.axial_tilt_deg,
        rotation_period_days: row?.rotation_period_days ?? body.physical?.rotation_period_days,
        atmosphere: body.atmosphere,
        hydrosphere: row?.hydrosphere ?? body.hydrosphere,
      }
    })
  }, [bodies, data])
}
