import { epsPath, orderedAlbedos, surfaceFromParameters } from '../../eps/surfaceSettings'
import { epsSpecs } from '../../api/parameterRegistry'
import { useCallback, useLayoutEffect, useEffect, useId, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import type { ParameterLabScope, ParameterLabState } from '../../api/parameterLab'
import { ParameterSource } from '../world/ParameterSource'
import { AtmosphereEditor } from '../../atmosphere/AtmosphereEditor'
import { applyGasChanges, closed, gasChanges, gasIds, pressureId, significant } from '../../atmosphere/mixture'
import { carbonBudget } from '../../api/parameterRegistry'
import { atmospherePa } from '../../eps/mapForcing'
import { carbonId, toPpm, parameterRegistry, resolveParameterText } from '../../api/parameterRegistry'
import { isStaticMode } from '../../api/mode'
import { projectKey } from '../../projects/projectStore'
import { worldParametersKey } from '../../api/worldParameters'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import { useCelestialName } from '../../i18n/celestialNames'
import { planetParameterDraftKey, useReportParameterDraft, useWorldParameterWorkspace } from '../world/worldParameterWorkspace'
import { ParameterNote, ParameterRow } from '../world/ParameterFields'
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

const labKey = (world: string, branch: string | null, planet: string, scope: string) =>
  ['parameterLab', world, branch, planet, scope] as const

const LAYER_ORDER = ['astronomy', 'geological', 'climate', 'ecology', 'civilization']

export default function ParameterLab({ world, branch, planet, primary, scope = 'world', onDraftCount, workspaceKey, locked, section, saveHost }: {
  world: string
  branch: string | null
  planet: string
  primary?: boolean
  scope?: ParameterLabScope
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
  const browser = isStaticMode()
  const climate = scope === 'climate'
  const storageKey = planetParameterDraftKey(workspaceKey, planet) + (climate ? ':forcing' : '')
  const parameterText = (id: string, field: 'label' | 'help') =>
    resolveParameterText(id, field, key => i18n.exists(key, { ns: 'map' }), key => t(key))
  const legacy = browser && primary && !climate ? 'dreamulator-world-browser-planet-draft-v1:' + workspaceKey : null
  type Saved = { values: Record<string, number | string | null>; revision: string | null }
  const [initialDraft] = useState(() => readWorkspaceDraft<Saved>(storageKey)
    ?? (legacy ? readWorkspaceDraft<Saved>(legacy) : null))
  const [draft, setDraft] = useState<ParameterDraft>(() =>
    Object.fromEntries(Object.entries(initialDraft?.values ?? {}).map(([key, value]) => [
      browser && !key.includes('.') ? 'planet.' + key : key, typeof value === 'string' ? parseParameterInput(value) : value ?? null,
    ])))
  const [message, setMessage] = useState<string | null>(null)
  const [savedState, setSavedState] = useState<ParameterLabState | null>(null)
  const [baseRevision, setBaseRevision] = useState<string | null>(initialDraft?.revision ?? null)

  const query = useQuery({
    queryKey: labKey(world, branch, planet, scope),
    queryFn: () => api.getParameterLab(world, planet, branch, scope),
    enabled: Boolean(world),
    gcTime: 0, retry: false,
  })
  const gases = useMemo(() => query.data?.composition && Object.keys(query.data.composition).length
    ? applyGasChanges(query.data.composition, draft) : null, [query.data, draft])
  const budget = gases && carbonBudget(gases)
  const state: ParameterLabState | undefined = useMemo(() => {
    if (!query.data || budget == null) return query.data
    return { ...query.data, parameters: query.data.parameters.map(field =>
      field.id === carbonId ? { ...field, range: { minimum: 0, maximum: budget } } : field) }
  }, [query.data, budget])
  const changedParameters = useMemo(() => changedParametersOf(state, draft), [state, draft])
  const persistedDraft = useMemo(() => prunedDraft(state, draft), [state, draft])
  const fields = state?.parameters.filter(parameter => climate || parameter.group === section) ?? []
  const pressure = fields.find(field => field.id === 'planet.surface_pressure_atm')
  const atm = pressure && parameterDraftValue(pressure, draft)
  const surfaceFields = fields.filter(field => field.id.startsWith('eps.'))
  const epsSource = surfaceFields[0]?.source ?? epsPath
  const source = fields.find(field => field.source && !field.id.startsWith('eps.'))?.source
  const sourceFields = (file: string) => fields.flatMap(parameter => {
    const spec = [...parameterRegistry, ...epsSpecs].find(entry => entry.id === parameter.id)
    if (!spec || parameter.value === null || (parameter.source ?? spec.storage.file) !== file) return []
    return [{ id: parameter.id, label: parameterText(parameter.id, 'label'),
      path: spec.storage.path.map(part => part === '*' ? 0 : part),
      value: parameterDraftValue(parameter, draft), editable: !state?.read_only && parameter.editable,
      valid: (value: number) => !parameterDraftError(parameter, value) }]
  })
  const changedHere = changedParameters.filter(parameter => climate || parameter.group === section)
  const changed = changedParameters.length > 0
  const forkFields = fields.filter(parameter => parameterStatus(parameter) === 'fork')
  useEffect(() => {
    onDraftCount((climate ? 'forcing:' : 'planet:') + planet, state ? changedParameters.length : Object.keys(draft).length)
  }, [climate, changedParameters, draft, onDraftCount, planet, state])
  useEffect(() => {
    writeWorkspaceDraft(storageKey, Object.keys(persistedDraft).length ? { values: persistedDraft, revision: baseRevision } : null)
    if (legacy && initialDraft && readWorkspaceDraft(storageKey)) writeWorkspaceDraft(legacy, null)
  }, [baseRevision, persistedDraft, storageKey, legacy, initialDraft])
  const errorsHere = changedHere.map(parameter => parameterDraftError(parameter, parameterDraftValue(parameter, draft)))
  const emptyHere = errorsHere.includes('empty')
  const rangeHere = errorsHere.includes('range')
  const invalidGas = !!gases && !closed(gases) && changedParameters.some(p => gasIds.has(p.id))
  const invalidSurface = changedParameters.some(p => p.id.startsWith('eps.')) &&
    !orderedAlbedos(surfaceFromParameters(state?.parameters ?? [], draft))
  const validHere = !isDraftInvalid(changedHere, draft) && !(section === 'climate' && (invalidGas || invalidSurface))
  const requiresFork = changedHere.some(parameter => parameterStatus(parameter) === 'fork')
  const staleDraft = isStaleDraft(state, draft, baseRevision)
  const canWrite = changedHere.length > 0 && validHere && !requiresFork && !state?.read_only && !staleDraft
  useReportParameterDraft(climate ? 'climate' : 'astronomy', state && changed ? {
    kind: scope, planet: state.planet ?? undefined, storageKey, revision: baseRevision ?? state.revision,
    valid: !invalidGas && !invalidSurface && !isDraftInvalid(changedParameters, draft) && !state.read_only && !staleDraft &&
      (baseRevision === null || baseRevision === state.revision),
    changes: changedParameters.map(parameter => {
      const value = parameterDraftValue(parameter, draft)
      return { key: parameter.id, label: parameterText(parameter.id, 'label'), before: parameter.value,
        after: value !== null && Number.isFinite(value) ? value : null,
        section: climate || parameter.group === 'climate' ? 'climate' : 'astronomy' }
    }),
  } : null)

  const invalidateAfterSave = (next: ParameterLabState, updated: Record<string, number>) => {
    const remaining = remainingDraft(state, draft, updated)
    setDraft(remaining)
    setBaseRevision(Object.keys(remaining).length > 0 ? next.revision : null)
    const onlySurface = Object.keys(updated).every(id => id.startsWith('eps.'))
    setSavedState(onlySurface ? null : next)
    setMessage(t(onlySurface ? 'epsSurface.saved' : browser ? 'worlds:parameters.saved' : 'parameterLab.saved'))
    queryClient.setQueryData(labKey(world, next.branch, planet, scope), next)
    if (browser) void queryClient.invalidateQueries({ queryKey: projectKey(world) })
    void queryClient.invalidateQueries({ queryKey: ['parameterLab', world] })
    void queryClient.invalidateQueries({ queryKey: ['buildPlan', world, next.branch] })
    if (next.branch !== branch) void queryClient.invalidateQueries({ queryKey: ['buildPlan', world, branch] })
    void queryClient.invalidateQueries({ queryKey: ['world', world] })
    void queryClient.invalidateQueries({ queryKey: ['branches', world] })
    void queryClient.invalidateQueries({ queryKey: worldParametersKey(world, next.branch) })
    void queryClient.invalidateQueries({ queryKey: climateTrialOptionsKey(world) })
    void queryClient.invalidateQueries({ queryKey: climateInputKey(world) })
    void queryClient.invalidateQueries({ queryKey: ['systemCatalog', world] })
  }

  const save = useMutation({
    mutationFn: (values: Record<string, number>) =>
      api.saveParameterLab(world, state!.planet, branch, baseRevision ?? state!.revision, values, scope),
    onSuccess: invalidateAfterSave,
  })
  const errorKind = classifyParameterLabError(save.error)
  const conflict = staleDraft || errorKind === 'conflict'
  const errorMessage = save.error instanceof Error && save.error.message === 'Inconsistent heightmap creation settings'
    ? t('worlds:parameters.yaml.manifest')
    : errorKind === 'busy' ? t('worlds:parameters.busy')
    : errorKind === 'readonly'
    ? t('parameterLab.readOnlySave')
    : errorKind === 'error'
      ? t('parameterLab.error', { message: save.error instanceof Error ? save.error.message : String(save.error) })
      : null
  const busy = locked || query.isFetching || save.isPending
  const affected = [...new Set(changedHere.flatMap(parameter => parameter.id.startsWith('eps.') ? [] : parameter.consumers))]
    .sort((a, b) => LAYER_ORDER.indexOf(a) - LAYER_ORDER.indexOf(b))

  const registerEditor = useWorldParameterWorkspace()?.registerEditor
  const resetSave = save.reset
  const changeValues = useCallback((values: ParameterDraft) => {
    resetSave()
    setMessage(null)
    setSavedState(null)
    if (!changed) setBaseRevision(state?.revision ?? null)
    setDraft(previous => ({ ...previous, ...values }))
  }, [changed, resetSave, state])

  useLayoutEffect(() => {
    if (climate || !state || !registerEditor) return
    registerEditor({ world, state, draft: persistedDraft,
      apply: busy || conflict || state.read_only || !state.revision ? null : changeValues })
    return () => registerEditor(null)
  }, [climate, world, state, registerEditor, persistedDraft, busy, conflict, changeValues])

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

  const renderFields = (items: typeof fields) => (
    <div className="atlas-parameter-group empty:hidden">
      {items.map(parameter => {
        const status = parameterStatus(parameter)
        const value = parameterDraftValue(parameter, draft)
        const modified = isParameterModified(parameter, draft)
        const blocked = !isParameterDraftable(parameter)
        const error = modified ? parameterDraftError(parameter, value) : null
        const label = parameterText(parameter.id, 'label')
        const help = parameterText(parameter.id, 'help')
        const badge = parameter.reason === 'pinned' ? t('worlds:parameters.climateFixed') : parameter.reason === 'terrain_pin' ? t('worlds:reuse.fixedBadge') : status === 'fork' ? t('parameterLab.forkBadge')
          : status === 'inherited' ? t('parameterLab.inheritedBadge')
            : status === 'missing' ? t('parameterLab.notSet') : null
        const badgeClass = status === 'fork' ? 'text-amber-200'
          : status === 'inherited' ? 'text-sky-200' : 'text-gray-400'
        const restriction = parameter.reason === 'terrain_pin' ? t('worlds:parameters.readOnly.terrain_pin') : status === 'inherited' ? t('parameterLab.inheritedHelp')
          : status === 'missing' ? t('parameterLab.missingHelp') : undefined
        const id = `${formId}-${parameter.id}`
        const carbon = parameter.id === carbonId
        const display = carbon && value !== null ? toPpm(value) : value
        const unit = carbon ? 'ppm' : parameter.unit === 'deg' ? '°' : parameter.unit === 'day' ? t('parameterLab.dayUnit') : parameter.unit
        return <div key={parameter.id} data-parameter-id={parameter.id} data-parameter-status={status}>
          <ParameterRow id={id} label={label} help={help} restriction={restriction} modified={modified}
            badge={badge && <span className={`block text-xs ${badgeClass}`}>{badge}</span>}
            unit={unit || undefined}>
            <input id={id} type="number" step="any" disabled={blocked}
              aria-describedby={`${id}-help`}
              aria-invalid={(modified && error !== null) || undefined}
              data-parameter-modified={modified || undefined}
              placeholder={status === 'missing' ? '—' : undefined}
              value={display === null || !Number.isFinite(display) ? '' : display}
              onChange={event => {
                const entered = parseParameterInput(event.target.value)
                changeValues({ [parameter.id]: carbon && entered !== null ? entered / 1e6 : entered })
              }}
              className="atlas-field w-24 max-w-full text-right font-mono" />
          </ParameterRow>
          {carbon && value !== null && !error && <p className="pb-2 text-xs leading-relaxed text-neon-cyan">
            {atm != null && Number.isFinite(atm) && atm > 0 && <span className="me-3">
              {t('parameterLab.partialPressure', { value: Number((atm * atmospherePa * value).toPrecision(5)) })}
            </span>}
            {!blocked && budget != null && parameter.range?.maximum != null && t('parameterLab.balance', {
              value: Number(((parameter.range.maximum - value) * 100).toFixed(6)),
            })}
          </p>}
          {carbon && value === null && !modified && !blocked &&
            <p className="pb-2 text-xs text-amber-200">{t('parameterLab.unspecifiedCO2')}</p>}
          {carbon && parameter.reason === 'no_nitrogen' && <p className="pb-2 text-xs text-amber-200">{t('parameterLab.noNitrogen')}</p>}
          {carbon && error === 'range' && <p className="pb-2 text-xs text-red-300">{t('parameterLab.carbonRange', {
            max: Number(((parameter.range?.maximum ?? 1) * 1e6).toFixed(4)),
          })}</p>}
        </div>
      })}
    </div>
  )

  return (
    <div className="atlas-parameter-text space-y-3">
      {query.isPending && <p role="status" className="text-gray-300">{t('parameterLab.reading')}</p>}
      {query.isError && <p role="alert" className="text-red-200">
        {t('parameterLab.unavailable')}
      </p>}
      {state?.read_only && <ParameterNote icon="lock">
        {t(state.read_only_reason === 'reference' ? 'parameterLab.readOnlyReference'
          : browser && state.read_only_reason === 'published' ? 'worlds:parameters.readOnly.published' : 'parameterLab.readOnly')}
      </ParameterNote>}
      {state?.fork_layer && forkFields.length > 0 && !state.read_only && <p className="text-amber-200">
        {t('parameterLab.forkNotice', {
          fork: t(`worlds:layer.${state.fork_layer}`),
          badge: t('parameterLab.forkBadge'),
        })}
      </p>}
      {state && !state.read_only && <WorkspaceSaveButton host={saveHost} form={formId} busy={save.isPending} enabled={canWrite && !busy} />}
      {state && <form id={formId} className="space-y-2.5" onSubmit={event => {
        event.preventDefault()
        saveChanged()
      }}>
        <fieldset data-tutorial-anchor="parameterFields" disabled={busy}>
          <legend className="mb-2 w-full">
            <span className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="text-sm font-semibold">{t(`worlds:layer.${section}`)}</span>
              {state.planet && <span className="min-w-0 break-words text-neon-cyan">{(state.planet_name || celestialName(state.planet))}</span>}
            </span>
          </legend>
          {!fields.length && <p className="text-space-muted">{t('parameterLab.unavailable')}</p>}
          {renderFields(fields.filter(field => !field.id.startsWith('eps.') && (!gasIds.has(field.id) || field.id === carbonId)))}
          {gases && pressure && atm != null && <AtmosphereEditor target="world"
            value={{ gases, pressurePa: atm * atmospherePa }} disabled={busy || conflict}
            onApply={!isParameterDraftable(pressure) ? undefined : next => changeValues({
              ...gasChanges(gases, next.gases),
              ...(next.pressurePa !== atm * atmospherePa && { [pressureId]: significant(next.pressurePa / atmospherePa) }),
            })} />}
          {section === 'climate' && invalidGas && !rangeHere && <p role="alert" className="text-xs text-orange-300">{t('atmosphere.incomplete')}</p>}
          {!climate && source && <ParameterSource source={source} fields={sourceFields(source)} revision={state.revision}
            group={t(`worlds:layer.${section}`) + (state.planet ? ' · ' + (state.planet_name || celestialName(state.planet)) : '')}
            locked={busy || conflict} impact={t('worlds:parameters.yaml.planetImpact')}
            apply={changeValues} />}
          {surfaceFields.length > 0 && <section className="mt-4 space-y-2 border-t border-space-border pt-3">
            <h3 className="font-semibold text-gray-100">{t('epsSurface.title')}</h3>
            <p className="text-xs text-space-muted">{t('epsSurface.hint')}</p>
            {renderFields(surfaceFields.slice(0, 4))}
            <details>
              <summary className="cursor-pointer py-2 text-neon-cyan">{t('epsSurface.advanced')}</summary>
              {renderFields(surfaceFields.slice(4))}
            </details>
            {invalidSurface && <p role="alert" className="text-orange-300">{t('epsSurface.order')}</p>}
            <ParameterSource source={epsSource} fields={sourceFields(epsSource)} revision={state.revision}
              group={t('epsSurface.title')} locked={busy || conflict} impact={t('epsSurface.hint')} apply={changeValues} />
          </section>}
        </fieldset>
        {emptyHere && <p role="alert" className="text-amber-200">{t('parameterLab.emptyValue')}</p>}
        {rangeHere && <p role="alert" className="text-amber-200">{t('parameterLab.invalid')}</p>}
        {affected.length > 0 && <p className="text-gray-400">
          {t('parameterLab.impact', { layers: affected.map(layer => t(`worlds:layer.${layer}`)).join(t('buildPlan.listSeparator')) })}
        </p>}
        <div className="flex flex-wrap items-center gap-2 empty:hidden">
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
      {!climate && state && !state.read_only && <ParameterNote icon="layers">{t(browser ? 'worlds:parameters.browser' : 'parameterLab.description')}</ParameterNote>}
    </div>
  )
}
