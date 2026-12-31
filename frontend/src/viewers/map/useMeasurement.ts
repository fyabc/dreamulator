import { useLandEstimate } from './useLandEstimate'
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { PlanetViewState } from './usePlanetViewState'
import { decodePath, encodePath, maxVertices, measurePath, pathCentre, type Path } from './measurement'
import type { LonLat } from './utils/mapCoords'

export function useMeasurement(world: string, vs: PlanetViewState, enabled: boolean) {
  const [params, setParams] = useSearchParams()
  const scope = JSON.stringify([world, vs.selectedBranch, vs.selectedPlanet])
  const catalogRadius = vs.bodyByName.get(vs.selectedPlanet)?.radius
  const radius = vs.meta?.radius_km ?? (catalogRadius > 0 ? vs.planetRadiusM / 1000 : null)
  const available = enabled && !!radius && radius > 0 && Number.isFinite(radius)
  const raw = params.get('measure')
  const decoded = useMemo(() => decodePath(raw, scope), [raw, scope])
  const path = available ? decoded : null
  const result = useMemo(() => path && radius ? measurePath(path, radius) : null, [path, radius])
  const estimate = useLandEstimate(world, vs, result)
  // Centre a newly mounted view once. Editing a vertex must not move the camera.
  const [initial] = useState(() => pathCentre(decoded?.points ?? []))
  const focus = path && initial ? { ...initial, id: 'measurement' } : null
  function update(next: Path | null) {
    const query = new URLSearchParams(params)
    if (next) query.set('measure', encodePath(next, scope))
    else query.delete('measure')
    setParams(query, { replace: true })
  }
  useEffect(() => {
    if (!path) return
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing) return
      if (event.target instanceof Element && event.target.closest('dialog[open], [role="dialog"], details[open], textarea, select, input')) return
      event.preventDefault()
      update(null)
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  })
  function add({ lon, lat }: LonLat) {
    if (!path || path.mode !== 'drawing' || path.points.length >= maxVertices) return
    const last = path.points[path.points.length - 1]
    if (last && Math.abs(last.lat - lat) < 1e-7 && Math.abs(last.lon - lon) < 1e-7) return
    update({ ...path, points: [...path.points, { lon, lat }] })
  }
  function move(i: number, point: LonLat) {
    if (path) update({ ...path, points: path.points.map((p, k) => i === k ? point : p) })
  }
  function finish(mode: Path['mode']) {
    if (path && (mode !== 'area' || path.points.length >= 3)) update({ ...path, mode })
  }
  function undo() {
    if (path) update({ mode: 'drawing', points: path.mode === 'drawing' ? path.points.slice(0, -1) : path.points })
  }
  const clear = () => update({ points: [], mode: 'drawing' })
  return { available, path, radius, result, estimate, focus, clear, exit: () => update(null), add, move, finish, undo }
}

export type Measurement = ReturnType<typeof useMeasurement>
