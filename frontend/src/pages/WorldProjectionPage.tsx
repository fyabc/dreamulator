import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useParams, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { catalogQuery, elevationQuery, mapMetaQuery } from '../viewers/map/mapStartup'
import { cubeSources, useCubeTerrain } from '../viewers/map/cubeTerrain'
import { maxTextureSize } from '../viewers/map/gpuCaps'
import type { ProjectionInput } from '../viewers/projection/types'
import { limitedProjectionDevice } from '../viewers/projection/useProjection'
import { ProjectionEditor } from './ProjectionPage'

export default function WorldProjectionPage() {
  const { worldName } = useParams()
  const [params] = useSearchParams()
  const branch = params.get('branch') || null
  return <WorldEditor key={JSON.stringify([worldName, branch])} world={worldName!} branch={branch} />
}

function WorldEditor({ world, branch }: { world: string; branch: string | null }) {
  const { t } = useTranslation('map', { keyPrefix: 'projectionTool' })
  const [params, setParams] = useSearchParams()
  // undefined uses world data, null uses the example, File uses a local image.
  const [local, setLocal] = useState<File | null>()
  const catalog = useQuery(catalogQuery(world, branch))
  const bodies = useQuery({
    queryKey: ['astronomy', world, branch], queryFn: () => api.getStellarSystem(world, branch),
    retry: false, enabled: !!catalog.data?.length,
  })
  const planets = useQuery({
    queryKey: ['planets', world, branch], queryFn: () => api.getPlanets(world, branch),
    retry: false, enabled: !!catalog.data?.length,
  })
  const names = new Map<string, string>()
  for (const body of [...(bodies.data?.bodies ?? []), ...(planets.data ?? [])]) {
    if (body?.id && body.name) names.set(body.id, body.name)
  }
  const ids = catalog.data ?? []
  const planet = params.get('planet') || ids[0] || ''
  const found = ids.includes(planet)
  const active = local === undefined && found
  const meta = useQuery({ ...mapMetaQuery(world, planet, branch), enabled: active })
  const map = meta.data
  const spec = map?.cube_terrain
  const satellite = !!spec && !!map.simulation_grid && cubeSources(spec, maxTextureSize()).length > 0
  const base = params.get('base')
  const kind = base === 'landsea' || base === 'satellite' ? base : 'terrain'
  const showSatellite = active && kind === 'satellite' && satellite
  const elevation = useQuery({ ...elevationQuery(world, planet, branch), enabled: active && !!map && kind !== 'satellite' })
  const mesh = useQuery({
    queryKey: ['cvtMesh', world, planet, branch],
    queryFn: () => api.getCvtMesh(world, planet, branch), enabled: showSatellite, retry: false,
  })
  const surface = useCubeTerrain(world, planet, branch, showSatellite ? spec : undefined,
    map?.sea_level_m ?? 0, !limitedProjectionDevice, showSatellite && mesh.data?.grid ? mesh.data : null)
  const { cube, pending, failed } = surface
  const input = useMemo<ProjectionInput | undefined>(() => {
    if (local !== undefined) return local
    if (!found || !map) return
    if (kind === 'satellite') {
      if (showSatellite && !pending && !failed && cube?.surface) return { kind, cube }
      return
    }
    if (elevation.data) return { kind, blob: elevation.data, minM: map.elevation_min_m,
      maxM: map.elevation_max_m, seaLevelM: map.sea_level_m ?? 0 }
  }, [local, found, map, kind, showSatellite, pending, failed, cube, elevation.data])

  function select(field: 'planet' | 'base', value: string) {
    const next = new URLSearchParams(params)
    next.set(field, value)
    if (field === 'planet' && kind === 'satellite') next.delete('base')
    setParams(next, { replace: true })
  }

  function retryAction() {
    if (catalog.isError) return catalog.refetch
    if (!active) return
    if (meta.isError) return meta.refetch
    if (kind !== 'satellite') return elevation.isError ? elevation.refetch : undefined
    if (failed) return surface.retry
    if (mesh.isError || (showSatellite && mesh.isSuccess && !mesh.data?.grid)) return mesh.refetch
  }
  const retry = retryAction()
  const unavailable = kind === 'satellite' && !!map && !satellite
  return <ProjectionEditor input={input} load={setLocal} world={{
    restore: () => setLocal(undefined),
    label: found ? (names.get(planet) || planet) + ' · ' + t('base.' + kind) : t('world'),
    basename: [world, branch, planet, kind].filter(Boolean).join('-'),
    message: retry ? 'failed' : catalog.isSuccess && !ids.length ? 'empty'
      : catalog.isSuccess && !found ? 'missing' : unavailable ? 'noSatellite' : showSatellite ? 'loadingSurface' : undefined,
    retry,
    controls: <>
      <label>{t('world')}
        <select value={found ? planet : ''} disabled={!ids.length}
          onChange={e => select('planet', e.target.value)}>
          {!found && <option value="" disabled>{t('choose')}</option>}
          {ids.map(id => <option key={id} value={id}>{names.get(id) || id}</option>)}
        </select>
      </label>
      <div role="group" aria-label={t('layer')}>
        {(['terrain', 'landsea', 'satellite'] as const).map(id =>
          <button key={id} aria-pressed={id === kind} disabled={!found || (id === 'satellite' && !satellite)}
            onClick={() => select('base', id)}>{t('base.' + id)}</button>)}
      </div>
      {found && map && !satellite && <small>{t('noSatellite')}</small>}
    </>,
  }} />
}
