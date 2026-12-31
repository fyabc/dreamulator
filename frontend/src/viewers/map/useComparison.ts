import { useEffect, useCallback, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { SettlementDocument, SettlementRecord } from '../../api/settlements'
import type { PlanetViewState } from './usePlanetViewState'
import { cubeCellId } from './cubeProjection'
import { compareParam, pairFrame, parsePair, sitePoint, type Focus, type Pair, type Point } from './comparison'

export function useComparison(world: string, vs: PlanetViewState, flat: boolean, enabled: boolean,
  doc: SettlementDocument | null, site: SettlementRecord | null) {
  const [params, setParams] = useSearchParams()
  const { selectedPlanet: planet, selectedBranch: branch, selectedCellData, selectedCells, selectCell } = vs
  const raw = params.get('compare')
  const scope = JSON.stringify([world, branch, planet])
  const pair = useMemo(() => enabled ? parsePair(raw, world, branch, planet) : null, [enabled, raw, world, branch, planet])
  const snapshot = useRef<{ scope: string; layers: PlanetViewState['layerState']; monthly: boolean; month: number } | null>(null)
  const lastClick = useRef<{ scope: string; id: number; lon: number; lat: number } | null>(null)
  const [camera, setCamera] = useState<{ scope: string; focus: Focus } | null>(null)
  const locate = (a: Point, b: Point = a) => {
    setCamera({ scope, focus: { ...pairFrame(a, b, flat), id: 'locate-' + performance.now() } })
  }
  const initial = useRef(pair)
  const initialFocus = useMemo(() => {
    const [a, b] = initial.current ?? []
    return a && b ? { ...pairFrame(a, b, flat), id: 'pair' } : null
  }, [flat])
  const focus = pair && (camera?.scope === scope ? camera.focus : snapshot.current ? null : initialFocus)
  const update = useCallback((next: Pair | null) => {
    const query = new URLSearchParams(params)
    if (next?.some(Boolean)) query.set('compare', compareParam(world, branch, planet, next))
    else query.delete('compare')
    setParams(query, { replace: true })
  }, [world, branch, planet, params, setParams])
  const start = () => {
    const hit = lastClick.current
    const source = site ? sitePoint(site) : selectedCells.size === 1 && selectedCellData ?
      hit?.scope === scope && hit.id === selectedCellData.id ? { lon: hit.lon, lat: hit.lat }
        : { lon: selectedCellData.lon, lat: selectedCellData.lat } : null
    if (!source) return
    snapshot.current = { scope, layers: vs.layerState, monthly: vs.monthlyMode, month: vs.monthlyMonth }
    initial.current = null
    setCamera(null)
    update([source, null])
  }
  const close = () => {
    const saved = snapshot.current
    snapshot.current = null
    setCamera(null)
    update(null)
    if (saved?.scope === scope) {
      vs.setLayerState(saved.layers)
      vs.selectMonth(saved.month)
      vs.handleMonthlyModeChange(saved.monthly)
    }
  }
  useEffect(() => {
    if (!pair) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return
      if (event.target instanceof Element && event.target.closest('dialog[open], [role="dialog"], textarea, select, [contenteditable="true"]')) return
      event.preventDefault()
      close()
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  })
  const remove = (k: number) => {
    if (!pair?.[1-k]) return close()
    update(k ? [pair[0], null] : [null, pair[1]])
  }
  const add = useCallback((p: Point) => {
    if (!pair || (pair[0] && pair[1])) return
    update(pair[0] ? [pair[0], p] : [p, pair[1]])
  }, [pair, update])
  const click = useCallback((id: number, ctrl: boolean, ll: { lon: number; lat: number }) => {
    if (pair) return add({ lon: ll.lon, lat: ll.lat })
    lastClick.current = { scope, id, ...ll }
    selectCell(id, ctrl, ll)
  }, [pair, add, scope, selectCell])
  const points = useMemo(() => pair?.map(p => {
    if (!p) return null
    const record = p.site && doc?.planet.id === planet ? doc.settlements.find(r => r.id === p.site) : undefined
    const point = record ? sitePoint(record) : p
    const grid = vs.cvtMesh?.grid
    const { width, height } = vs.meshTextureSize
    const index = grid ? cubeCellId(grid, point.lon, point.lat) : record?.cell_id ??
      vs.cellIdMap?.[Math.round((90-point.lat) / 180 * (height-1)) * width + Math.round((point.lon+180) / 360 * (width-1))]
    const cell = index == null ? undefined : vs.voronoiCells[index]
    return { ...point, record, cell }
  }), [pair, doc, planet, vs.cvtMesh, vs.voronoiCells, vs.meshTextureSize, vs.cellIdMap])
  return { enabled, pair, points, start, close, remove, focus, locate, click,
    canStart: enabled && !!(site || (selectedCells.size === 1 && selectedCellData)),
    pickPoint: (lon: number, lat: number) => add({ lon, lat }),
    pickSite: (record: SettlementRecord | null) => { if (record) add(sitePoint(record)) } }
}

export type Comparison = ReturnType<typeof useComparison>
