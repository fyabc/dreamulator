import type { CSSProperties, KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ParameterRow } from './ParameterFields'
import { adjustment, nudge, sliderPosition, sliderValue, spinMinimum, type ParameterScale } from './parameterScale'

interface Props {
  id: string
  label: string
  help: string
  effect?: string
  scale: ParameterScale
  unit: string
  value: number
  modified: boolean
  change: (next: number) => void
}

/** Precise input and coarse drag share a value. Never snap typed values to slider ticks. */
export function ParameterSlider({ id, label, help, effect, scale, unit, value, modified, change }: Props) {
  const { t } = useTranslation('worlds')
  const valid = Number.isFinite(value)
  const position = valid ? sliderPosition(scale, value) : 0
  const step = adjustment(scale, value)
  const [low, high] = scale.range
  const hint = t('parameters.sliderHelp', { low, high, unit, step })
  function adjust(event: KeyboardEvent<HTMLInputElement>) {
    const slider = event.currentTarget.type === 'range'
    const up = event.key === 'ArrowUp' || (slider && event.key === 'ArrowRight')
    const down = event.key === 'ArrowDown' || (slider && event.key === 'ArrowLeft')
    if ((!up && !down) || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    if (valid) change(nudge(scale, value, (up ? 1 : -1) * (event.shiftKey ? 10 : 1)))
  }
  return <div className="atlas-parameter-slider">
    <ParameterRow id={id} label={label} help={help} effect={effect} restriction={hint} unit={unit} modified={modified}>
      <input type="number" id={id} className="atlas-field w-full text-right font-mono" title={hint}
        aria-describedby={id + '-help'} min={spinMinimum(scale, value)} max={scale.max} step={step}
        value={valid ? value : ''} onKeyDown={adjust} onChange={e => change(e.target.valueAsNumber)} />
    </ParameterRow>
    <input type="range" aria-label={label} aria-describedby={id + '-help'} aria-valuetext={valid ? value + ' ' + unit : undefined}
      min={0} max={1} step="any" value={position}
      style={{ '--parameter-progress': position * 100 + '%' } as CSSProperties}
      className="block h-7 w-full cursor-pointer accent-neon-cyan disabled:cursor-default md:h-5"
      title={hint} onKeyDown={adjust} onChange={e => change(sliderValue(scale, e.target.valueAsNumber))} />
  </div>
}
