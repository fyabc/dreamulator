import useIsDesktop from '../../hooks/useIsDesktop'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import type { TerrainPrecision } from '../../api/worldParameters'
import { creationRules, gridRules, isCreationSeed, cubeCells, cubeGrids, simulationCells, precisionError, validCells } from '../../projects/worldCreation'

type GridProps = {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  native?: boolean
  className: string
}

export function GridPresetSelect({ value, onChange, disabled, className, native }: GridProps) {
  const { t } = useTranslation('worlds')
  const preset = cubeGrids.some(grid => grid.cells === Number(value))
  return <select className={className} aria-label={t('parameters.quality')} disabled={disabled}
    value={preset ? value : 'custom'} onChange={event => onChange(event.target.value === 'custom' ? '' : event.target.value)}>
    {cubeGrids.map(({ key, face, cells }) => <option value={cells} key={key}>
      {t(`parameters.cubePresets.${key}`, { face })}
    </option>)}
    {!native && <option value="custom">{t('parameters.gridPresets.custom')}</option>}
  </select>
}

function MobileGridHint({ cells }: { cells: number }) {
  const { t, i18n } = useTranslation('worlds')
  const desktop = useIsDesktop()
  if (desktop || !isStaticMode()) return null
  const recommended = cubeCells('draft')
  return <p className={cells > recommended ? 'text-sm text-amber-200' : 'text-sm text-space-muted'}>
    {t(cells > recommended ? 'browserBuild.mobileRisk' : 'browserBuild.mobileHelp',
      { count: recommended, cells: recommended.toLocaleString(i18n.language) })}
  </p>
}

export function TerrainFaceSelect({ pixels, onChange, disabled, imported }: {
  pixels: number; onChange: (pixels: number) => void; disabled?: boolean; imported?: boolean
}) {
  const { t } = useTranslation('worlds')
  const max = isStaticMode() ? gridRules.browserMaxTerrainFace : Infinity
  return <label className="flex flex-col gap-1 text-sm text-gray-200">
    {t(imported ? 'parameters.precision.waterFace' : 'parameters.precision.terrainFace')}
    <select className="atlas-field w-full" value={pixels} disabled={disabled}
      onChange={event => onChange(Number(event.target.value))}>
      {!gridRules.terrainFaces.includes(pixels) && <option disabled value={pixels}>{pixels} × {pixels}</option>}
      {gridRules.terrainFaces.map(size => <option key={size} value={size} disabled={size > max}>
        {size} × {size}{size > max ? t('parameters.precision.localOnly') : ''}
      </option>)}
    </select>
  </label>
}

export function PrecisionHint({ cells, profile, imported, native = !!profile?.material_face_pixels, pixels = profile?.material_face_pixels }: {
  native?: boolean
  pixels?: number | null
  cells: number; profile?: TerrainPrecision | null; imported?: boolean
}) {
  const { t, i18n } = useTranslation('worlds')
  if (!validCells(cells, native) || profile?.mode === 'fixed') return null
  cells = simulationCells(cells)
  const browser = isStaticMode()
  const error = precisionError(profile, cells, browser)
  if (error) return <p role="alert" className="text-sm text-amber-200">{t('parameters.precision.invalid', { error })}</p>
  let message
  if (browser && pixels && pixels > gridRules.browserMaxTerrainFace) {
    return <p role="alert" className="text-sm text-amber-200">{t('parameters.precision.terrainLimit', { pixels, max: gridRules.browserMaxTerrainFace })}</p>
  }
  if (imported || profile?.mode === 'imported') message = t('parameters.precision.imported')
  else if (browser && pixels) message = t('parameters.precision.browserCube', { cells: cells.toLocaleString(i18n.language), pixels })
  else if (browser) message = t('parameters.precision.browser', { max: gridRules.max.toLocaleString(i18n.language) })
  else if (!profile) return null
  else if (pixels) message = t('parameters.precision.cube', { pixels, cells: cells.toLocaleString(i18n.language) })
  else if (profile.truth_min_cells !== null && cells >= profile.truth_min_cells) {
    message = t('parameters.precision.truth', { width: profile.truth_width, height: profile.truth_height })
  } else {
    message = t('parameters.precision.exchange', { width: profile.exchange_width, height: profile.exchange_height })
  }
  return <><p className="text-sm text-gray-400" aria-live="polite">{!native && t('parameters.cubeSize', { face: Math.sqrt(cells / 6), cells: cells.toLocaleString(i18n.language) })} {message}</p><MobileGridHint cells={cells} /></>
}

export function CreationGridFields({ value, onChange, className, seed, setSeed, profile, imported, pixels, setPixels }: GridProps & {
  pixels?: number; setPixels?: (value: number) => void
  seed: number; setSeed: (value: number) => void; profile?: TerrainPrecision; imported: boolean
}) {
  const { t, i18n } = useTranslation('worlds')
  const id = useId()
  const cells = Number(value)
  const native = !!profile?.material_face_pixels
  const bounds = { min: gridRules.min.toLocaleString(i18n.language), max: gridRules.max.toLocaleString(i18n.language) }
  return <div className="min-w-0 space-y-2 text-sm">
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="min-w-0 space-y-1">
        <label className="flex flex-col gap-1 text-gray-200">{t('creation.starter.seed')}
          <input className={className} type="number" min={creationRules.seedMin} max={creationRules.seedMax} step={1}
            required aria-describedby={id} value={Number.isFinite(seed) ? seed : ''}
            onChange={event => setSeed(event.currentTarget.valueAsNumber)} />
        </label>
        <p id={id} className="text-xs text-gray-400">{t('creation.starter.seedHelp')}</p>
        {!isCreationSeed(seed) && <p role="alert" className="text-red-300">
          {t('creation.starter.seedError', { min: creationRules.seedMin, max: creationRules.seedMax })}
        </p>}
      </div>
      <label className="flex min-w-0 flex-col gap-1 text-gray-200">{t('parameters.quality')}
        <GridPresetSelect native={native} className={className} value={value} onChange={onChange} />
      </label>
    </div>
    {!native && !cubeGrids.some(grid => grid.cells === cells) && <><label className="flex min-w-0 flex-col gap-1 text-gray-200">{t('parameters.grid')}
      <input type="number" className={className} required min={gridRules.min} max={gridRules.max} step={1}
        aria-invalid={!validCells(cells)} value={value} onChange={event => onChange(event.target.value)} />
    </label>
    <p role={validCells(cells) ? undefined : 'alert'} className={validCells(cells) ? 'text-xs text-gray-400' : 'text-red-300'}>
      {t('parameters.range', bounds)}
    </p></>}
    {pixels && setPixels && <TerrainFaceSelect imported={imported} pixels={pixels} onChange={setPixels} />}
    <PrecisionHint profile={profile} cells={cells} imported={imported} pixels={pixels} />
  </div>
}
