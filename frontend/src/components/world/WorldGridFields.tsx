import useIsDesktop from '../../hooks/useIsDesktop'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import type { TerrainPrecision } from '../../api/worldParameters'
import { creationRules, gridRules, isCreationSeed, materialCells, materialGrids, precisionError, validCells } from '../../projects/worldCreation'

type GridProps = {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  native?: boolean
  className: string
}

export function GridPresetSelect({ value, onChange, disabled, className, native }: GridProps) {
  const { t, i18n } = useTranslation('worlds')
  if (native) return <select className={className} aria-label={t('parameters.quality')} disabled={disabled}
    value={value} onChange={event => onChange(event.target.value)}>
    {materialGrids.map(({ key, face, cells }) => <option value={cells} key={key}>
      {t(`parameters.cubePresets.${key}`, { face })}
    </option>)}
  </select>
  const { standard, draft } = gridRules.presets
  const selected = Number(value) === draft || Number(value) === standard ? String(Number(value)) : 'custom'
  return <select className={className} aria-label={t('parameters.quality')} disabled={disabled}
    value={selected} onChange={event => onChange(event.target.value === 'custom' ? '' : event.target.value)}>
    <option value={standard}>{t('parameters.gridPresets.standard', { cells: standard.toLocaleString(i18n.language) })}</option>
    <option value={draft}>{t('parameters.gridPresets.draft', { cells: draft.toLocaleString(i18n.language) })}</option>
    <option value="custom">{t('parameters.gridPresets.custom')}</option>
  </select>
}

function MobileGridHint({ cells, native }: { cells: number; native: boolean }) {
  const { t, i18n } = useTranslation('worlds')
  const desktop = useIsDesktop()
  if (desktop || !isStaticMode()) return null
  const recommended = native ? materialCells('draft') : gridRules.presets.draft
  return <p className={cells > recommended ? 'text-sm text-amber-200' : 'text-sm text-space-muted'}>
    {t(cells > recommended ? 'browserBuild.mobileRisk' : 'browserBuild.mobileHelp',
      { count: recommended, cells: recommended.toLocaleString(i18n.language) })}
  </p>
}

export function PrecisionHint({ cells, profile, imported, native = !!profile?.material_face_pixels }: {
  native?: boolean
  cells: number; profile?: TerrainPrecision | null; imported?: boolean
}) {
  const { t, i18n } = useTranslation('worlds')
  if (!validCells(cells, native) || profile?.mode === 'fixed') return null
  const browser = isStaticMode()
  const error = precisionError(profile, cells, browser)
  if (error) return <p role="alert" className="text-sm text-amber-200">{t('parameters.precision.invalid', { error })}</p>
  let message
  if (imported || profile?.mode === 'imported') message = t('parameters.precision.imported')
  else if (browser && native) message = t('parameters.precision.browserCube', { cells: cells.toLocaleString(i18n.language) })
  else if (browser) message = t('parameters.precision.browser', { max: gridRules.max.toLocaleString(i18n.language) })
  else if (!profile) return null
  else if (native) message = t('parameters.precision.cube', { pixels: profile.material_face_pixels, cells: cells.toLocaleString(i18n.language) })
  else if (profile.truth_min_cells !== null && cells >= profile.truth_min_cells) {
    message = t('parameters.precision.truth', { width: profile.truth_width, height: profile.truth_height })
  } else {
    message = t('parameters.precision.exchange', { width: profile.exchange_width, height: profile.exchange_height })
  }
  return <><p className="text-sm text-gray-400" aria-live="polite">{message}</p><MobileGridHint cells={cells} native={native} /></>
}

export function CreationGridFields({ value, onChange, className, seed, setSeed, profile, imported }: GridProps & {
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
    {!native && <><label className="flex min-w-0 flex-col gap-1 text-gray-200">{t('parameters.grid')}
      <input type="number" className={className} required min={gridRules.min} max={gridRules.max} step={1}
        aria-invalid={!validCells(cells)} value={value} onChange={event => onChange(event.target.value)} />
    </label>
    <p role={validCells(cells) ? undefined : 'alert'} className={validCells(cells) ? 'text-xs text-gray-400' : 'text-red-300'}>
      {t('parameters.range', bounds)}
    </p></>}
    <PrecisionHint profile={profile} cells={cells} imported={imported} />
  </div>
}
