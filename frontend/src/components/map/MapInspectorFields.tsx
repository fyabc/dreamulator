import { useState, type ReactNode, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon, { type AtlasIconName } from '../AtlasIcon'
import { MapPanelHeader } from './MapPanelCollapse'
import type { useMapPanelCollapse } from '../../hooks/useMapPanelCollapse'
import { koppenClassColor } from '../../viewers/map/koppenDownscale'
import { windDirection } from '../../viewers/map/scalarLayers'

export function MapInspectorPane({ children, header, footer, panelRef, labelledBy, className = '' }: {
  children: ReactNode; footer?: ReactNode; panelRef?: Ref<HTMLElement>; labelledBy?: string
  header?: ReactNode; className?: string
}) {
  return <aside ref={panelRef} aria-label={labelledBy} data-tutorial-anchor="inspector" className={`min-h-0 flex-col ${className}`}>
    {header && <div className="shrink-0">{header}</div>}
    <div className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div>
    {footer}
  </aside>
}

const desktopPaneWidth = 'w-52'
export const inspectorDesktopPane = `${desktopPaneWidth} shrink-0 border-l border-space-border bg-space-panel/50`
/** Selecting a cell must not resize the canvas or move the target under the pointer. */
export function GlobalMapInspector({ inspector, children, footer, covered, comparing }: {
  inspector: ReturnType<typeof useMapPanelCollapse>['inspector']
  children: ReactNode
  footer?: ReactNode
  comparing?: boolean
  covered: boolean
}) {
  const { t } = useTranslation('map')
  if (inspector.layout === 'hidden') return null
  const floating = inspector.layout === 'floating'
  const shape = floating
    ? `absolute z-30 w-56 max-h-[calc(100%-9rem)] rounded-xl border border-space-border bg-space-panel shadow-xl
       ${inspector.floatLeft ? 'left-3 top-12' : 'right-3 top-3'}`
    : comparing ? "w-72 shrink-0 border-l border-space-border bg-space-panel" : inspectorDesktopPane
  return <MapInspectorPane labelledBy={t('workbench.inspectorPanel')}
    className={`${covered ? 'hidden' : 'flex'} ${shape}`}
    header={!comparing && <MapPanelHeader side="right" pin={inspector} onCollapse={inspector.collapse} />}
    footer={!floating && footer}>
    {children}
  </MapInspectorPane>
}

export function MapInspectorBody({ details, stats, detailsLabel, onClose }: {
  details: ReactNode; stats?: ReactNode; detailsLabel?: string; onClose?: () => void
}) {
  const { t } = useTranslation('map')
  const [view, setView] = useState<'cell' | 'stats'>('cell')
  const active = stats == null ? 'cell' : view
  return <div className="space-y-2">
    <div className="flex items-center gap-1">
      <div className="flex flex-1 rounded-md bg-gray-800/60 p-0.5">
        {stats == null ? <h2 className="flex-1 rounded bg-neon-cyan/20 py-1 text-center text-xs text-neon-cyan">
          {detailsLabel ?? t('inspector.cellTab')}
        </h2> : (['cell', 'stats'] as const).map(tab => <button key={tab} type="button"
          onClick={() => setView(tab)} aria-pressed={active === tab}
          className={`flex-1 rounded py-1 text-xs transition-colors ${active === tab ? 'bg-neon-cyan/20 text-neon-cyan' : 'text-gray-500 hover:text-gray-300'}`}>
          {tab === 'cell' ? (detailsLabel ?? t('inspector.cellTab')) : t('inspector.statsTab')}
        </button>)}
      </div>
      {onClose && <button type="button" aria-label={t('packs.entry.unlockPoint')} title={t('packs.entry.unlockPoint')}
        onClick={onClose} className="flex size-11 items-center justify-center rounded text-gray-300 hover:bg-space-surface lg:size-7">
        <AtlasIcon name="close" className="size-4" />
      </button>}
    </div>
    {active === 'stats' ? stats : details}
  </div>
}

export function FieldGroup({ icon, label, defaultOpen = false, alwaysOpen = false, children }: {
  icon: AtlasIconName; label: string; defaultOpen?: boolean; alwaysOpen?: boolean; children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const title = <><AtlasIcon name={icon} className="size-3.5 text-gray-400" /><span className="font-medium">{label}</span></>
  return <div>
    {alwaysOpen ? <h3 className="flex items-center gap-1.5 py-0.5 pl-[17px] text-xs text-gray-300">{title}</h3>
    : <button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open}
      className="flex w-full select-none items-center gap-1.5 py-0.5 text-xs text-gray-300 hover:text-white">
      <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
        className={`transition-transform duration-150 ${open ? 'rotate-90' : ''}`}>
        <polyline points="9 6 15 12 9 18" />
      </svg>
      {title}
    </button>}
    {(alwaysOpen || open) && <dl className="ml-4 mt-1 space-y-1 text-xs">{children}</dl>}
  </div>
}

export function FieldValue({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <div className="flex justify-between gap-2">
    <dt className="text-gray-500" title={hint}>{label}</dt>
    <dd className="text-right font-mono">{children}</dd>
  </div>
}

export function CoordinateFields({ point, digits = 2 }: { point: { lon: number; lat: number }; digits?: number }) {
  const { t } = useTranslation('map')
  return <>
    <FieldValue label={t('inspector.longitude')}>{point.lon.toFixed(digits)}°</FieldValue>
    <FieldValue label={t('inspector.latitude')}>{point.lat.toFixed(digits)}°</FieldValue>
  </>
}

export function ClimateClassCode({ code, color, hint }: { code: string; color?: string; hint?: string }) {
  if (!color) return <span className="font-mono text-gray-400" title={hint}>{code}</span>

  // Relative sRGB luminance. Above this crossover black gives higher contrast than white.
  const rgb = Number.parseInt(color.slice(1), 16)
  const linear = (shift: number) => {
    const channel = ((rgb >> shift) & 0xff) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0)
  return <span
    className="inline-block whitespace-nowrap rounded px-1 font-mono font-medium"
    style={{ backgroundColor: color, color: luminance > 0.179 ? '#000' : '#fff' }}
    title={hint}
  >{code}</span>
}

/** Render a named Köppen class with the colour used by its map layer. */
export function KoppenField({ code, basis }: { code: string; basis?: string }) {
  const { t } = useTranslation('map')
  return <div className="flex justify-between gap-1">
    <dt className="shrink-0 text-gray-500" title={t('tooltip.koppen')}>
      {t('inspector.koppenClimate')}
      {basis && <span className="block text-[10px] text-gray-400">{basis}</span>}
    </dt>
    <dd className="text-right">
      {t(`koppen.${code}`, { defaultValue: code })}{' '}
      <ClimateClassCode code={code} color={koppenClassColor(code)} />
    </dd>
  </div>
}

export function ColdMonthsRow({ count }: { count: number }) {
  const { t } = useTranslation('map')
  return <div className="flex justify-between gap-2" title={t('inspector.subzeroMonthsHint')}>
    <dt className="text-gray-500">{t('inspector.subzeroMonths')}</dt>
    <dd className="shrink-0 font-mono">{count} / 12</dd>
  </div>
}

export function TemperatureRow({ value, monthly, hint, label }: { value?: number | null; monthly: boolean; hint?: string; label?: string }) {
  const { t } = useTranslation('map')
  return <div className="flex justify-between">
    <dt className="text-gray-500" title={label ?? t(monthly ? 'inspector.windowTemp' : 'inspector.periodTemp')}>
      {label ?? t('inspector.meanTemp')}
    </dt>
    <dd className="font-mono" title={hint}>{value != null && Number.isFinite(value) ? `${value.toFixed(1)} °C` : '—'}</dd>
  </div>
}

export function HottestColdestRow({ maxC, minC, hint }: { maxC: number; minC: number; hint?: string }) {
  const { t } = useTranslation('map')
  return <FieldValue label={t('inspector.hottestColdest')} hint={hint ?? t('tooltip.hottestColdest')}>
    {maxC.toFixed(1)}/{minC.toFixed(1)} °C
  </FieldValue>
}

/** The direction follows the vector; EPS can supply a separately averaged speed. */
export function WindDetail({ u, v, composite = false, speed, speedHint, showComponents }: {
  u: number; v: number; composite?: boolean; speed?: number; speedHint?: string; showComponents?: boolean
}) {
  const { t } = useTranslation('map')
  const magnitude = speed ?? Math.hypot(u, v)
  return <>
    <FieldValue label={t(composite ? 'help:layer.compositeWindSpeed.label' : 'inspector.windDirection')}
      hint={speedHint ?? t(composite ? 'help:layer.compositeWindSpeed.desc' : 'tooltip.windDirection')}>
      {windDirection(u, v)} · {magnitude.toFixed(1)} m/s
    </FieldValue>
    {showComponents && <>
      <FieldValue label={t('inspector.eastComponent')}>{u.toFixed(2)} m/s</FieldValue>
      <FieldValue label={t('inspector.northComponent')}>{v.toFixed(2)} m/s</FieldValue>
    </>}
  </>
}
