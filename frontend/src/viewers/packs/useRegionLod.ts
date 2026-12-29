import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import type { WindowEntry } from '../../projects/windowIndex'
import type { RegionWindow } from '../map/regionWindow'
import { lonLatToKm, type PackWindow } from './packCoords'
import { bands, decodeGround, type RegionGround } from './regionGround'
import { projectOverview, readOverview } from './regionOverview'
import type { JointTier } from './types'

type Source = {
  world: string
  planet: string
  branch: string | null
  parent?: string
  entry?: WindowEntry
  radius: number
}

// One CSS pixel spanning two native cells is the nominal changeover.
// Retain the active band within a quarter-octave dead zone around each boundary.
export function displayDepth(kmPerPx: number, max: number, previous?: number) {
  const margin = 2 ** .125
  const limits = [1.44, .18, .06]
  let depth = 0
  while (depth < max) {
    const factor = previous === undefined ? 1 : previous > depth ? margin : 1 / margin
    if (kmPerPx >= limits[depth] * factor) break
    depth++
  }
  return depth
}

export function useBand({ world, planet, branch, entry, parent, radius }: Source, enabled: boolean, band?: JointTier) {
  return useQuery({
    queryKey: ['region-ground', world, planet, branch, parent, entry?.digest, band],
    enabled: enabled && !!entry,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => decodeGround(
      await api.getRegionGround(world, planet, entry!.digest, branch, signal, band), parent!, entry!, radius, band,
    ),
  })
}

export function useRegionLod(source: Source, frame: PackWindow, view: RegionWindow,
  kmPerPx: number | undefined, split: boolean) {
  const { entry, radius, world, planet, parent, branch } = source
  const max = bands.findIndex(tier => tier === entry?.tier) + 1
  const [last, remember] = useState<{ id: string; depth: number }>()
  const depth = split && kmPerPx && entry
    ? displayDepth(kmPerPx, max, last?.id === entry.digest ? last.depth : undefined)
    : max
  if (split && kmPerPx && entry && (last?.id !== entry.digest || last.depth !== depth))
    remember({ id: entry.digest, depth })

  // The unversioned path reads older, single-file static exports.
  const ready = !!entry && (!split || !!kmPerPx)
  const coarse = useBand(source, ready && depth >= 1, split ? '720m' : undefined)
  const medium = useBand(source, split && ready && depth >= 2, '90m')
  const fine = useBand(source, split && ready && depth >= 3, '30m')
  const local = useMemo(() => {
    if (!depth || !coarse.data) return
    const ground = coarse.data
    if (depth < 2 || !medium.data || !split) return ground
    const top = depth === 3 && fine.data ? fine.data : medium.data
    const levels = ground.levels.concat(medium.data.levels)
    if (top !== medium.data) levels.push(...top.levels)
    return { ...ground, levels, rivers: top.rivers }
  }, [depth, coarse.data, medium.data, fine.data, split])

  const centre = local && lonLatToKm(view, local.frame)
  const extent = .5 * Math.hypot(view.spanKm, view.spanKmY ?? view.spanKm)
  const needWorld = split && ready && (!depth || !!(local?.capKm && centre &&
    Math.hypot(centre.x, centre.y) + extent >= local.capKm))
  const overview = useQuery({
    queryKey: ['region-overview', world, planet, branch, parent],
    enabled: needWorld, staleTime: Infinity, gcTime: 120_000, retry: false,
    queryFn: async ({ signal }) => readOverview(
      await api.getRegionOverview(world, planet, parent!, branch, signal), parent!, radius),
  })
  // Hold the last usable parent during a cold handoff. Do not bring the
  // registered sheet back over the terrain while waiting for the overview.
  const global = needWorld || (split && ready && !local) ? overview.data : undefined
  const projected = useMemo(() => overview.data && projectOverview(overview.data, frame), [overview.data, frame])
  const ground = useMemo<RegionGround | undefined>(() => {
    if (!global) return local ?? (ready && !depth ? coarse.data : undefined)
    return { ...(local ?? { frame, levels: [] }), overview: global, projected }
  }, [local, global, frame, projected, coarse.data, depth, ready])
  const active: (typeof coarse | typeof overview)[] = entry ? [coarse, medium, fine].slice(0, split ? depth : 1) : []
  if (needWorld) active.push(overview)
  return {
    ground,
    reduced: !!(split && ground && ground.levels.length < max),
    pending: active.some(q => q.isFetching),
    failed: active.some(q => q.isError),
    retry: () => active.forEach(q => { if (q.isError) void q.refetch() }),
  }
}
