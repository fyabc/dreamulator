import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { ALTITUDE_RING_DEGREES, skyProjector } from './projector'
import { declinationGuide } from './skyGuide'
import type { SkyProgress } from './types'

const disc = skyProjector(180, 180, 135)
const bearings = ['N', 'E', 'S', 'W'] as const

/** The grid is local to the observer. No speculative stars or time estimates. */
export default function SkyLoading({ phase, latitude }: {
  phase: 'catalog' | SkyProgress['phase']
  latitude: number
}) {
  const { t } = useTranslation('sky')
  const parallels = useMemo(() => declinationGuide(latitude, disc), [latitude])
  return (
    <div data-sky-loading={phase} className="absolute inset-0 flex flex-col items-center justify-center gap-3 overflow-hidden text-center"
      style={{ containerType: 'size', background: 'radial-gradient(ellipse at 50% 44%, #122c43, #080f1b 60%, #050a12)' }}>
      <svg viewBox="0 0 360 360" aria-hidden="true" fill="none"
        className="w-[min(55cqh,82cqw,406px)] shrink-0 text-sky-100">
        <circle cx="180" cy="180" r="135" fill="#081727" stroke="#7098ae" strokeWidth=".8" />
        <circle cx="180" cy="180" r="143" stroke="#77aabd" strokeWidth="4" strokeDasharray="1 6.49" opacity=".5" />
        <g stroke="#83acc8" strokeOpacity=".35" strokeDasharray="2 5">
          {ALTITUDE_RING_DEGREES.map(alt => <circle key={alt} cx="180" cy="180" r={disc.radiusOf(90 - alt)} />)}
          <path d="M45 180H315M180 45V315" />
        </g>
        {parallels.map(({ declination, path }) => <path key={declination} d={path} stroke="#96e5cf"
          strokeOpacity={declination === 0 ? .92 : .34} strokeWidth={declination === 0 ? 1.6 : 1} />)}
        <g className="origin-center motion-safe:animate-spin" style={{ animationDuration: '5s' }}>
          <circle cx="180" cy="180" r="149" stroke="#96e5cf" strokeDasharray="90 850" strokeLinecap="round" strokeWidth="2" />
          <circle cx="303" cy="264" r="3" fill="#96e5cf" />
        </g>
        {bearings.map((direction, index) => {
          const point = disc.projectUnclipped(-22, index * 90)
          return <text key={direction} x={point.x} y={point.y} textAnchor="middle" dominantBaseline="central"
            fontSize="14" fill="currentColor">{t(`chart.cardinal.${direction}`)}</text>
        })}
        <path fill="#f6d092" d="M180 168L182.5 177.5L192 180L182.5 182.5L180 192L177.5 182.5L168 180L177.5 177.5Z" />
        <text x="190" y="169" fontSize="11" fill="#f6d092">{t('chart.zenith')}</text>
      </svg>
      <div className="space-y-1 px-4">
        <p role="status" className="text-base font-semibold text-neon-cyan">{t(`status.${phase}`)}</p>
        <p className="text-xs text-sky-100/75">{t('status.guide', { latitude: latitude.toFixed(2) })}</p>
      </div>
    </div>
  )
}
