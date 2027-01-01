import { useEffect, useId, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api, ApiError } from '../../api/client'
import { climateInputKey, climateTrialOptionsKey } from '../../api/climateTrials'
import { GridPresetSelect, PrecisionHint, TerrainFaceSelect } from './WorldGridFields'
import { cubeGrids, gridRules, precisionError } from '../../projects/worldCreation'
import { isStaticMode } from '../../api/mode'
import { worldParametersKey, type WorldParameters, type WorldParameterUpdate } from '../../api/worldParameters'
import { projectKey } from '../../projects/projectStore'
import { ParameterSource } from './ParameterSource'
import { ParameterNote, ParameterRow } from './ParameterFields'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../../utils/workspaceDraftStorage'
import { WorkspaceSaveButton } from './WorldWorkspacePane'
import { useReportParameterDraft } from './worldParameterWorkspace'

type Scope = { world: string; branch: string | null }
type WorkspaceScope = Scope & { workspaceKey: string; reportDraft: (key: string, count: number) => void; locked: boolean; saveHost?: HTMLElement | null }
const inputClass = 'atlas-field w-full text-right font-mono'

function groupStatus(readOnly: WorldParameters['read_only']) {
  if (readOnly === 'reference' || readOnly === 'published') return undefined
  return readOnly === 'inherited' ? 'parameters.inheritedLabel' : 'parameters.readOnlyLabel'
}

function useParameterEdit({ world, branch }: Scope, revision: string | null, storageKey: string) {
  const client = useQueryClient()
  const [draft, setDraft] = useState(() => readWorkspaceDraft<{ values: Record<string, string>; revision: string }>(storageKey))
  useEffect(() => { writeWorkspaceDraft(storageKey, draft) }, [draft, storageKey])
  const save = useMutation({
    mutationFn: (update: WorldParameterUpdate) => api.saveWorldParameters(world, branch, update),
    onSuccess: updated => {
      client.setQueryData(worldParametersKey(world, branch), updated)
      setDraft(null)
      writeWorkspaceDraft(storageKey, null)
      if (isStaticMode()) void client.invalidateQueries({ queryKey: ['parameterLab', world, branch] })
      void client.invalidateQueries({ queryKey: ['buildGrid', world, branch] })
      void client.invalidateQueries({ queryKey: ['buildPlan', world, branch] })
      void client.invalidateQueries({ queryKey: ['world', world] })
      void client.invalidateQueries({ queryKey: ['systemCatalog', world] })
      void client.invalidateQueries({ queryKey: climateTrialOptionsKey(world) })
      void client.invalidateQueries({ queryKey: climateInputKey(world) })
      void client.invalidateQueries({ queryKey: projectKey(world) })
    },
  })
  const changedElsewhere = (draft !== null && draft.revision !== revision) ||
    (save.error instanceof ApiError && save.error.status === 409 && save.error.message.includes('since')) ||
    (save.error instanceof DOMException && save.error.name === 'InvalidStateError')
  const busy = save.error instanceof ApiError && save.error.status === 409 && save.error.message.includes('already active')
  return {
    draft, revision: draft?.revision ?? revision, save, changedElsewhere, busy,
    change: (field: string, value: string) => {
      if (!revision) return
      save.reset()
      setDraft(previous => ({ values: { ...previous?.values, [field]: value }, revision: previous?.revision ?? revision }))
    },
    reload: () => {
      setDraft(null)
      save.reset()
      void client.invalidateQueries({ queryKey: worldParametersKey(world, branch) })
    },
  }
}

function EditorActions({ editor, locked, details }: {
  editor: ReturnType<typeof useParameterEdit>; locked: boolean; details: ReactNode
}) {
  const { t } = useTranslation('worlds')
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2 empty:hidden">
      {(editor.draft || editor.save.isError) && <button type="button" disabled={locked || editor.save.isPending}
        className="atlas-tool-button atlas-lab-button"
        onClick={editor.reload}>
        {t('parameters.reload')}
      </button>}
      {details}
    </div>
    {editor.changedElsewhere ? <p role="alert" className="text-sm text-amber-200">{t('parameters.conflict')}</p> :
      editor.save.isError ? <p role="alert" className="text-sm text-amber-200">{t(editor.busy ? 'parameters.busy' :
        editor.save.error.message === 'Inconsistent heightmap creation settings' ? 'parameters.yaml.manifest' : 'parameters.error')}</p> :
        editor.save.isSuccess && <p role="status" className="text-sm text-green-200">{t('parameters.saved')}</p>}
  </>
}

