import { useId } from 'react'
import ProgressTimeline, { type TimelineItem } from '../../components/ProgressTimeline'
import type { RefinementRunView } from './useRefinementRun'

export default function TerrainRefinementProgress({ view, buttonClassName }: {
  view: RefinementRunView
  buttonClassName: string
}) {
  const titleId = useId()
  const { timeline, notices, reconnect } = view
  if (!timeline && !notices?.length && !reconnect) return null
  const active = timeline?.stages.findIndex(stage => stage.id === timeline.current) ?? -1
  const items: TimelineItem[] = (timeline?.stages ?? []).map((stage, index) => ({
    ...stage,
    state: index < active ? 'done' : index === active ? timeline?.failed ? 'failed' : 'active' : 'pending',
    detail: index === active && timeline?.details?.map(({ text, gauge }, detailIndex) => (
      <div key={detailIndex}>
        {text && <p>{text}</p>}
        {gauge && <progress className="block w-full accent-neon-cyan" aria-label={gauge.label}
          value={gauge.value} max={gauge.max} />}
      </div>
    )),
  }))
  return <section aria-labelledby={timeline ? titleId : undefined} className="space-y-2 border-t border-space-border pt-2">
    {timeline && <>
      <p id={titleId} role={timeline.failed ? 'alert' : 'status'}
        className={timeline.failed ? 'break-words text-red-300' : 'font-semibold text-gray-100'}>{timeline.heading}</p>
      <ProgressTimeline items={items} titleId={titleId} current={timeline.current} follow={!timeline.failed} />
    </>}
    {notices?.map(({ text, role, tone }) =>
      <p key={text} role={role} className={role === 'alert' ? 'break-words text-red-300'
        : tone === 'warning' ? 'text-amber-200' : tone === 'success' ? 'text-emerald-300' : undefined}>{text}</p>)}
    {reconnect && <button type="button" className={buttonClassName} onClick={reconnect.retry}>{reconnect.label}</button>}
  </section>
}
