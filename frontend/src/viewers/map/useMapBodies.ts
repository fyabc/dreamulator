import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'

type Body = { id: string; name?: string; radius?: number; axial_tilt_deg?: number; orbits?: string; planet_type?: string }

// A map without a catalog entry gets an ID-only placeholder from /planets.
// Keep the stellar name in that case. Zero tilt is an explicit setting.
export function mapBodyIndex(stellar: Body[] = [], planets: Body[] = []) {
  const index = new Map<string, Body>()
  for (const body of stellar) if (body?.id) index.set(body.id, body)
  for (const planet of planets) {
    if (!planet?.id) continue
    const body = index.get(planet.id)
    const placeholder = !planet.name || planet.name === planet.id
    const name = placeholder ? body?.name || planet.id : planet.name
    index.set(planet.id, { ...body, ...planet, name, orbits: planet.orbits || body?.orbits,
      planet_type: placeholder && body?.planet_type ? body.planet_type : planet.planet_type ?? body?.planet_type,
      radius: planet.radius ?? body?.radius, axial_tilt_deg: planet.axial_tilt_deg ?? body?.axial_tilt_deg })
  }
  return index
}

export function useMapBodies(world: string | undefined, branch: string | null, enabled = !!world) {
  const stellar = useQuery({
    queryKey: ['astronomy', world, branch], queryFn: () => api.getStellarSystem(world!, branch),
    enabled, retry: false,
  })
  const planets = useQuery({
    queryKey: ['planets', world, branch], queryFn: () => api.getPlanets(world!, branch),
    enabled, retry: false,
  })
  const bodyByName = useMemo(() => mapBodyIndex(stellar.data?.bodies ?? [], planets.data), [stellar.data, planets.data])
  return { bodyByName, planets }
}
