import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import useIsDesktop from '../hooks/useIsDesktop'
import { initialGrid, missingWorldFeatures } from '../projects/browserBuildSupport'
import BuildCompatibility from '../components/world/BuildCompatibility'
import { api, ApiError } from '../api/client'
import { isStaticMode } from '../api/mode'
import '../components/world/worldPages.css'
import WorldStorageNotice from '../components/world/WorldStorageNotice'
import AtlasIcon from '../components/AtlasIcon'
import { folderPicker } from '../projects/projectDirectory'
import DirectoryTransfer from '../components/world/DirectoryTransfer'
import CreationConfig from '../components/world/CreationConfig'
import CreationChoices from '../components/world/CreationChoices'
import CreationPlanetFields from '../components/world/CreationPlanetFields'
import { creationChanges, creationFields, heightmapDefaults, rotation, tilt, type ParameterDraft } from '../projects/creationParameters'
import StarterTemplatePicker from '../components/StarterTemplatePicker'
import { useStarterTemplates } from '../projects/useStarterTemplates'
import ElevationAdvice from '../components/import/ElevationAdvice'
import CreationRaster from '../components/map/CreationRaster'
import { EARTH_PARAMS } from '../playground/temperatureDraft'
import { CreationGridFields } from '../components/world/WorldGridFields'
import { MapImageError } from '../viewers/packs/elevationRaster'
import { isBinaryOutline, outlineRaster, prepareOutline, exportHeightmapWorld, heightmapDiagnostics, isHeightmapMapping, isHeightmapParams,
  rangeMapping, readHeightmapInput, thresholdSeaLevel, type HeightmapInput,
  type HeightmapMapping } from '../projects/heightmapWorld'
import { namingStyles, type NamingStyle, creationRules, isCreationSeed, isCreationTitle, isCreationWorldId, randomSeed,
  defaultHeightmapCells, heightmapWaterFace, simulationCells, cubeCells, precisionError, suggestCreationId, trimTitle, validCells } from '../projects/worldCreation'
import { projectIds, projectsKey, storageIssue, worldOverviewPath } from '../projects/projectStore'
import sampleUrl from '../tutorial/bay-height.png'
import outlineUrl from '../tutorial/bay-outline.png'
import thumbnailUrl from '../tutorial/bay-preview.webp'
import { hasSampleScale, sampleFile, sampleHash, sampleScale } from '../tutorial/terrainSample'
import { tutorialMilestone, useWorkflowTutorial } from '../tutorial/tutorialProgress'

const field = 'atlas-field w-full'
const action = 'atlas-tool-button'
const saveAction = 'atlas-primary'
const importFields = ['elevMinM', 'elevMaxM', 'seaLevelM'] as const

export default function NewWorldPage() {
  const { t } = useTranslation('worlds')
  const [search] = useSearchParams()
  const missing = missingWorldFeatures(false)
  const needsBrowserStorage = isStaticMode() || search.get('start') !== 'template'
  if (needsBrowserStorage && missing.length && search.has('start')) return <section className="world-page space-y-4">
    <h1 className="atlas-page-title">{t('action.newWorld')}</h1>
    <BuildCompatibility missing={missing} />
    <Link className="atlas-tool-button" to="/worlds">{t('title.list')}</Link>
  </section>
  return <WorldForm />
}

