import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon, { type AtlasIconName } from '../AtlasIcon'

export function ParameterNote({ icon, warning, children }: {
  icon: AtlasIconName; warning?: boolean; children: ReactNode
}) {
  return <p role={warning ? 'status' : undefined}
    className={`flex items-start gap-2 text-[13px] leading-5 ${warning ? 'text-space-warning' : 'text-space-muted'}`}>
    <AtlasIcon name={icon} className="mt-0.5 size-4 shrink-0" />
    <span>{children}</span>
  </p>
}

export function ParameterRow({ id, label, help, effect, restriction, value, hint, unit, modified, badge, children }: {
  id: string; label: string; help: string; effect?: string; restriction?: string; value?: string; hint?: string
  unit?: string; modified?: boolean; badge?: ReactNode; children?: ReactNode
}) {
  const { t } = useTranslation('worlds')
  const [expanded, setExpanded] = useState(false)
  return <div className="atlas-parameter-row">
    <div className="min-w-0">
      <div className="flex items-center">
        {children ? <label htmlFor={id} data-parameter-label-modified={modified || undefined}>{label}</label>
          : <span>{label}</span>}
        <button type="button" aria-label={t('parameters.helpFor', { label })} aria-controls={`${id}-help`}
          title={expanded ? undefined : [help, effect, restriction].filter(Boolean).join(effect ? '\n' : ' ')}
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          onKeyDown={event => {
            if (expanded && event.key === 'Escape') {
              event.preventDefault()
              setExpanded(false)
            }
          }}
          className="grid size-8 shrink-0 place-items-center rounded-md text-space-muted hover:text-neon-cyan aria-expanded:bg-space-active aria-expanded:text-neon-cyan max-md:size-11">
          <AtlasIcon name="help" className="size-4" />
        </button>
      </div>
      {badge}
    </div>
    <div className="flex min-w-0 items-center gap-1.5">
      {children ?? <span className="font-mono tabular-nums text-space-text">{value}</span>}
      {(unit || (children && !hint)) && <span className="min-w-5 shrink-0 text-xs text-space-muted">{unit}</span>}
    </div>
    {hint && <span id={`${id}-hint`} className="col-span-full text-xs leading-5 text-space-muted">{hint}</span>}
    <div id={`${id}-help`} className={expanded ? 'col-span-full mt-1 text-[13px] leading-relaxed text-gray-300' : 'sr-only'}>
      <p>{help}</p>
      {effect && <p className="mt-1 text-neon-cyan">{effect}</p>}
      {restriction && <p className={effect ? 'mt-1 text-xs leading-5 text-space-muted' : undefined}>{restriction}</p>}
    </div>
  </div>
}
