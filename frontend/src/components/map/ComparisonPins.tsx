import { useEffect, useRef, type RefObject } from 'react'
import type { Pair } from '../../viewers/map/comparison'
import type { PointProjector } from '../../viewers/map/types'

export default function ComparisonPins({ pair, projectRef }: {
  pair: Pair; projectRef: RefObject<PointProjector | null>
}) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let frame = 0
    const screen = { x: 0, y: 0, edgeFade: 0 }
    let last: number | undefined
    function draw() {
      frame = requestAnimationFrame(draw)
      const project = projectRef.current
      if (!host.current || !project || last === project.epoch) return
      last = project.epoch
      const first = { x: 0, y: 0, edgeFade: 0 }
      const showA = pair[0] && project(pair[0].lon, pair[0].lat, first) && first.edgeFade > 0
      pair.forEach((p, k) => {
        const marker = host.current!.children[k] as HTMLElement
        marker.hidden = !p || !project(p.lon, p.lat, screen) || screen.edgeFade <= 0
        if (marker.hidden) return
        const overlap = k === 1 && showA && Math.hypot(first.x - screen.x, first.y - screen.y) < 29
        marker.style.transform = 'translate(' + screen.x + 'px,' + screen.y + 'px)' + (overlap ? ' translateY(37px)' : '')
        marker.classList.toggle('pin-below', !!overlap)
      })
    }
    draw()
    return () => cancelAnimationFrame(frame)
  }, [pair, projectRef])
  return <div className="comparison-pins" ref={host} aria-hidden="true">
    <span data-place="0" hidden>A</span><span data-place="1" hidden>B</span>
  </div>
}
