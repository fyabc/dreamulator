/**
 * LayerSourceSelect — segmented control in the map toolbar that shows which
 * data the active main layer comes from and switches it where the world offers
 * more than one source.
 *
 * Mirrors TimeModeToggle in size and framing; each source category carries its
 * own active accent colour (grid = cyan, authoritative raster = emerald,
 * display render = amber, interpolated smooth = violet).
 */

import { useTranslation } from 'react-i18next'
import type { LayerSourceModel } from '../../hooks/useLayerSource'

const SHELL = 'inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded border border-space-border bg-space-bg p-0.5'
const ITEM = 'inline-flex min-h-8 items-center rounded px-2 text-xs transition-colors lg:min-h-9 lg:px-2.5 lg:text-sm'

function activeTone(id: string, failed: boolean): string {
  if (failed) return 'bg-space-surface font-semibold text-red-300 ring-1 ring-inset ring-red-500/50'
  switch (id) {
    case 'display':
    case '30m':
      return 'bg-space-surface font-semibold text-amber-300 ring-1 ring-inset ring-amber-400/50'
    case '90m':
      return 'bg-space-surface font-semibold text-sky-400 ring-1 ring-inset ring-sky-400/50'
    case 'native':
    case 'truth':
    case 'raster':
    case 'observedRaster':
      return 'bg-space-surface font-semibold text-emerald-300 ring-1 ring-inset ring-emerald-400/40'
    case 'smooth':
      return 'bg-space-surface font-semibold text-violet-300 ring-1 ring-inset ring-violet-400/40'
    default:
      return 'bg-space-surface font-semibold text-neon-cyan ring-1 ring-inset ring-neon-cyan/40'
  }
}

function inactiveTone(id: string): string {
  switch (id) {
    case 'display':
    case '30m':
      return 'text-amber-300/75 hover:bg-space-surface hover:text-amber-300'
    case '90m':
      return 'text-sky-400/75 hover:bg-space-surface hover:text-sky-400'
    case 'native':
    case 'truth':
    case 'raster':
    case 'observedRaster':
      return 'text-emerald-300/70 hover:bg-space-surface hover:text-emerald-300'
    case 'smooth':
      return 'text-violet-300/70 hover:bg-space-surface hover:text-violet-300'
    default:
      return 'text-neon-cyan/70 hover:bg-space-surface hover:text-neon-cyan'
  }
}

export default function LayerSourceSelect({ model }: { model: LayerSourceModel | null }) {
  const { t } = useTranslation('map')
  if (!model || !model.options.length) return null

  const statusHint = (id: string, fallback: string) => {
    if (id !== model.value) return fallback
    if (model.failed) return model.failureHint ?? (model.kind === 'observed' ? t('source.hintObservedFailed') : t('source.hintTruthFailed'))
    if (model.pending) return t('source.loading')
    return fallback
  }

  if (model.options.length < 2 && !model.failed) {
    const only = model.options[0]
    const hint = statusHint(only.id, only.hint)
    return (
      <div data-layer-source={model.value} data-tutorial-anchor="tierSwitch" role="group" aria-label={t('source.label')} title={hint} className={SHELL}>
        <span title={hint} className={`${ITEM} ${activeTone(only.id, model.failed)}`}>
          {only.label}
        </span>
      </div>
    )
  }

  return (
    <div data-layer-source={model.value} data-tutorial-anchor="tierSwitch" role="group" aria-label={t('source.label')} className={SHELL}>
      {model.options.map(option => {
        const active = option.id === model.value
        const disabled = Boolean(option.disabled) && !active
        const pulse = active && model.pending ? ' animate-pulse' : ''
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={active}
            aria-disabled={disabled || undefined}
            title={statusHint(option.id, option.hint)}
            onClick={() => { if ((!active || model.failed) && !disabled) model.onChange(option.id) }}
            className={`${ITEM} focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-neon-cyan ${
              disabled
                ? 'cursor-not-allowed text-gray-500 opacity-50'
                : active
                  ? activeTone(option.id, model.failed)
                  : inactiveTone(option.id)
            }${pulse}`}
          >
            {option.label}
            {active && model.pending && (
              <span
                className="ml-1.5 inline-block size-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                aria-hidden="true"
              />
            )}
          </button>
        )
      })}
    </div>
  )
}
