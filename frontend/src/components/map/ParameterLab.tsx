import { useEffect, useId, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api, ApiError } from '../../api/client'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import type { LabParameter, ParameterLabState } from '../../api/parameterLab'
import { worldParametersKey } from '../../api/worldParameters'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import { useCelestialName } from '../../i18n/celestialNames'
import { planetParameterDraftKey, useReportParameterDraft } from '../world/worldParameterWorkspace'
import { WorkspaceSaveButton } from '../world/WorldWorkspacePane'

const labKey = (world: string, branch: string | null, planet: string) =>
  ['parameterLab', world, branch, planet, 'world'] as const

const LAYER_ORDER = ['astronomy', 'geological', 'climate', 'ecology', 'civilization']

function boundsOf(parameter: LabParameter) {
  const range = parameter.range ?? {}
  return {
    min: range.minimum ?? range.exclusiveMinimum,
    max: range.maximum,
    exclusiveMin: range.exclusiveMinimum,
  }
}

export default function ParameterLab({ world, branch, planet, onDraftCount, workspaceKey, locked, section, saveHost }: {
  world: string
  branch: string | null
  planet: string
  onDraftCount: (id: string, count: number) => void
  workspaceKey: string
  locked: boolean
  section: 'astronomy' | 'climate'
  saveHost?: HTMLElement | null
}) {
  const { t } = useTranslation('map')
  const formId = useId()
  const celestialName = useCelestialName(world)
  const queryClient = useQueryClient()
  const storageKey = planetParameterDraftKey(workspaceKey, planet)
  const [initialDraft] = useState(() => readWorkspaceDraft<{ values: Record<string, number | null>; revision: string | null }>(storageKey))
  const [draft, setDraft] = useState<Record<string, number>>(() =>
    Object.fromEntries(Object.entries(initialDraft?.values ?? {}).map(([key, value]) => [key, value ?? NaN])))
  const [message, setMessage] = useState<string | null>(null)
  const [savedState, setSavedState] = useState<ParameterLabState | null>(null)
  const [baseRevision, setBaseRevision] = useState<string | null>(initialDraft?.revision ?? null)

  const query = useQuery({
    queryKey: labKey(world, branch, planet),
    queryFn: () => api.getParameterLab(world, planet, branch),
    enabled: Boolean(world),
    retry: false,
  })
  const state: ParameterLabState | undefined = query.data
  const changedParameters = useMemo(() => (state?.parameters ?? [])
    .filter(parameter => draft[parameter.id] !== undefined && draft[parameter.id] !== parameter.value),
  [state, draft])
  const fields = state?.parameters.filter(parameter => parameter.group === section) ?? []
  const changedHere = changedParameters.filter(parameter => parameter.group === section)
  const changed = changedParameters.length > 0
  useEffect(() => {
    const id = state?.planet ?? planet
    if (id) onDraftCount(id, state ? changedParameters.length : Object.keys(draft).length)
  }, [changedParameters, draft, onDraftCount, planet, state])
  useEffect(() => {
    writeWorkspaceDraft(storageKey, Object.keys(draft).length ? { values: draft, revision: baseRevision } : null)
  }, [baseRevision, draft, storageKey])
  const validDraft = (parameter: LabParameter) => {
    if (!parameter.editable && parameter.reason !== 'fork') return false
    const value = draft[parameter.id]
    if (!Number.isFinite(value)) return false
    const { min, max, exclusiveMin } = boundsOf(parameter)
    if (min !== undefined && (exclusiveMin !== undefined ? value <= min : value < min)) return false
    return max === undefined || value <= max
  }
  const validHere = changedHere.every(validDraft)
  const requiresFork = changedHere.some(parameter => parameter.reason === 'fork')
  const canWrite = changedHere.length > 0 && validHere && !requiresFork && !state?.read_only
  useReportParameterDraft('astronomy', state && changed ? {
    kind: 'world', planet, storageKey, revision: baseRevision ?? state.revision,
    valid: changedParameters.every(validDraft) && !state.read_only && (baseRevision === null || baseRevision === state.revision),
    changes: changedParameters.map(parameter => {
      const key = parameter.id.split('.').pop() ?? parameter.id
      const value = draft[parameter.id]
      return { key: parameter.id, label: t(`parameterLab.params.${key}.label`), before: parameter.value,
        after: Number.isFinite(value) ? value : null, section: parameter.group === 'climate' ? 'climate' : 'astronomy' }
    }),
  } : null)

  const invalidateAfterSave = (next: ParameterLabState, updated: Record<string, number>) => {
    const remaining = changedParameters.filter(parameter => !(parameter.id in updated))
    setDraft(Object.fromEntries(remaining.map(parameter => [parameter.id, draft[parameter.id]])))
    setBaseRevision(remaining.length > 0 ? next.revision : null)
    setSavedState(next)
    setMessage(t('parameterLab.saved'))
    queryClient.setQueryData(labKey(world, next.branch, next.planet ?? planet), next)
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
    mutationFn: (values: Record<string, number>) =>
      api.saveParameterLab(world, planet, branch, baseRevision ?? state!.revision, values),
    onSuccess: invalidateAfterSave,
  })
  const error = save.error
  const errorMessage = error instanceof ApiError
    ? (error.status === 409 ? t('parameterLab.conflict') : t('parameterLab.error', { message: error.message }))
    : error instanceof Error ? t('parameterLab.error', { message: error.message }) : null
  const conflict = error instanceof ApiError && error.status === 409
  const busy = locked || query.isPending || save.isPending
  const affected = [...new Set(changedHere.flatMap(parameter => parameter.consumers))]
    .sort((a, b) => LAYER_ORDER.indexOf(a) - LAYER_ORDER.indexOf(b))

  const change = (parameter: LabParameter, raw: string) => {
    setMessage(null)
    setSavedState(null)
    if (!changed) setBaseRevision(state?.revision ?? null)
    const value = raw === '' ? Number.NaN : Number(raw)
    setDraft(previous => ({ ...previous, [parameter.id]: value }))
  }

  return (
    <div className="atlas-parameter-text space-y-3">
      <p className="leading-relaxed text-gray-300">{t('parameterLab.description')}</p>
      {state?.planet && <p className="truncate font-medium text-gray-200">{celestialName(state.planet)}</p>}
      {query.isPending && <p role="status" className="text-gray-300">{t('parameterLab.reading')}</p>}
      {query.isError && <p role="alert" className="text-red-200">
        {t('parameterLab.unavailable')}
      </p>}
      {state?.read_only && <p className="text-amber-200">{t('parameterLab.readOnly')}</p>}
      <WorkspaceSaveButton host={saveHost} form={formId} busy={save.isPending} enabled={canWrite && !busy} />
      {state && <form id={formId} className="space-y-2.5" onSubmit={event => {
        event.preventDefault()
        if (canWrite && !busy) save.mutate(Object.fromEntries(changedHere.map(parameter =>
          [parameter.id, draft[parameter.id]])))
      }}>
        <fieldset className="atlas-parameter-fields" disabled={busy}>
          <legend className="atlas-parameter-heading mb-1 text-gray-200">
            {t(`worlds:layer.${section}`)}
          </legend>
          {fields.map(parameter => {
            const key = parameter.id.split('.').pop() ?? parameter.id
            const value = draft[parameter.id] ?? parameter.value
            const blocked = !parameter.editable && parameter.reason !== 'fork'
            const modified = draft[parameter.id] !== undefined && draft[parameter.id] !== parameter.value
            return <label key={parameter.id} className="flex items-center justify-between gap-2 text-gray-300"
              title={t(`parameterLab.params.${key}.help`)}>
              <span data-parameter-label-modified={modified || undefined} className="min-w-0 font-medium">
                {t(`parameterLab.params.${key}.label`)}
                {!parameter.editable && <span className="ml-1 text-[10px] text-amber-200">
                  {parameter.reason === 'fork' ? t('parameterLab.forkBlocked') : t('parameterLab.missing')}
                </span>}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <input type="number" step="any" disabled={blocked}
                  data-parameter-modified={modified || undefined}
                  value={value === null || Number.isNaN(value) ? '' : value}
                  onChange={event => change(parameter, event.target.value)}
                  className="atlas-workspace-control atlas-parameter-value w-24 rounded border border-space-border bg-space-surface px-2 text-right text-gray-200 focus-visible:outline focus-visible:outline-neon-cyan disabled:bg-space-bg disabled:text-gray-400" />
                {parameter.unit && <span className="w-6 text-[10px] text-gray-500">
                  {parameter.unit === 'deg' ? '°' : parameter.unit === 'day' ? t('parameterLab.dayUnit', { defaultValue: 'd' }) : parameter.unit}
                </span>}
              </span>
            </label>
          })}
        </fieldset>
        {!validHere && <p className="text-amber-200">{t('parameterLab.invalid')}</p>}
        {affected.length > 0 && <p className="text-gray-400">
          {t('parameterLab.impact', { layers: affected.map(layer => t(`worlds:layer.${layer}`)).join(t('buildPlan.listSeparator')) })}
        </p>}
        <div className="flex flex-wrap items-center gap-2">
          {message && <span role="status" className="text-green-300">{message}</span>}
          {conflict && <button type="button" disabled={locked} onClick={() => {
            void query.refetch().then(next => {
              if (!next.data) return
              setBaseRevision(next.data.revision)
              save.reset()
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
        {requiresFork && <p className="text-amber-200">{t('parameterLab.createBranchInToolbar')}</p>}
      </form>}
    </div>
  )
}
