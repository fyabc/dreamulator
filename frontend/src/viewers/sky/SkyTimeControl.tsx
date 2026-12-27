/** SkyTimeControl — the bottom-bar time control, one row: instant readout +
 *  clock + typed input + unit toggle on the left, play + log-scale speed
 *  slider (with decade ticks, in observer solar days per second — the dial's
 *  own unit, so speed and clock visibly agree) on the right. */

import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { ReferenceEpoch } from '../../api/catalogAdapter'
import AtlasIcon from '../../components/AtlasIcon'
import { dayClock, dayReadout, julianEpochReadout } from './timeFormat'
import type { SkyTimeState } from './useSkyTime'

export interface SkyTimeControlProps {
  time: SkyTimeState
  solarDayDays: number | null
  referenceEpoch?: ReferenceEpoch
}

const SPEED_MIN = 0.01
const SPEED_MAX = 10
/** log10 range of the speed slider. */
const LOG_MIN = -2
const LOG_MAX = 1
const SPEED_TICKS = [0.01, 0.1, 1, 10]

export default function SkyTimeControl({ time, solarDayDays, referenceEpoch, detailsBelow, panel }: SkyTimeControlProps & { detailsBelow?: boolean; panel?: boolean }) {
  const { t } = useTranslation('sky')
  const hasSolar = solarDayDays != null && solarDayDays > 0
  const [unit, setUnit] = useState<'solar' | 'earth'>('solar')
  const activeUnit = hasSolar ? unit : 'earth'
  const dayLen = activeUnit === 'solar' && hasSolar ? solarDayDays : 1

  const readout = dayReadout(time.atLive / dayLen, 1)
  const clock = dayClock(time.atLive / dayLen, 1)
  const epochDate = referenceEpoch?.julian_date ? julianEpochReadout(referenceEpoch.julian_date) : null

  // Local editing buffer for the typed input: commits on Enter/blur.
  const [editDays, setEditDays] = useState<string | null>(null)
  const commitEdit = () => {
    if (editDays === null) return
    const value = Number(editDays) * dayLen
    if (editDays.trim() && Number.isFinite(value)) time.setAt(value)
    setEditDays(null)
  }

  const speed = time.playSpeedSolarDaysPerSec
  const speedSlider = Math.log10(Math.min(SPEED_MAX, Math.max(SPEED_MIN, speed)))

  const details = referenceEpoch && (
    <details className="font-sans text-sm text-slate-200" title="">
      <summary className="cursor-pointer whitespace-nowrap rounded px-1.5 py-2 hover:text-white focus-visible:outline focus-visible:outline-neon-cyan">
        {t('time.epochDetails')}
      </summary>
      <div className={`absolute inset-x-0 z-20 rounded-lg border border-space-border bg-space-panel p-3 sm:right-auto sm:w-80 ${detailsBelow ? 'top-full mt-2' : 'bottom-full mb-2'}`}>
        <p className="font-medium text-slate-100">{t('time.referenceEpoch', { epoch: referenceEpoch.label })}</p>
        {epochDate && (
          <p className="mt-1 tabular-nums">
            {epochDate.calendar && <span className="block">{epochDate.calendar}</span>}
            <span>{epochDate.julianDate}</span>
          </p>
        )}
        <p className="mt-1.5 leading-relaxed">{t('time.epochExplanation')}</p>
      </div>
    </details>
  )

  return (
    <div className="sky-time relative flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm text-slate-200">
      {/* Left: instant readout + clock + typed input + unit toggle */}
      <div className="sky-time-instant flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono tabular-nums" title={t('time.epochHint')}>
        {panel ? <>
          <div className="sky-time-clock">
            <span>{t('time.epochClock')}</span>
            <strong>{clock}</strong>
          </div>
          <span className="font-sans">{t('time.epochDays')}</span>
        </> : <>
          <span className="whitespace-nowrap">
            {t('time.epochDays')} {readout.day}
            {t('time.day')} + {readout.fraction.toFixed(2)}
          </span>
          {clock !== null && <span className="text-slate-300">{clock}</span>}
        </>}
        <input
          type="number"
          step={0.01}
          value={editDays ?? (time.atLive / dayLen).toFixed(2)}
          onChange={(e) => setEditDays(e.target.value)}
          onBlur={commitEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape' && editDays !== null) {
              e.preventDefault()
              setEditDays(null)
            }
          }}
          className="min-h-8 w-20 rounded border border-space-border bg-space-surface px-1.5 text-right text-sm text-slate-100"
          aria-label={t('time.epochDays')}
          title={t('time.inputHint')}
        />
        {hasSolar && (
          <button
            type="button"
            onClick={() => setUnit(activeUnit === 'solar' ? 'earth' : 'solar')}
            className="min-h-8 whitespace-nowrap rounded border border-space-border bg-space-surface px-2 text-sm text-slate-200 hover:text-white"
            title={t('time.unitHint')}
            aria-label={t('time.switchUnit', { unit: t(activeUnit === 'solar' ? 'time.unitSolar' : 'time.unitEarth') })}
          >
            {t(activeUnit === 'solar' ? 'time.unitSolar' : 'time.unitEarth')}
          </button>
        )}
        {panel && !hasSolar && <span className="font-sans">{t('time.unitEarth')}</span>}
        {!panel && details}
      </div>

      {/* Right: play + log speed slider with decade ticks.  When the bar
          wraps (narrow screens) this group spreads across its own full row
          instead of hugging the right edge of a second line. */}
      <div className="sky-time-playback flex min-w-[13rem] flex-1 items-center justify-between gap-2 sm:justify-end">
        <button
          type="button"
          onClick={() => time.setPlaying(!time.playing)}
          aria-label={time.playing ? t('time.pause') : t('time.play')}
          title={time.playing ? t('time.pause') : t('time.play')}
          className={`flex size-11 shrink-0 items-center justify-center rounded-md border transition-colors ${
            time.playing
              ? 'bg-amber-400/20 text-amber-200 border-amber-400/40'
              : 'bg-neon-cyan/10 text-neon-cyan border-neon-cyan/50 hover:bg-neon-cyan/20'
          }`}
        >
          <AtlasIcon name={time.playing ? 'pause' : 'play'} className="size-5" />
        </button>
        <div className="flex-1 max-w-[16rem]" title={t('time.speed')}>
          <input
            type="range"
            min={LOG_MIN}
            max={LOG_MAX}
            step={0.02}
            value={speedSlider}
            onChange={(e) => time.setPlaySpeed(Math.pow(10, Number(e.target.value)))}
            className="w-full accent-amber-400"
            aria-label={t('time.speed')}
            aria-valuetext={`${speed.toFixed(2)} ${t(hasSolar ? 'time.speedUnitSolar' : 'time.speedUnitEarth')}`}
          />
          <div className="relative -mt-1 h-4 select-none text-xs text-slate-300">
            {SPEED_TICKS.map((tick) => (
              <span
                key={tick}
                className="absolute -translate-x-1/2 text-center leading-none"
                style={{ left: `${((Math.log10(tick) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 100}%` }}
              >
                <span className="block w-px h-1 bg-gray-700 mx-auto mb-0.5" />
                {tick}
              </span>
            ))}
          </div>
        </div>
        <span
          className="min-w-24 whitespace-nowrap text-right font-mono text-sm tabular-nums text-slate-200"
          title={t('time.speedHint')}
        >
          {speed.toFixed(2)} {t(hasSolar ? 'time.speedUnitSolar' : 'time.speedUnitEarth')}
        </span>
      </div>
      {panel && details}
    </div>
  )
}