function WorldForm() {
  const { t } = useTranslation('worlds')
  const [search] = useSearchParams()
  const start = search.get('start')
  const selected = start === 'heightmap'
  const tutorial = useWorkflowTutorial(state => state.progress?.step === 'source')
  const { t: guide } = useTranslation('tutorial')
  const starter = start === 'template'
  const templates = useStarterTemplates(starter)
  const [configDraft, setConfigDraft] = useState<string>()
  const [name, setName] = useState('')
  const desktop = useIsDesktop()
  // Rotating the device must not reset a draft or silently change its resolution.
  const [smallDevice] = useState(() => !desktop)
  const mobileDefaults = isStaticMode() && smallDevice
  const [fallbackId] = useState(() => `world-${randomSeed().toString(16).padStart(8, '0')}`)
  const [idOverride, setIdOverride] = useState<string>()
  const id = idOverride ?? suggestCreationId(name, fallbackId)
  const [level, setLevel] = useState<1 | 2>(1)
  const [naming, setNaming] = useState<NamingStyle>('regional')
  const [seed, setSeed] = useState(randomSeed)
  const [pixels, setPixels] = useState(() => isStaticMode() ? creationRules.grid.terrainFaces[0] : Math.max(...creationRules.grid.terrainFaces))
  const [gridEdits, setGridEdits] = useState<Record<string, string>>({})
  const gridKey = starter ? 'template/' + templates.selected?.id : 'heightmap'
  const native = starter && templates.algorithm === 'material'
    && !!templates.selected?.precision?.material_face_pixels
  const precisionKey = native ? gridKey + '/cube' : gridKey
  const defaultCells = native ? cubeCells(smallDevice ? 'draft' : 'standard')
    : initialGrid(starter ? simulationCells(templates.selected?.num_nodes ?? cubeCells('standard')) : defaultHeightmapCells, mobileDefaults)
  const grid = gridEdits[precisionKey] ?? String(defaultCells ?? '')
  const cells = Number(grid)
  const profile = starter ? templates.selected?.precision : undefined
  const terrainFace = profile?.terrain_face_pixels || profile?.material_face_pixels
  const precision = profile?.material_face_pixels && !native
    ? { ...profile, material_face_pixels: null } : profile
  const [planetEdits, setPlanetEdits] = useState<Record<string, ParameterDraft>>({})
  const defaults = starter ? templates.selected?.parameter_defaults ?? {} : heightmapDefaults
  const fields = creationFields(defaults, !starter, templates.selected?.co2_budget)
  const draft = planetEdits[gridKey] ?? {}
  const changes = creationChanges(fields, defaults, draft)
  const planetFields = <CreationPlanetFields fields={fields} draft={draft} defaults={defaults}
    presets={starter ? templates.selected?.presets : undefined}
    change={next => setPlanetEdits(previous => ({ ...previous, [gridKey]: next }))} />
  const [params, setParams] = useState(EARTH_PARAMS)
  const [input, setInput] = useState<HeightmapInput>()
  const [waterFace, setWaterFace] = useState<number>()
  const automaticWater = input && validCells(cells) ? heightmapWaterFace(input.raster.width, input.raster.height, cells) : undefined
  const waterPixels = waterFace ?? automaticWater
  const [showSampleMapping, setShowSampleMapping] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const [mappingMode, setMappingMode] = useState<'range' | 'threshold' | 'outline'>('range')
  const [darkLand, setDarkLand] = useState(false)
  const [landM, setLandM] = useState(100)
  const [threshold, setThreshold] = useState<Extract<HeightmapMapping, { mode: 'threshold' }>>(() => ({
    mode: 'threshold', sea_level: 0, max_m: EARTH_PARAMS.elevMaxM, seafloor_m: -3800, curve: 'linear', gamma: 1 }))
  const [showAdvanced, setShowAdvanced] = useState(false)
  const query = useQueryClient()
  const storage = useQuery({ queryKey: ['project-ids'], queryFn: projectIds, enabled: isStaticMode(), retry: false })
  const navigate = useNavigate()
  const select = useMutation({ mutationFn: async (file: File | 'earth' | 'sample') => {
    if (file === 'sample') {
      const response = await fetch(sampleUrl)
      if (!response.ok) throw new Error('Tutorial sample unavailable')
      const loaded = await readHeightmapInput(await response.blob(), sampleFile)
      if (loaded.sha256 !== sampleHash) throw new Error('Invalid tutorial heightmap')
      return { loaded }
    }
    if (file !== 'earth') return { loaded: await readHeightmapInput(file, file.name) }
    const [elevation, meta] = await Promise.all([
      api.getElevationBlob('earth', 'planet_earth'), api.getMapMeta('earth', 'planet_earth'),
    ])
    const loaded = await readHeightmapInput(elevation, 'earth-etopo1.png')
    if (meta.projection !== 'equirectangular' || loaded.raster.width !== meta.width || loaded.raster.height !== meta.height ||
      ![meta.sea_level_m, meta.elevation_min_m, meta.elevation_max_m].every(Number.isFinite) ||
      !(meta.elevation_min_m < meta.elevation_max_m)) throw new Error('Invalid sample heightmap metadata')
    return { loaded, mapping: { elevMinM: meta.elevation_min_m, elevMaxM: meta.elevation_max_m, seaLevelM: meta.sea_level_m } }
  }, onMutate: () => {
    setInput(undefined)
    setReviewed(false)
    setShowSampleMapping(false)
    save.reset()
  }, onSuccess: ({ loaded, mapping }, choice) => {
    if (choice === 'sample') {
      setGridEdits(previous => previous.heightmap ? previous : { ...previous, heightmap: String(cubeCells('draft')) })
    }
    setMappingMode(!mapping && isBinaryOutline(loaded) ? 'outline' : 'range')
    setDarkLand(false)
    setParams({ ...EARTH_PARAMS, ...(loaded.sha256 === sampleHash ? sampleScale : mapping) })
    setInput(loaded)
    setWaterFace(undefined)
    setThreshold(previous => ({ ...previous, sea_level: thresholdSeaLevel(loaded) }))
  } })
  function starterSettings(title: string) {
    if (!templates.selected || !changes) throw new Error(t('creation.starter.unavailable'))
    return { id, title, naming, civilization_level: level, template: templates.selected.id, seed, num_cells: cells,
      ...(terrainFace && { truth_face_pixels: pixels }),
      ...(templates.algorithm && { plate_algorithm: templates.algorithm }), parameters: changes }
  }
  async function heightmapArchive(title: string) {
    if (!changes) throw new Error(t('creation.planet.invalid'))
    if (!input) throw new Error('No heightmap selected')
    return exportHeightmapWorld({ id, title, naming, civilization_level: level, created: new Date().toISOString(),
      seed, meshCells: simulationCells(cells), waterFacePixels: waterFace, params: { ...(outline ? EARTH_PARAMS : params), tiltDeg: changes[tilt] ?? heightmapDefaults[tilt],
        rotationDays: changes[rotation] ?? heightmapDefaults[rotation] }, mapping,
      heightmap: mask ? await prepareOutline(input, mask, darkLand) : input })
  }
  async function folderProject() {
    const title = trimTitle(name)
    const creationSnapshot = starter
      ? await (await import('../api/staticClient')).prepareStarterArchive(starterSettings(title))
      : await heightmapArchive(title)
    return { id, name: title, updatedAt: Date.now(), layers: [], creationSnapshot,
      ...(starter && { creationKind: 'starter' as const }) }
  }
  const save = useMutation({ mutationFn: async () => {
    const title = trimTitle(name)
    if (starter) return api.saveStarterWorld(starterSettings(title))
    return api.saveHeightmapWorld(id, title, await heightmapArchive(title))
  }, onSuccess: async ({ id: savedId }) => {
    await Promise.all([query.invalidateQueries({ queryKey: projectsKey }), query.invalidateQueries({ queryKey: ['worlds'] })])
    if (selected) tutorialMilestone({ type: 'imported', world: savedId })
    navigate(worldOverviewPath(savedId))
  } })
  const busy = select.isPending || save.isPending
  const paramsValid = isHeightmapParams(params)
  const rangeMap = useMemo(() => rangeMapping(params), [params.elevMinM, params.elevMaxM, params.seaLevelM])
  const outline = mappingMode === 'outline'
  const mask = useMemo(() => outline && input ? outlineRaster(input, darkLand) : undefined, [outline, input, darkLand])
  const preview = useMemo(() => input && mask ? { ...input, raster: mask } : input, [input, mask])
  const mapping = useMemo<HeightmapMapping>(() => {
    if (outline) return { mode: 'range', min_m: threshold.seafloor_m, max_m: landM, sea_level_m: 0 }
    return mappingMode === 'range' ? rangeMap : threshold
  }, [outline, landM, threshold, mappingMode, rangeMap])
  const mappingValid = isHeightmapMapping(mapping) && (!outline || (landM > 0 && threshold.seafloor_m < 0))
  const sample = input?.sha256 === sampleHash
  const calibrated = sample && hasSampleScale(mapping)
  const mappingAdvice = useMemo(() => {
    if (!preview || !mappingValid) return []
    const advice = heightmapDiagnostics(preview, mapping)
    // Unused grayscale levels are intentional in this measured range. Keep actual land/sea warnings.
    if (calibrated) return advice.filter(item => item.code !== 'range_grey_use')
    return outline ? advice.filter(item => item.code === 'range_all_sea' || item.code === 'range_all_land') : advice
  }, [preview, mapping, mappingValid, outline, calibrated])
  const valid = !!(isCreationTitle(name) && isCreationWorldId(id) &&
    changes && isCreationSeed(seed) && validCells(cells, native) && !precisionError(precision, cells, isStaticMode()) &&
    (starter ? templates.selected : input && (outline ? !mappingAdvice.length : paramsValid) && mappingValid &&
      (!isStaticMode() || (waterPixels ?? Infinity) <= creationRules.grid.browserMaxTerrainFace))) && !busy
  const editingConfig = starter && configDraft !== undefined
  const oversized = starter && terrainFace && isStaticMode() && pixels > creationRules.grid.browserMaxTerrainFace
  const ready = valid && !editingConfig && !oversized
  const canSave = ready && !storage.isError
  const thresholdLevels = input ? (input.raster.depth === 8 ? 255 : 65535) : 255
  const changeMode = (next: typeof mappingMode) => {
    if (next === 'threshold' && params.elevMaxM > 0) setThreshold(previous => ({ ...previous, max_m: params.elevMaxM }))
    setMappingMode(next)
  }
  const issue = storageIssue(save.error)
  const conflict = (save.error instanceof ApiError && save.error.status === 409) ||
    (save.error instanceof DOMException && save.error.name === 'ConstraintError')

  const identityFields = <>
    <label data-tutorial-anchor={selected && input ? 'configure' : undefined}
      className="flex min-w-0 flex-col gap-1 text-sm text-gray-200">{t('label.worldName')}
      <input className={field} type="text" required value={name} onFocus={() => setReviewed(true)} onChange={event => setName(event.currentTarget.value)} />
    </label>
    {name && !isCreationTitle(name) && <p role="alert" className="text-sm text-red-300">
      {t('creation.titleError', { max: creationRules.titleMaxLength })}
    </p>}
    <details className="max-w-sm text-sm text-gray-400">
      <summary className="min-h-10 cursor-pointer content-center break-all">{t('creation.id')} · {id}</summary>
      <input className={field} aria-label={t('creation.id')} value={id} onChange={event => setIdOverride(event.currentTarget.value)} />
      <p className="mt-1">{t('creation.idHelp', { max: creationRules.idMaxLength })}</p>
    </details>
    {!isCreationWorldId(id) && <p role="alert" className="text-sm text-red-300">{t('creation.idError')}</p>}
    <label className="flex min-w-0 flex-col gap-1 text-sm text-gray-200">
      {t('creation.naming.label')}
      <select className={field} value={naming} data-testid="settlement-naming"
        onChange={event => setNaming(event.currentTarget.value as NamingStyle)}>
        {namingStyles.map(style => <option key={style} value={style}>{t(`creation.naming.${style}`)}</option>)}
      </select>
    </label>
    <label className="flex min-w-0 flex-col gap-1 text-sm text-gray-200">
      {t('creation.civilizationGrid')}
      <select className={field} value={level} data-testid="civilization-level"
        onChange={event => setLevel(event.currentTarget.value === '2' ? 2 : 1)}>
        <option value="1">{t('creation.gridStandard')}</option>
        <option value="2">{t('creation.gridFine')}</option>
      </select>
      {level === 2 && <span className="text-xs text-amber-200">{t('creation.gridBudget')}</span>}
    </label>
    {defaultCells !== undefined && <CreationGridFields value={grid} className={field}
      pixels={starter ? (terrainFace ? pixels : undefined) : waterPixels} setPixels={starter ? setPixels : setWaterFace}
      onChange={value => setGridEdits(previous => ({ ...previous, [precisionKey]: value }))}
      seed={seed} setSeed={setSeed} profile={precision} imported={!starter} />}
    {!starter && waterFace !== undefined && automaticWater !== undefined && <button type="button"
      className="text-sm text-neon-cyan underline" onClick={() => setWaterFace(undefined)}>
      {t('parameters.precision.autoWater', { pixels: automaticWater })}
    </button>}
  </>

  const saveFooter = <>
    {editingConfig && <p role="status" className="text-sm text-amber-200">{t('config.ready')}</p>}
    {!changes && <p role="alert" className="text-sm text-red-300">{t('creation.planet.invalid')}</p>}
    <p className="max-w-prose text-sm text-gray-400">
      {t(isStaticMode() ? starter ? 'creation.starter.browserSave' : 'creation.browserSave' : 'creation.localSave')}
    </p>
    <div className="flex flex-wrap gap-2">
      <button type="submit" data-tutorial-anchor="saveWorld" disabled={!canSave} className={saveAction}>
        {t(save.isPending ? 'worldData.saving' : 'creation.save')}
      </button>
      {isStaticMode() && <DirectoryTransfer disabled={!ready} create={folderProject} />}
    </div>
    {save.isError && <p role="alert" className="break-words text-sm text-red-300">
      {issue ? t(issue) : save.error instanceof MapImageError ? t(`creation.issue.${save.error.reason}`) : conflict ? t('creation.idConflict') : `${t(starter ? 'creation.starter.saveError' : 'creation.saveError')} ${save.error.message}`}
    </p>}
  </>

  return <section aria-labelledby="new-world-heading" className={`world-page space-y-6 ${!selected && !starter ? 'world-entry' : ''}`}>
    <header className="space-y-2">
      {!busy && <Link to={selected || starter ? '/new-world' : '/worlds'} onClick={() => save.reset()}
        className="inline-flex min-h-10 items-center gap-2 text-sm text-gray-300 hover:text-neon-cyan">
        <AtlasIcon name="back" />{t(selected || starter ? 'creation.changeStart' : 'title.list')}
      </Link>}
      <h1 id="new-world-heading" className="atlas-page-title">{t('action.newWorld')}</h1>
      {!storage.isError && <p className="max-w-2xl text-sm leading-6 text-space-muted">
        {t(starter ? 'creation.starter.steps' : selected ? 'creation.steps' : 'creation.choose')}
      </p>}
    </header>
    {storage.isError && <div className="overview-panel"><WorldStorageNotice query={storage} showWorlds /></div>}
    {!selected && !starter ? (!storage.isError || folderPicker()) && <CreationChoices /> : starter ? <form key="starter" noValidate onSubmit={event => { event.preventDefault(); if (canSave) save.mutate() }} className="world-form space-y-5">
      <fieldset disabled={busy} className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.12fr)] lg:gap-10">
        <legend className="sr-only">{t('creation.fromScratch')}</legend>
        <div className="min-w-0 space-y-4">
          <h2 className="flex min-h-10 items-center text-lg font-semibold">{t('creation.basics')}</h2>
          <StarterTemplatePicker templates={templates} />
          {identityFields}
        </div>
        <div className="min-w-0 border-t border-space-border pt-3 lg:border-s lg:border-t-0 lg:ps-8 lg:pt-0">{planetFields}</div>
      </fieldset>
      <fieldset disabled={busy} className="min-w-0">
        <CreationConfig templates={templates.options} draft={configDraft} setDraft={setConfigDraft}
          current={valid ? starterSettings(trimTitle(name)) : undefined} apply={({ settings, native, draft }) => {
            save.reset()
            templates.select(settings.template)
            templates.setAlgorithm(settings.plate_algorithm)
            setName(settings.title)
            setIdOverride(settings.id)
            setSeed(settings.seed)
            setLevel(settings.civilization_level ?? 1)
            setNaming(settings.naming ?? 'regional')
            if (settings.truth_face_pixels) setPixels(settings.truth_face_pixels)
            const key = 'template/' + settings.template
            setGridEdits(previous => ({ ...previous, [native ? key + '/cube' : key]: String(settings.num_cells) }))
            setPlanetEdits(previous => ({ ...previous, [key]: draft }))
          }} />
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-space-border pt-4">{saveFooter}</div>
    </form> : <form key="heightmap" noValidate onSubmit={event => { event.preventDefault(); if (canSave) save.mutate() }} className="world-form space-y-6">
      <fieldset disabled={busy} className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,22rem)_1fr]">
        <div className="min-w-0 space-y-4">
          <h2 className="text-lg font-semibold">{t('creation.hasHeightmap')}</h2>
          <div data-tutorial-anchor="upload" role="group" aria-labelledby="heightmap-source-label" className="space-y-2">
            <p id="heightmap-source-label" className="text-sm text-gray-200">{t('creation.selectFile')}</p>
            {tutorial && <div className="space-y-2 rounded-lg border border-neon-cyan/30 bg-neon-cyan/5 p-3">
              <button type="button" disabled={busy} className="flex w-full items-center gap-3 text-left text-neon-cyan hover:underline"
                onClick={() => select.mutate('sample')}>
                <img src={thumbnailUrl} width="108" height="54" alt="" className="w-1/3 max-w-[108px] rounded border border-space-border" />
                <span className="min-w-0">
                  <span className="block font-semibold">{guide('sample.use')}</span>
                  <span className="text-xs text-space-muted">{guide('sample.mapping')}</span>
                </span>
              </button>
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
                <a className="atlas-text-action" href={sampleUrl} download={sampleFile}>{guide('sample.save')}</a>
                <a className="atlas-text-action" href={outlineUrl} download="bay-outline.png">{guide('sample.outline')}</a>
              </div>
            </div>}
            <div className="flex flex-wrap gap-2">
              <label className={`${action} cursor-pointer text-sm focus-within:outline focus-within:outline-neon-cyan aria-disabled:cursor-default aria-disabled:opacity-50`} aria-disabled={busy}>
                {t(input ? 'creation.replaceFile' : 'creation.chooseFile')}
                <input type="file" aria-label={t('creation.selectFile')} accept="image/png,image/jpeg,.png,.jpg,.jpeg" className="sr-only"
                onChange={event => {
                  const file = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  if (file) select.mutate(file)
                }} />
              </label>
              <button type="button" onClick={() => select.mutate('earth')} className={`${action} text-sm`}>
                {t('creation.earthSample')}
              </button>
            </div>
          </div>
          <p className="text-sm text-gray-400">{t('creation.fileHelp')}</p>
          {select.isPending && <p role="status" className="text-sm">{t('creation.reading')}</p>}
          {select.isError && <p role="alert" className="text-sm text-red-300">{select.variables === 'sample'
            ? guide('sample.error') : select.variables === 'earth'
            ? t('creation.earthSampleError') : select.error instanceof MapImageError ? t(`creation.issue.${select.error.reason}`) : t('creation.fileError')}</p>}
          {input && <p className="break-all text-sm text-neon-cyan">{input.filename}</p>}
          {input?.converted === 'rgb' && <p role="status" className="text-sm text-space-muted">{t('creation.equalRGB')}</p>}
          {input?.converted === 'jpeg' && <p role="status" className="text-sm text-amber-300">{t('creation.convertedFromJpeg')}</p>}
          {input && <>
            {sample && <div className="space-y-2 text-sm leading-6">
              <p className="text-gray-200">{guide(calibrated ? 'sample.calibrated' : 'sample.edited')}</p>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                <button className="atlas-text-action" type="button" aria-expanded={showSampleMapping}
                  onClick={() => setShowSampleMapping(!showSampleMapping)}>
                  {guide(showSampleMapping ? 'sample.hide' : 'sample.adjust')}
                </button>
                {!calibrated && <button type="button" className="atlas-text-action" onClick={() => {
                  setParams(previous => ({ ...previous, ...sampleScale }))
                  setMappingMode('range')
                }}>{guide('sample.restore')}</button>}
              </div>
            </div>}
            <fieldset className="space-y-1 text-sm text-gray-200" hidden={sample && !showSampleMapping}>
              <legend className="mb-1">{t('creation.mapping')}</legend>
              <label className="flex items-start gap-2">
                <input type="radio" name="mapping-mode" className="mt-1 accent-neon-cyan" checked={outline}
                  onChange={() => changeMode('outline')} />
                <span>{t('creation.outline')}<span className="block text-xs text-space-muted">{t('creation.outlineHelp')}</span></span>
              </label>
              <label className="flex items-start gap-2">
                <input type="radio" name="mapping-mode" className="mt-1 accent-neon-cyan" checked={mappingMode === 'range'}
                  onChange={() => changeMode('range')} />
                <span><span className="block">{t('creation.mappingRange')}</span>
                  <span className="block text-xs text-space-muted">{t('creation.mappingRangeHelp')}</span></span>
              </label>
              <label className="flex items-start gap-2">
                <input type="radio" name="mapping-mode" className="mt-1 accent-neon-cyan" checked={mappingMode === 'threshold'}
                  onChange={() => changeMode('threshold')} />
                <span><span className="block">{t('creation.mappingThreshold')}</span>
                  <span className="block text-xs text-space-muted">{t('creation.mappingThresholdHelp')}</span></span>
              </label>
            </fieldset>
            {mappingValid && (outline && mappingAdvice.length
              ? <p role="alert" className="text-sm text-amber-300">{t('creation.noCoast')}</p>
              : <ElevationAdvice diagnostics={mappingAdvice} />)}
            <div className="space-y-4" hidden={sample && !showSampleMapping}>
              {outline ? <>
                <label className="flex items-center gap-2 text-sm text-neon-cyan">
                  <input type="checkbox" className="accent-neon-cyan" checked={darkLand}
                    onChange={event => setDarkLand(event.currentTarget.checked)} />
                  {t('creation.invert')}
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <MappingField label={t('creation.landM')} value={landM} onChange={setLandM} />
                  <MappingField label={t('creation.seafloorM')} value={threshold.seafloor_m}
                    onChange={value => setThreshold(previous => ({ ...previous, seafloor_m: value }))} />
                </div>
              </> : mappingMode === 'range' ? importFields.map(key => <label key={key} className="flex min-w-0 flex-col gap-1 text-sm text-gray-200">{t(`creation.${key}`)}
                <input className={field} type="number" step="any" value={Number.isFinite(params[key]) ? params[key] : ''}
                  onChange={event => {
                    const value = event.currentTarget.valueAsNumber
                    setParams(previous => ({ ...previous, [key]: value }))
                  }} />
              </label>) : <>
                <MappingField label={t('creation.seaThreshold')} note={t('creation.seaThresholdGrey', { levels: thresholdLevels })}
                  help={t('creation.seaThresholdHelp')} step={1} min={0} max={thresholdLevels - 1}
                  value={Math.round(threshold.sea_level * thresholdLevels)}
                  onChange={grey => setThreshold(previous => ({ ...previous, sea_level: Number.isFinite(grey)
                    ? Math.min(thresholdLevels - 1, Math.max(0, Math.round(grey))) / thresholdLevels : Number.NaN }))} />
                <MappingField label={t('creation.elevMaxM')} help={t('creation.thresholdMaxHelp')} value={threshold.max_m}
                  onChange={value => setThreshold(previous => ({ ...previous, max_m: value }))} />
                <MappingField label={t('creation.seafloorM')} help={t('creation.seafloorHelp')} value={threshold.seafloor_m}
                  onChange={value => setThreshold(previous => ({ ...previous, seafloor_m: value }))} />
                <button type="button" aria-expanded={showAdvanced}
                  className="inline-flex min-h-10 items-center gap-2 self-start rounded border border-space-border bg-space-panel px-3 py-1.5 text-sm text-gray-200 hover:border-neon-cyan hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan"
                  onClick={() => setShowAdvanced(shown => !shown)}>
                  {t('creation.advancedMapping')}
                  <span aria-hidden className="text-xs">{showAdvanced ? '▴' : '▾'}</span>
                </button>
                {showAdvanced && <div className="space-y-2 border-l border-space-border pl-3">
                  <label className="block text-sm text-gray-300" title={t('creation.curveHelp')}>{t('creation.curve')}
                    <select className="ml-2 rounded border border-space-border bg-space-surface px-2 py-0.5 text-sm" value={threshold.curve}
                      title={t('creation.curveHelp')}
                      onChange={event => {
                        // Read the value before the updater runs: React may invoke it after
                        // the synthetic event has been reset (currentTarget becomes null).
                        const curve = event.currentTarget.value === 'gamma' ? 'gamma' : 'linear'
                        setThreshold(previous => ({ ...previous, curve }))
                      }}>
                      <option value="linear">{t('creation.curveLinear')}</option>
                      <option value="gamma">{t('creation.curveGamma')}</option>
                    </select>
                  </label>
                  {threshold.curve === 'gamma' && (
                    <MappingField label={t('creation.gamma')} help={t('creation.gammaHelp')} value={threshold.gamma}
                      onChange={value => setThreshold(previous => ({ ...previous, gamma: value }))} />
                  )}
                </div>}
              </>}
            </div>
            {!mappingValid && <p role="alert" className="text-sm text-red-300">{t(outline ? 'creation.outlineError' : 'creation.mappingError')}</p>}
          </>}
        </div>
        {preview && mappingValid ? <div data-tutorial-anchor={reviewed ? undefined :
          outline ? 'outlinePreview' : calibrated ? 'samplePreview' : 'preview'} className="min-w-0 self-start space-y-3">
          <CreationRaster input={preview} mapping={mapping} />
          {outline && <div className="space-y-1 rounded-lg border border-space-border bg-space-panel px-4 py-3 text-sm leading-6">
            <p className="font-medium text-neon-cyan">{t(darkLand ? 'creation.darkLand' : 'creation.lightLand')}</p>
            <p className="text-space-muted">{t('creation.flatWarning')}</p>
          </div>}
        </div>
          : <div className="world-empty-raster">
            <AtlasIcon name="terrainRefinement" className="size-10 text-neon-cyan" />
            <p>{t('creation.previewEmpty')}</p>
          </div>}
      </fieldset>
      <fieldset disabled={busy} className="min-w-0 border-t border-space-border pt-5">
        <div className="grid min-w-0 gap-6 lg:grid-cols-2">
          <div className="min-w-0 space-y-4">
            <h2 className="flex min-h-10 items-center text-lg font-semibold">{t('creation.basics')}</h2>
            {identityFields}
          </div>
          {planetFields}
          {!outline && !paramsValid && <p role="alert" className="text-sm text-red-300">{t('playground:error.params')}</p>}
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-space-border pt-4">{saveFooter}</div>
      </fieldset>
    </form>}
  </section>
}

/** A numeric threshold-mapping field with the same look as the range fields. */
function MappingField({ label, value, help, note, step, min, max, onChange }: {
  label: string; value: number; help?: string; note?: string; step?: number; min?: number; max?: number
  onChange: (value: number) => void
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-sm text-gray-200">{label}
      <input className={field} type="number" step={step ?? 'any'} min={min} max={max}
        value={Number.isFinite(value) ? value : ''}
        onChange={event => onChange(event.currentTarget.valueAsNumber)} />
      {note && <span className="text-xs text-space-muted">{note}</span>}
      {help && <span className="text-xs text-space-muted">{help}</span>}
    </label>
  )
}
