import { useId } from 'react'
import star from '../../assets/stellar.webp'

type System = { stars?: { id: string }[]; orbits?: { parent_id: string; body_id: string }[] }

// One decorative ring per direct orbit around the primary. Spacing and phases are illustrative.
export default function StellarArtwork({ system }: { system: System }) {
  const starClip = useId()
  const primary = system.stars?.[0]?.id
  const rings = system.orbits?.filter(orbit => primary && orbit.parent_id === primary) ?? []
  return <svg className="overview-sky" aria-hidden="true" viewBox="0 0 420 240" fill="none">
    <defs>
      <clipPath id={starClip}><circle cx="272" cy="89" r="43.4" /></clipPath>
    </defs>
    <g transform="translate(272 89) rotate(-21)">
      {rings.map((orbit, index) => {
        const radius = rings.length === 1 ? 155 : 98 + 112 * index / (rings.length - 1)
        const phase = 2.4 * index - .68
        return <g key={orbit.body_id}>
          <ellipse rx={radius} ry={radius * .46} stroke="#b7dcff" strokeOpacity=".32" />
          <circle cx={radius * Math.cos(phase)} cy={radius * .46 * Math.sin(phase)}
            r={index % 3 === 1 ? 5.5 : 3.2} fill={index % 3 === 1 ? '#8ebfdb' : '#e6bea1'} />
        </g>
      })}
    </g>
    <g className="overview-star">
      <image href={star} width="320" height="180" x="157" y="4" clipPath={'url(#' + starClip + ')'} />
    </g>
  </svg>
}
