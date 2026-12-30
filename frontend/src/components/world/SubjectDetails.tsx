import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'

export type Facts = [string, string | undefined][]

export function Metrics({ facts, title }: { facts: Facts; title?: string }) {
  const { t } = useTranslation('worlds')
  const available = facts.filter(([, value]) => value != null)
  if (!available.length) return null
  return <div className="subject-metrics">
    {title && <h4>{title}</h4>}
    <dl>{available.map(([field, value]) => <div key={field}>
      <dt>{t('field.' + field).replace(/[:：]\s*$/, '')}</dt><dd>{value}</dd>
    </div>)}</dl>
  </div>
}

type Entry = { id: string; name: string; depth?: number; badge?: string; icon: ReactNode }

export function BodyDirectory({ entries, selected, onSelect }: {
  entries: Entry[]
  selected: string
  onSelect: (id: string) => void
}) {
  const { t } = useTranslation('worlds')
  const title = t('subject.directory')
  return <section className="overview-panel subject-tree">
    <h3 className="overview-heading"><AtlasIcon name="system" />{title}</h3>
    <select aria-label={title} value={selected} onChange={e => onSelect(e.target.value)}>
      {entries.map(e => <option key={e.id} value={e.id}>
        {'　'.repeat(Math.min(4, e.depth ?? 0))}{e.name}{e.badge && ' · ' + e.badge}
      </option>)}
    </select>
    <div className="subject-items">
      {entries.map(e => <button type="button" key={e.id} aria-pressed={e.id === selected}
        onClick={() => onSelect(e.id)} style={{ paddingInlineStart: 12 + Math.min(e.depth ?? 0, 5) * 16 }}>
        {e.icon}<span>{e.name}</span>{e.badge && <small>{e.badge}</small>}
      </button>)}
    </div>
  </section>
}