function ParameterHeading({ id, title, context, status }: { id: string; title: string; context?: string; status?: string }) {
  return <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
    <h3 id={id} className="text-sm font-semibold">{title}</h3>
    {context && <span className="min-w-0 break-words text-neon-cyan">{context}</span>}
    {status && <span className="rounded-md bg-space-surface px-2 py-0.5 text-xs text-space-muted">{status}</span>}
  </div>
}

function GridEditor({ world, branch, settings, workspaceKey, reportDraft, locked, saveHost }: WorkspaceScope & { settings: WorldParameters }) {
  const { t, i18n } = useTranslation('worlds')
  const formId = useId()
  const storageKey = `dreamulator-world-grid-draft-v1:${workspaceKey}`
  const editor = useParameterEdit({ world, branch }, settings.revision, storageKey)
  const value = editor.draft?.values.cells ?? String(settings.num_cells ?? '')
  const originalFace = settings.truth_face_pixels ?? settings.precision?.terrain_face_pixels ?? settings.precision?.material_face_pixels
  const pixels = Number(editor.draft?.values.pixels ?? originalFace)
  const faceChanged = !!originalFace && pixels !== originalFace
  useEffect(() => { reportDraft('grid', Number(value !== String(settings.num_cells ?? '')) + Number(faceChanged)) },
    [reportDraft, settings.num_cells, value, faceChanged])
  const cells = Number(value)
  const native = settings.material_grid ?? !!settings.precision?.material_face_pixels
  const validCells = (count: number) => (!native || cubeGrids.some(grid => grid.cells === count)) && Number.isSafeInteger(count) && count >= settings.min_cells && count <= settings.max_cells &&
    !precisionError(settings.precision, count, isStaticMode())
  const imported = settings.imported || settings.precision?.mode === 'imported'
  const valid = value.trim() !== '' && validCells(cells) && (!originalFace || ((!faceChanged || gridRules.terrainFaces.includes(pixels)) &&
    (!isStaticMode() || pixels <= gridRules.browserMaxTerrainFace)))
  const changed = faceChanged || (value !== String(settings.num_cells ?? '') && (value.trim() === '' || cells !== settings.num_cells))
  const canSave = !locked && valid && !editor.changedElsewhere && changed && !editor.save.isPending
  useReportParameterDraft('terrain', changed && editor.revision ? {
    kind: 'grid', storageKey, revision: editor.revision, valid: valid && !editor.changedElsewhere && !settings.read_only,
    changes: [{ key: 'num_cells', label: t('parameters.grid'), before: settings.num_cells,
      after: value.trim() && Number.isFinite(cells) ? cells : null },
      ...(faceChanged ? [{ key: 'truth_face_pixels', label: t('parameters.precision.terrainFace'), before: originalFace, after: pixels }] : [])],
  } : null)
  const format = (count: number) => count.toLocaleString(i18n.resolvedLanguage)
  const title = t('parameters.groups.terrain')
  const id = 'world-grid-cells'
  const label = t('parameters.grid')
  const status = groupStatus(settings.read_only)
  const help = t('parameters.help')
  const restriction = status && (settings.read_only || !settings.revision)
    ? t(`parameters.readOnly.${settings.read_only ?? 'unavailable'}`) : undefined
  const details = settings.source && <ParameterSource group={title} source={settings.source}
    locked={locked || editor.changedElsewhere || editor.save.isPending} revision={settings.revision}
    fields={settings.grid_path && settings.num_cells !== null ? [{ id: 'cells', label, path: settings.grid_path,
      value: value.trim() && Number.isFinite(cells) ? cells : null, valid: validCells,
      editable: Boolean(!settings.read_only && settings.revision) }] : []}
    impact={t('parameters.yaml.gridImpact')} apply={changes => editor.change('cells', String(changes.cells))} />

  if (settings.read_only || !settings.revision) return (
    <section aria-labelledby="world-grid-title" className="space-y-2">
      <ParameterHeading id="world-grid-title" title={title} status={status && t(status)} />
      {settings.num_cells === null
        ? <p className="text-sm text-gray-300">{restriction ?? t('parameters.noGridValue')}</p>
        : <div className="atlas-parameter-group">
          <ParameterRow id={id} label={label} help={help} restriction={restriction}
            value={format(settings.num_cells)} unit={t('parameters.cellsUnit')} />
        </div>}
      {details}
    </section>
  )

  return (
    <form id={formId} aria-labelledby="world-grid-title" className="space-y-2" onSubmit={event => {
      event.preventDefault()
      if (canSave && editor.revision) {
        editor.save.mutate({ num_cells: cells, revision: editor.revision, ...(faceChanged && { truth_face_pixels: pixels }) })
      }
    }}>
      <WorkspaceSaveButton host={saveHost} form={formId} busy={editor.save.isPending} enabled={canSave} />
      <ParameterHeading id="world-grid-title" title={title} />
      <div className="atlas-parameter-group atlas-grid-settings">
        <label className="atlas-parameter-row">
          <span className="shrink-0">{t('parameters.quality')}</span>
          <GridPresetSelect native={native} value={value} disabled={locked || editor.save.isPending}
            onChange={next => editor.change('cells', next)} className="atlas-field w-full" />
        </label>
        {!native && !cubeGrids.some(grid => grid.cells === cells) && <ParameterRow id={id} label={label} help={help} modified={changed}
          hint={t('parameters.range', { min: format(settings.min_cells), max: format(settings.max_cells) })}>
          <input id={id} type="number" required step={1} min={settings.min_cells} max={settings.max_cells}
            value={value} disabled={locked || editor.save.isPending} aria-describedby={`${id}-hint ${id}-help`}
            aria-invalid={editor.draft !== null && !valid}
            data-parameter-modified={changed || undefined}
            onChange={event => editor.change('cells', event.target.value)} className={inputClass} />
        </ParameterRow>}
        {originalFace && <TerrainFaceSelect imported={imported} pixels={pixels} disabled={locked || editor.save.isPending}
          onChange={next => editor.change('pixels', String(next))} />}
        <PrecisionHint native={native} cells={cells} pixels={pixels} profile={settings.precision} imported={settings.imported} />
      </div>
      {editor.draft !== null && value.trim() === '' && <p role="alert" className="text-sm text-amber-200">
        {t('parameters.emptyValue')}
      </p>}
      <EditorActions editor={editor} locked={locked} details={details} />
    </form>
  )
}

