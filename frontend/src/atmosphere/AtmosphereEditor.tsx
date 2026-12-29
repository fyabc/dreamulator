import { useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { closed, dryProperties, setFraction, setPartial, significant, species, type Mixture } from './mixture'

const colors = ['#66c9cd', '#91b3f6', '#dbbd7d', '#ed997b', '#c8a2f1', '#88d5a7', '#edb0ca']
const tint = (gas: string) => colors[species.indexOf(gas) % colors.length] ?? '#84929e'
const symbol = (gas: string) => gas.replace(/\d/g, n => '₀₁₂₃₄₅₆₇₈₉'[Number(n)])
const trace = (gas: string) => ['CO2', 'CH4', 'NH3', 'SO2', 'Ne', 'Kr'].includes(gas)
type Props = { value: Mixture; onApply?: (recipe: Mixture) => void; target: 'world' | 'trial' | 'creation'; disabled?: boolean }

export function AtmosphereEditor({ value, target, onApply, disabled }: Props) {
  const { t } = useTranslation('map', { keyPrefix: 'atmosphere' })
  const dialog = useRef<HTMLDialogElement>(null)
  const [initial, open] = useState<Mixture | null>(null)
  const title = useId()
  return <>
    <button type="button" data-atmosphere={target} className="atlas-tool-button my-1 flex min-h-9 w-full items-center justify-between gap-2 px-3 text-xs text-neon-cyan"
      disabled={disabled || !(value.pressurePa > 0 && Number.isFinite(value.pressurePa)) || !closed(value.gases)}
      onClick={() => { open(value); dialog.current?.showModal() }}>
      {t(onApply ? 'open' : 'view')}
      <span className="flex h-1.5 w-16 overflow-hidden rounded-full" aria-hidden="true">
        {Object.entries(value.gases).map(([gas, ratio]) =>
          <span key={gas} style={{ width: ratio * 100 + '%', background: tint(gas) }} />)}
      </span>
    </button>
    {createPortal(<dialog ref={dialog} aria-labelledby={title} onClose={() => open(null)}
      onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}
      className="m-auto w-[calc(100%-1rem)] max-w-[45rem] overflow-hidden rounded-xl border border-space-border bg-space-panel text-gray-100 shadow-xl backdrop:bg-black/65">
      {initial && <Recipe initial={initial} title={title} target={target} onApply={onApply}
        close={() => dialog.current?.close()} />}
    </dialog>, document.body)}
  </>
}

