import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { api, ApiError } from '../../api/client'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import type { LabParameter, ParameterLabState } from '../../api/parameterLab'
import { worldParametersKey } from '../../api/worldParameters'
import HoverHelp from '../HoverHelp'
import { tutorialMilestone } from '../../tutorial/tutorialProgress'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import { useCelestialName } from '../../i18n/celestialNames'

type ParameterScope = 'world' | 'climate'

const labKey = (world: string, branch: string | null, planet: string, scope: ParameterScope) =>
  ['parameterLab', world, branch, planet, scope] as const

const LAYER_ORDER = ['astronomy', 'geological', 'climate', 'ecology', 'civilization']

function groupParameters(parameters: LabParameter[]) {
  const order: string[] = []
  const groups = new Map<string, LabParameter[]>()
  for (const parameter of parameters) {
    if (!groups.has(parameter.group)) {
      groups.set(parameter.group, [])
      order.push(parameter.group)
    }
    groups.get(parameter.group)!.push(parameter)
  }
  return order.map(group => ({ group, parameters: groups.get(group)! }))
}

function boundsOf(parameter: LabParameter) {
  const range = parameter.range ?? {}
  return {
    min: range.minimum ?? range.exclusiveMinimum,
    max: range.maximum,
    exclusiveMin: range.exclusiveMinimum,
  }
}

