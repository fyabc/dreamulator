import { useEffect, useId, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import type { LabParameter, ParameterLabState } from '../../api/parameterLab'
import { resolveParameterText } from '../../api/parameterRegistry'
import { worldParametersKey } from '../../api/worldParameters'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import { useCelestialName } from '../../i18n/celestialNames'
import { planetParameterDraftKey, useReportParameterDraft } from '../world/worldParameterWorkspace'
import { WorkspaceSaveButton } from '../world/WorldWorkspacePane'
import {
  changedParametersOf,
  classifyParameterLabError,
  isDraftInvalid,
  isParameterDraftable,
  isParameterModified,
  isStaleDraft,
  parameterDraftError,
  parameterDraftValue,
  parameterStatus,
  parseParameterInput,
  prunedDraft,
  remainingDraft,
  type ParameterDraft,
} from './parameterLabState'

const labKey = (world: string, branch: string | null, planet: string) =>
  ['parameterLab', world, branch, planet, 'world'] as const

const LAYER_ORDER = ['astronomy', 'geological', 'climate', 'ecology', 'civilization']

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
  const { t, i18n } = useTranslation('map')
  const formId = useId()
  const celestialName = useCelestialName(world)
  const queryClient = useQueryClient()
  const storageKey = planetParameterDraftKey(workspaceKey, planet)
  const parameterText = (id: string, field: 'label' | 'help') =>
    resolveParameterText(id, field, key => i18n.exists(key, { ns: 'map' }), key => t(key))
  const [initialDraft] = useState(() => readWorkspaceDraft<{ values: Record<string, number | null>; revision: string | null }>(storageKey))
  const [draft, setDraft] = useState<ParameterDraft>(() =>
    Object.fromEntries(Object.entries(initialDraft?.values ?? {}).map(([key, value]) => [key, typeof value === 'number' ? value : null])))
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
  const changedParameters = useMemo(() => changedParametersOf(state, draft), [state, draft])
  const persistedDraft = useMemo(() => prunedDraft(state, draft), [state, draft])
  const fields = state?.parameters.filter(parameter => parameter.group === section) ?? []
  const changedHere = changedParameters.filter(parameter => parameter.group === section)
  const changed = changedParameters.length > 0
  const forkFields = fields.filter(parameter => parameterStatus(parameter) === 'fork')
  useEffect(() => {
    const id = state?.planet ?? planet
    if (id) onDraftCount(id, state ? changedParameters.length : Object.keys(draft).length)
  }, [changedParameters, draft, onDraftCount, planet, state])
  useEffect(() => {
    writeWorkspaceDraft(storageKey, Object.keys(persistedDraft).length ? { values: persistedDraft, revision: baseRevision } : null)
  }, [baseRevision, persistedDraft, storageKey])
  const errorsHere = changedHere.map(parameter => parameterDraftError(parameter, parameterDraftValue(parameter, draft)))
  const emptyHere = errorsHere.includes('empty')
  const rangeHere = errorsHere.includes('range')
  const validHere = !isDraftInvalid(changedHere, draft)
  const requiresFork = changedHere.some(parameter => parameterStatus(parameter) === 'fork')
  const staleDraft = isStaleDraft(state, draft, baseRevision)
  const canWrite = changedHere.length > 0 && validHere && !requiresFork && !state?.read_only && !staleDraft
  useReportParameterDraft('astronomy', state && changed ? {
    kind: 'world', planet, storageKey, revision: baseRevision ?? state.revision,
    valid: !isDraftInvalid(changedParameters, draft) && !state.read_only && !staleDraft &&
      (baseRevision === null || baseRevision === state.revision),
    changes: changedParameters.map(parameter => {
      const value = parameterDraftValue(parameter, draft)
      return { key: parameter.id, label: parameterText(parameter.id, 'label'), before: parameter.value,
        after: value !== null && Number.isFinite(value) ? value : null,
        section: parameter.group === 'climate' ? 'climate' : 'astronomy' }
    }),
  } : null)

  const invalidateAfterSave = (next: ParameterLabState, updated: Record<string, number>) => {
    const remaining = remainingDraft(state, draft, updated)
    setDraft(remaining)
    setBaseRevision(Object.keys(remaining).length > 0 ? next.revision : null)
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
  const errorKind = classifyParameterLabError(save.error)
  const conflict = staleDraft || errorKind === 'conflict'
  const errorMessage = errorKind === 'readonly'
    ? t('parameterLab.readOnlySave')
    : errorKind === 'error'
      ? t('parameterLab.error', { message: save.error instanceof Error ? save.error.message : String(save.error) })
      : null
  const busy = locked || query.isPending || save.isPending
  const affected = [...new Set(changedHere.flatMap(parameter => parameter.consumers))]
    .sort((a, b) => LAYER_ORDER.indexOf(a) - LAYER_ORDER.indexOf(b))

  const change = (parameter: LabParameter, raw: string) => {
    save.reset()
    setMessage(null)
    setSavedState(null)
    if (!changed) setBaseRevision(state?.revision ?? null)
    setDraft(previous => ({ ...previous, [parameter.id]: parseParameterInput(raw) }))
  }

  const reload = () => {
    void query.refetch().then(next => {
      if (!next.data) return
      setBaseRevision(next.data.revision)
      setSavedState(null)
      setMessage(null)
      save.reset()
    })
  }

  const saveChanged = () => {
    if (!canWrite || busy) return
    const values: Record<string, number> = {}
    for (const parameter of changedHere) {
      const value = parameterDraftValue(parameter, draft)
      if (value !== null) values[parameter.id] = value
    }
    save.mutate(values)
  }

  return (
    <div className="atlas-parameter-text space-y-3">
      {!state?.read_only && <p className="leading-relaxed text-gray-300">{t('parameterLab.description')}</p>}
      {state?.planet && <p className="truncate font-medium text-gray-200">{celestialName(state.planet)}</p>}
      {query.isPending && <p role="status" className="text-gray-300">{t('parameterLab.reading')}</p>}
      {query.isError && <p role="alert" className="text-red-200">
        {t('parameterLab.unavailable')}
      </p>}
      {state?.read_only && <p className="text-amber-200">
        {t(state.read_only_reason === 'reference' ? 'parameterLab.readOnlyReference' : 'parameterLab.readOnly')}
      </p>}
      {state?.fork_layer && forkFields.length > 0 && !state.read_only && <p className="text-amber-200">
        {t('parameterLab.forkNotice', {
          fork: t(`worlds:layer.${state.fork_layer}`),
          badge: t('parameterLab.forkBadge'),
        })}
      </p>}
      <WorkspaceSaveButton host={saveHost} form={formId} busy={save.isPending} enabled={canWrite && !busy} />
      {state && <form id={formId} className="space-y-2.5" onSubmit={event => {
        event.preventDefault()
        saveChanged()
      }}>
        <fieldset data-tutorial-anchor="parameterFields" className="atlas-parameter-fields" disabled={busy}>
          <legend className="atlas-parameter-heading mb-1 text-gray-200">
            {t(`worlds:layer.${section}`)}
          </legend>
          {fields.map(parameter => {
            const status = parameterStatus(parameter)
            const value = parameterDraftValue(parameter, draft)
            const modified = isParameterModified(parameter, draft)
            const blocked = !isParameterDraftable(parameter)
            const error = modified ? parameterDraftError(parameter, value) : null
            const label = parameterText(parameter.id, 'label')
            const help = parameterText(parameter.id, 'help')
            const badge = status === 'fork' ? t('parameterLab.forkBadge')
              : status === 'inherited' ? t('parameterLab.inheritedBadge')
                : status === 'missing' ? t('parameterLab.notSet') : null
            const badgeClass = status === 'fork' ? 'text-amber-200'
              : status === 'inherited' ? 'text-sky-200' : 'text-gray-400'
            const title = [
              help,
              status === 'inherited' ? t('parameterLab.inheritedHelp') : null,
              status === 'missing' ? t('parameterLab.missingHelp') : null,
            ].filter(Boolean).join(' ')
            return <label key={parameter.id} data-parameter-id={parameter.id} data-parameter-status={status}
              className="flex items-center justify-between gap-2 text-gray-300" title={title || undefined}>
              <span data-parameter-label-modified={modified || undefined} className="min-w-0 font-medium">
                {label}
                {badge && <span className={`ml-1 text-[10px] ${badgeClass}`}>{badge}</span>}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <input type="number" step="any" disabled={blocked}
                  aria-label={label}
                  aria-invalid={(modified && error !== null) || undefined}
                  data-parameter-modified={modified || undefined}
                  placeholder={status === 'missing' ? '—' : undefined}
                  value={value === null || !Number.isFinite(value) ? '' : value}
                  onChange={event => change(parameter, event.target.value)}
                  className="atlas-workspace-control atlas-parameter-value w-24 rounded border border-space-border bg-space-surface px-2 text-right text-gray-200 focus-visible:outline focus-visible:outline-neon-cyan disabled:bg-space-bg disabled:text-gray-400" />
                {parameter.unit && <span className="w-6 text-[10px] text-gray-500">
                  {parameter.unit === 'deg' ? '°' : parameter.unit === 'day' ? t('parameterLab.dayUnit', { defaultValue: 'd' }) : parameter.unit}
                </span>}
              </span>
            </label>
          })}
        </fieldset>
        {emptyHere && <p role="alert" className="text-amber-200">{t('parameterLab.emptyValue')}</p>}
        {rangeHere && <p role="alert" className="text-amber-200">{t('parameterLab.invalid')}</p>}
        {affected.length > 0 && <p className="text-gray-400">
          {t('parameterLab.impact', { layers: affected.map(layer => t(`worlds:layer.${layer}`)).join(t('buildPlan.listSeparator')) })}
        </p>}
        <div className="flex flex-wrap items-center gap-2">
          {message && <span role="status" className="text-green-300">{message}</span>}
          {conflict && <p role="alert" className="text-amber-200">{t('parameterLab.conflict')}</p>}
          {conflict && <button type="button" disabled={locked || query.isFetching} onClick={reload}
            className="atlas-tool-button atlas-lab-button">{t('parameterLab.reload')}</button>}
        </div>
        {!conflict && errorMessage && <p role="alert" className="text-red-200">{errorMessage}</p>}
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