function Recipe({ initial, title, target, onApply, close }: Omit<Props, 'value'> & {
  initial: Mixture; title: string; close: () => void
}) {
  const { t } = useTranslation('map', { keyPrefix: 'atmosphere' })
  const [partial, setPartialMode] = useState(false)
  const [recipe, setRecipe] = useState(initial)
  const { gases, pressurePa } = recipe
  const [locked, lock] = useState(new Set<string>())
  const [balance, choose] = useState('N2' in gases ? 'N2' : '')
  const [added, add] = useState<string[]>([])
  const [edit, setEdit] = useState<{ gas: string; text: string; base: Mixture; invalid: boolean } | null>(null)
  const [ppm, changeUnits] = useState(new Set(species.filter(trace)))
  const physical = dryProperties(gases)
  const readOnly = !onApply
  const rows = [...new Set([...Object.keys(initial.gases), ...added])]
  const available = species.filter(gas => gas !== 'N2' && !rows.includes(gas))
  const unknown = rows.some(gas => !species.includes(gas) && gases[gas] > 0)
  const toggle = (set: Set<string>, gas: string) => {
    const next = new Set(set)
    if (set.has(gas)) next.delete(gas)
    else next.add(gas)
    return next
  }
  function update(gas: string, text: string) {
    const base = edit?.gas === gas ? edit.base : recipe
    const number = text.trim() === '' ? NaN : Number(text)
    const next = partial ? setPartial(base, gas, number)
      : setFraction(base, gas, number / (ppm.has(gas) ? 1e6 : 100), balance, locked)
    setEdit({ gas, text, base, invalid: !next })
    if (next) setRecipe(next)
  }
  const button = 'atlas-tool-button min-h-8 px-3 text-xs'
  const changed = [...new Set([...Object.keys(initial.gases), ...Object.keys(gases)])]
    .some(g => initial.gases[g] !== gases[g]) || pressurePa !== initial.pressurePa
  return <form className="flex max-h-[90dvh] flex-col text-sm" onSubmit={event => {
    event.stopPropagation()
    event.preventDefault()
    if (onApply && changed && !edit?.invalid) { onApply(recipe); close() }
  }}>
    <header className="flex items-center justify-between gap-3 border-b border-space-border px-4 py-3">
      <h2 id={title} className="font-semibold">{t('title')} <span className="ms-2 text-xs font-normal text-neon-cyan">{t(target)}</span></h2>
      <button type="button" className={button} aria-label={t('close')} onClick={close}>×</button>
    </header>
    <div className="min-h-0 space-y-3 overflow-y-auto px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-1 rounded-lg bg-black/25 p-1">
          {[false, true].map(mode => <button type="button" key={String(mode)} aria-pressed={mode === partial}
            disabled={mode && unknown} onClick={() => { setEdit(null); setPartialMode(mode) }}
            className="min-h-8 rounded-md px-3 text-xs text-gray-300 aria-pressed:bg-teal-800 aria-pressed:text-teal-100">
            {t(mode ? 'partial' : 'fixed')}</button>)}
        </div>
        {!partial && !readOnly && <label className="flex items-center gap-2 text-xs text-gray-300">{t('balance')}
          <select value={balance} className="atlas-field h-8 px-2" onChange={event => choose(event.target.value)}>
            <option value="">{t('proportional')}</option>
            {rows.filter(g => species.includes(g) && !locked.has(g)).map(g => <option key={g} value={g}>{symbol(g)}</option>)}
          </select></label>}
      </div>
      <p className="text-xs leading-relaxed text-gray-300">{t(partial ? 'partialHint' : 'fixedHint')}</p>
      <div className="rounded-lg border border-space-border bg-black/15 p-3">
        <div className="grid grid-cols-2 gap-2 tabular-nums sm:grid-cols-4">
          {[[t('pressure'), pressurePa / 100, 'hPa'], [t('mass'), physical?.molarMass, 'g/mol'],
            [t('constant'), physical?.gasConstantJPerKgK, 'J/(kg·K)'], [t('heat'), physical?.specificHeatJPerKgK, 'J/(kg·K)']
          ].map(([name, v, unit]) => <div key={name}>
            <div className="text-xs text-gray-400">{name}</div>
            <span className="font-semibold text-neon-cyan">{typeof v === 'number' ? Number(v.toPrecision(7)) : '—'}</span>
            <span className="ms-1 text-[11px] text-gray-400">{unit}</span>
          </div>)}
        </div>
        <div className="mt-3 flex h-2 overflow-hidden rounded-sm" aria-hidden="true">
          {rows.map(gas => <div key={gas} style={{ background: tint(gas), width: (gases[gas] ?? 0) * 100 + '%' }} />)}
        </div>
      </div>
      <div className="text-xs">
        <div className="grid grid-cols-[1fr_38%_31%] items-center border-b border-space-border pb-2 text-end text-gray-400 sm:grid-cols-[1fr_34%_30%_12%]">
          <span className="text-start">{t('species')}</span><span>{t('fraction')}</span><span>{t('partialLabel')} (Pa)</span>
          <span className="hidden text-center sm:block">{!partial && !readOnly && t('lock')}</span>
        </div>
        {rows.map(gas => {
          const fraction = gases[gas] ?? 0
          const ratio = significant(fraction * (ppm.has(gas) ? 1e6 : 100))
          const pa = significant(fraction * pressurePa)
          const known = species.includes(gas)
          const active = edit?.gas === gas
          const slider = !partial && !readOnly && known && <input type="range" min="0"
            className="hidden h-3 w-[6.5rem] shrink-0 accent-teal-300 disabled:opacity-30 sm:block"
            aria-label={symbol(gas) + ' ' + t('fraction')} aria-valuetext={ratio + (ppm.has(gas) ? ' ppm' : '%')}
            disabled={locked.has(gas)} max={ppm.has(gas) ? Math.log10(1000001) : 100}
            step="any" value={ppm.has(gas) ? Math.log10(1 + ratio) : ratio}
            onChange={event => update(gas, String(Number((ppm.has(gas)
              ? 10 ** event.target.valueAsNumber - 1 : event.target.valueAsNumber).toPrecision(5))))}
            onBlur={() => { if (active && !edit.invalid) setEdit(null) }} />
          const input = <input type="number" data-gas={gas} aria-label={symbol(gas) + ' ' + t(partial ? 'partialLabel' : 'fraction')}
            className="atlas-field h-8 w-full min-w-0 px-1 text-end tabular-nums" step="any" min="0"
            disabled={!known || (!partial && locked.has(gas))}
            value={active ? edit.text : Number((partial ? pa : ratio).toPrecision(9))}
            aria-invalid={active && edit.invalid}
            onBlur={() => { if (active && !edit.invalid) setEdit(null) }}
            onChange={e => update(gas, e.target.value)} />
          const pin = !partial && !readOnly && known && <input type="checkbox" aria-label={t('lock') + ' ' + symbol(gas)}
            checked={locked.has(gas)} onChange={() => { lock(toggle(locked, gas)); if (balance === gas) choose('') }} />
          return <div key={gas} className="grid min-h-11 grid-cols-[1fr_38%_31%] items-center border-b border-space-border/70 text-end tabular-nums sm:grid-cols-[1fr_34%_30%_12%]">
            <div className="flex items-center gap-1.5 text-start">
              <span className="hidden size-2 rounded-full sm:block" style={{ background: tint(gas) }} />
              <span className="sm:hidden">{pin}</span>
              <strong>{symbol(gas)}</strong><span className="hidden text-gray-400 sm:inline">{known && t('names.' + gas)}</span>
            </div>
            <div className="flex min-w-0 items-center justify-end gap-1">
              {slider}
              {!partial && !readOnly ? input : <span>{Number(ratio.toPrecision(7))}</span>}
              <button type="button" className="w-9 shrink-0 py-1 text-neon-cyan hover:underline"
                title={t('unit')} onClick={() => { setEdit(null); changeUnits(toggle(ppm, gas)) }}>{ppm.has(gas) ? 'ppm' : '%'}</button>
            </div>
            <div className="min-w-0 ps-2">{partial && !readOnly ? input : Number(pa.toPrecision(8))}</div>
            <span className="hidden text-center sm:block">{pin}</span>
          </div>
        })}
      </div>
      {available.length > 0 && !readOnly && <select className="atlas-field h-8 px-2 text-xs" aria-label={t('add')} value=""
        onChange={event => add([...added, event.target.value])}>
        <option disabled value="">{t('add')}</option>
        {available.map(gas => <option key={gas} value={gas}>{symbol(gas)} · {t('names.' + gas)}</option>)}
      </select>}
      <p className="text-xs leading-relaxed text-gray-400">{t(unknown ? 'unknown' : 'limits')}</p>
    </div>
    <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-space-border p-3">
      {edit?.invalid && <span className="me-auto text-xs text-orange-300" role="alert">{t('invalid')}</span>}
      {!readOnly && <button className={button} type="button" onClick={() => { setRecipe(initial); setEdit(null); add([]); lock(new Set()); choose('N2' in initial.gases ? 'N2' : '') }}>{t('reset')}</button>}
      <button type="button" className={button} onClick={close}>{t(readOnly ? 'close' : 'cancel')}</button>
      {!readOnly && <button type="submit" className="min-h-9 rounded-md bg-neon-cyan px-4 text-xs font-semibold text-slate-950 disabled:opacity-40"
        disabled={!changed || !!edit?.invalid}>{t(target === 'trial' ? 'useTrial' : 'apply')}</button>}
    </footer>
  </form>
}