export default function ParameterLab({ world, branch, planet, onDraftCount, workspaceKey, locked, scope = 'world' }: {
  world: string
  branch: string | null
  planet: string
  onDraftCount: (id: string, count: number) => void
  workspaceKey: string
  locked: boolean
  scope?: ParameterScope
}) {
  const { t } = useTranslation('map')
  const celestialName = useCelestialName(world)
  const queryClient = useQueryClient()
  const location = useLocation()
  const navigate = useNavigate()
  const editorKey = scope === 'climate' ? 'climate' : 'planet'
  const storageKey = `dreamulator-world-${editorKey}-draft-v1:${workspaceKey}:${planet}`
  const [initialDraft] = useState(() => readWorkspaceDraft<{ values: Record<string, number | null>; revision: string | null }>(storageKey))
  const [draft, setDraft] = useState<Record<string, number>>(() =>
    Object.fromEntries(Object.entries(initialDraft?.values ?? {}).map(([key, value]) => [key, value ?? NaN])))
  const [branchName, setBranchName] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [savedState, setSavedState] = useState<ParameterLabState | null>(null)
  const [baseRevision, setBaseRevision] = useState<string | null>(initialDraft?.revision ?? null)

  const query = useQuery({
    queryKey: labKey(world, branch, planet, scope),
    queryFn: () => api.getParameterLab(world, planet, branch, scope),
    enabled: Boolean(world),
    retry: false,
  })
  const state: ParameterLabState | undefined = query.data
  const groups = useMemo(() => groupParameters(state?.parameters ?? []), [state])

  const changedValues = useMemo(() => Object.fromEntries(
    (state?.parameters ?? [])
      .filter(parameter => draft[parameter.id] !== undefined && draft[parameter.id] !== parameter.value)
      .map(parameter => [parameter.id, draft[parameter.id]]),
  ), [state, draft])
  const changed = Object.keys(changedValues).length > 0
  useEffect(() => {
    const id = state?.planet ?? planet
    if (id) onDraftCount(id, Object.keys(state ? changedValues : draft).length)
  }, [changedValues, draft, onDraftCount, planet, state])
  useEffect(() => {
    writeWorkspaceDraft(storageKey, Object.keys(draft).length ? { values: draft, revision: baseRevision } : null)
  }, [baseRevision, draft, storageKey])
  const valid = changed && (state?.parameters ?? []).every(parameter => {
    if (draft[parameter.id] === undefined) return true
    if (!parameter.editable && (scope === 'climate' || parameter.reason !== 'fork')) return false
    const value = draft[parameter.id]
    if (!Number.isFinite(value)) return false
    const { min, max, exclusiveMin } = boundsOf(parameter)
    if (min !== undefined && (exclusiveMin !== undefined ? value <= min : value < min)) return false
    return max === undefined || value <= max
  })
  const requiresFork = Boolean(state?.parameters.some(parameter =>
    parameter.reason === 'fork' && parameter.id in changedValues))
  const canWrite = valid && !requiresFork && !state?.read_only

  const invalidateAfterSave = (next: ParameterLabState) => {
    setDraft({})
    writeWorkspaceDraft(storageKey, null)
    setBaseRevision(null)
    if (next.planet) onDraftCount(next.planet, 0)
    setSavedState(next)
    setMessage(t('parameterLab.saved'))
    queryClient.setQueryData(labKey(world, next.branch, next.planet ?? planet, scope), next)
    void queryClient.invalidateQueries({ queryKey: ['parameterLab', world, next.branch] })
    void queryClient.invalidateQueries({ queryKey: ['buildPlan', world, next.branch] })
    void queryClient.invalidateQueries({ queryKey: ['buildPlan', world, branch] })
    void queryClient.invalidateQueries({ queryKey: ['world', world] })
    void queryClient.invalidateQueries({ queryKey: ['branches', world] })
    void queryClient.invalidateQueries({ queryKey: worldParametersKey(world, next.branch) })
    void queryClient.invalidateQueries({ queryKey: climateTrialOptionsKey(world) })
    void queryClient.invalidateQueries({ queryKey: climateInputKey(world) })
    void queryClient.invalidateQueries({ queryKey: ['systemCatalog', world] })
  }

  const save = useMutation({
    mutationFn: () => api.saveParameterLab(world, planet, branch, baseRevision ?? state!.revision, changedValues, scope),
    onSuccess: invalidateAfterSave,
  })
  const fork = useMutation({
    mutationFn: () => api.saveParameterLabBranch(world, planet, branch, branchName.trim(), changedValues,
      { world: baseRevision ?? state!.revision }),
    onSuccess: (next) => {
      invalidateAfterSave(next)
      if (next.branch && next.planet) tutorialMilestone({ type: 'forked', world, planet: next.planet, base: branch, branch: next.branch })
      setBranchName('')
      if (!next.branch) return
      const params = new URLSearchParams(location.search)
      params.set('branch', next.branch)
      params.set('result', 'official')
      params.delete('trial')
      params.delete('climateResult')
      navigate(`${location.pathname}?${params}`)
    },
  })

  const error = save.error ?? fork.error
  const errorMessage = error instanceof ApiError
    ? (error.status === 409 ? t('parameterLab.conflict') : t('parameterLab.error', { message: error.message }))
    : error instanceof Error ? t('parameterLab.error', { message: error.message }) : null
  const conflict = error instanceof ApiError && error.status === 409
  const busy = locked || query.isPending || save.isPending || fork.isPending
  const affected = useMemo(() => {
    const changedParameters = (state?.parameters ?? []).filter(parameter =>
      draft[parameter.id] !== undefined && draft[parameter.id] !== parameter.value)
    const layers = new Set(changedParameters.flatMap(parameter => parameter.consumers))
    return [...layers].sort((a, b) => LAYER_ORDER.indexOf(a) - LAYER_ORDER.indexOf(b))
  }, [state, draft])

  const change = (parameter: LabParameter, raw: string) => {
    setMessage(null)
    setSavedState(null)
    if (!changed) setBaseRevision(state?.revision ?? null)
    const value = raw === '' ? Number.NaN : Number(raw)
    setDraft(previous => ({ ...previous, [parameter.id]: value }))
  }

  return (
    <div className="atlas-parameter-text space-y-3">
      {scope === 'world' && <p className="leading-relaxed text-gray-300">{t('parameterLab.description')}</p>}
      {state?.planet && <p className="truncate font-medium text-gray-200">{celestialName(state.planet)}</p>}
      {query.isPending && <p role="status" className="text-gray-300">{t('parameterLab.reading')}</p>}
      {query.isError && <p role="alert" className="text-red-200">
        {t(scope === 'climate' ? 'parameterLab.formalClimateUnavailable' : 'parameterLab.unavailable')}
      </p>}
      {state?.read_only && <p className="text-amber-200">{t('parameterLab.readOnly')}</p>}
      {scope === 'climate' && state && !state.read_only && state.parameters.some(parameter => !parameter.editable) &&
        <p className="text-amber-200">{t('parameterLab.formalClimateLocked')}</p>}
      {state && <form className="space-y-2.5" onSubmit={event => {
        event.preventDefault()
        if (canWrite && !busy) save.mutate()
      }}>
        {groups.map(({ group, parameters }) => <fieldset key={group} className="atlas-parameter-fields" disabled={busy}>
          <legend className="atlas-parameter-heading mb-1 text-gray-200">
            {t(`worlds:layer.${scope === 'climate' ? 'climate' : group}`)}
          </legend>
          {parameters.map(parameter => {
            const key = parameter.id.split('.').pop() ?? parameter.id
            const value = draft[parameter.id] ?? parameter.value
            const blocked = !parameter.editable && (scope === 'climate' || parameter.reason !== 'fork')
            return <label key={parameter.id} className="flex items-center justify-between gap-2 text-gray-300"
              title={t(`parameterLab.params.${key}.help`)}>
              <span className="min-w-0 font-medium">
                {t(`parameterLab.params.${key}.label`)}
                {scope === 'world' && !parameter.editable && <span className="ml-1 text-[10px] text-amber-200">
                  {parameter.reason === 'fork' ? t('parameterLab.forkBlocked') : t('parameterLab.missing')}
                </span>}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <input type="number" step="any" disabled={blocked}
                  value={value === null || Number.isNaN(value) ? '' : value}
                  onChange={event => change(parameter, event.target.value)}
                  className="atlas-workspace-control atlas-parameter-value w-24 rounded border border-space-border bg-space-surface px-2 text-right text-gray-200 focus-visible:outline focus-visible:outline-neon-cyan disabled:bg-space-bg disabled:text-gray-400" />
                {parameter.unit && <span className="w-6 text-[10px] text-gray-500">
                  {parameter.unit === 'deg' ? '°' : parameter.unit === 'day' ? t('parameterLab.dayUnit', { defaultValue: 'd' }) : parameter.unit}
                </span>}
              </span>
            </label>
          })}
        </fieldset>)}
        {!valid && changed && <p className="text-amber-200">{t('parameterLab.invalid')}</p>}
        {affected.length > 0 && <p className="text-gray-400">
          {t('parameterLab.impact', { layers: affected.map(layer => t(`worlds:layer.${layer}`)).join(t('buildPlan.listSeparator')) })}
        </p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" disabled={!canWrite || busy}
            className="atlas-tool-button atlas-lab-button">
            {save.isPending ? t('parameterLab.saving') : t('parameterLab.save')}
          </button>
          {message && <span role="status" className="text-green-300">{message}</span>}
          {conflict && <button type="button" disabled={locked} onClick={() => {
            void query.refetch().then(next => {
              if (!next.data) return
              setBaseRevision(next.data.revision)
              save.reset()
              fork.reset()
            })
          }}
            className="atlas-tool-button atlas-lab-button">{t('parameterLab.reload')}</button>}
        </div>
        {errorMessage && <p role="alert" className="text-red-200">{errorMessage}</p>}
        {savedState?.start_layer && message && <div className="flex items-center gap-2">
          <span className="text-gray-400">{t('parameterLab.startLayer', { layer: t(`worlds:layer.${savedState.start_layer}`) })}</span>
          <button type="button" onClick={() => {
            window.dispatchEvent(new CustomEvent('dreamulator:open-build-plan'))
          }} className="text-neon-cyan underline underline-offset-4">{t('parameterLab.goBuild')}</button>
        </div>}
        {scope === 'world' && !state.read_only && <div className="space-y-1 border-t border-space-border pt-2">
          <div className="flex items-center gap-1 text-gray-200">
            <label htmlFor="parameter-lab-branch">{t('parameterLab.branchName')}</label>
            <HoverHelp label={t('parameterLab.branchHelp')} above>{t('parameterLab.branchHelp')}</HoverHelp>
          </div>
          <input id="parameter-lab-branch" value={branchName} disabled={locked} onChange={event => setBranchName(event.target.value)}
            maxLength={64} autoComplete="off" placeholder="climate-variant"
            className="atlas-workspace-control atlas-parameter-text w-full rounded border border-space-border bg-space-bg px-2 text-gray-100 disabled:text-gray-400" />
          <button type="button" disabled={!valid || busy || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(branchName.trim())}
            onClick={() => fork.mutate()} className="atlas-tool-button atlas-lab-button">
            {fork.isPending ? t('parameterLab.saving') : t('parameterLab.saveAsBranch')}
          </button>
        </div>}
      </form>}
    </div>
  )
}
