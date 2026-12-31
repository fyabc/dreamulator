import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useMapDisplaySettings, type KoppenBasis } from '../../stores/mapDisplaySettings'
import { aridShare, saveKoppenPicture, type KoppenPicture } from '../../viewers/map/koppenPicture'
import AtlasIcon from '../AtlasIcon'

const choices = ['reference', 'local'] as const

export function KoppenBasisControl({ days, mesh, texture, sea, pending }: KoppenPicture & {
  days: number; pending?: boolean
}) {
  const { t } = useTranslation('map', { keyPrefix: 'koppenYear' })
  const basis = useMapDisplaySettings(s => s.koppenBasis)
  const change = useMapDisplaySettings(s => s.setKoppenBasis)
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const open = !!position
  const share = useMemo(() => open && !pending ? aridShare({ mesh, texture, sea }) : null,
    [open, mesh, texture, sea, pending])
  const orbit = t('orbit', { days: Number(days.toFixed(2)) })
  const keep = () => window.clearTimeout(timer.current)
  const show = () => {
    keep()
    const rect = button.current!.getBoundingClientRect()
    setPosition({ top: rect.bottom + 6, left: Math.max(10, Math.min(rect.left - 160, window.innerWidth - 358)) })
  }
  const leave = () => {
    keep()
    timer.current = window.setTimeout(() => setPosition(null), 180)
  }
  useEffect(() => {
    if (!open) return
    const close = () => setPosition(null)
    const outside = (event: Event) => {
      if (!panel.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) close()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (panel.current?.contains(document.activeElement)) button.current?.focus()
      close()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape)
    window.addEventListener('resize', close)
    return () => {
      keep()
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('resize', close)
    }
  }, [open])
  const save = async () => {
    setSaving(true)
    setFailed(false)
    try {
      await saveKoppenPicture({ mesh, texture, sea }, ['Köppen', t(basis), orbit].join('   ·   '),
        `koppen-${basis}-${days.toFixed(2)}d.png`)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  return <>
    <div className="atlas-segmented map-topic-buttons" role="group" aria-label={t('title')}>
      {choices.map(key => <button type="button" className="atlas-segment" aria-pressed={basis === key}
        key={key} onClick={() => change(key)} title={t(`${key}Help`)}>{t(key)}</button>)}
    </div>
    <div className="map-topic-select">
      <select className="min-h-9 rounded border border-space-border bg-space-bg px-1 text-xs text-gray-200"
        aria-label={t('title')} value={basis} onChange={e => change(e.target.value as KoppenBasis)}>
        {choices.map(key => <option key={key} value={key}>{t(key)}</option>)}
      </select>
    </div>
    <button type="button" ref={button} aria-label={t('title')} aria-expanded={open}
      aria-controls={open ? id : undefined} aria-haspopup="dialog"
      className="flex size-8 shrink-0 items-center justify-center rounded-full text-gray-300 hover:bg-white/10"
      onMouseEnter={show} onMouseLeave={leave} onFocus={show}
      onClick={() => { show(); panel.current?.focus() }}>
      <AtlasIcon name="help" className="size-4" />
    </button>
    {position && createPortal(<div ref={panel} id={id} role="dialog" aria-label={t('title')} tabIndex={-1}
      onMouseEnter={keep} onMouseLeave={leave}
      className="fixed z-[110] w-[348px] max-w-[calc(100vw-20px)] overflow-auto rounded-xl border border-space-border bg-space-panel p-4 text-sm leading-relaxed text-gray-200 shadow-xl outline-none"
      style={{ ...position, maxHeight: window.innerHeight - position.top - 10 }}>
      <strong className="text-neon-cyan">{t('title')}</strong>
      <p className="mt-1">{orbit}</p>
      {choices.map(key => <p key={key} className="mt-2">
        <b className={key === basis ? 'text-neon-cyan' : 'text-white'}>{t(key)}</b>{' '}{t(`${key}Help`)}
      </p>)}
      <p className="mt-2 text-xs text-gray-400">{t('scope')}</p>
      {pending && <p role="status" className="mt-3 text-xs text-neon-cyan">{t('pending')}</p>}
      {share != null && <p className="mt-3 border-t border-space-border pt-2">{t('share', { share: (100 * share).toFixed(1) })}</p>}
      <button type="button" disabled={pending || saving || (!mesh && !texture)} onClick={save}
        className="mt-2 flex items-center gap-2 text-neon-cyan disabled:opacity-50">
        <AtlasIcon name="download" className="size-4" />{t('download')}
      </button>
      {failed && <p role="alert">{t('failed')}</p>}
    </div>, document.body)}
  </>
}