export default function WorldParametersPanel({ world, branch, workspaceKey, reportDraft, locked, saveHost }: WorkspaceScope) {
  const { t } = useTranslation('worlds')
  const query = useQuery({ queryKey: worldParametersKey(world, branch),
    queryFn: () => api.getWorldParameters(world, branch), retry: false })
  const settings = query.data
  const readOnly = settings?.read_only
  return (
    <section data-tutorial-anchor="parameterFields" className="space-y-3 text-sm">
      {(readOnly === 'reference' || readOnly === 'published') &&
        <ParameterNote icon="lock">{t(`parameters.readOnly.${readOnly}`)}</ParameterNote>}
      {query.isPending ? <p role="status" className="text-sm text-gray-300">{t('status.loading')}</p> :
        query.isError ? <p role="alert" className="text-sm text-amber-200">{t('parameters.loadError')}</p> :
          <div className="max-w-2xl space-y-3">
            <GridEditor world={world} branch={branch} settings={query.data} workspaceKey={workspaceKey} reportDraft={reportDraft} locked={locked} saveHost={saveHost} />
            {settings?.revision && !readOnly && <ParameterNote icon="layers">
              {t(isStaticMode() ? 'parameters.browser' : 'parameters.intro')}
            </ParameterNote>}
          </div>}
    </section>
  )
}
