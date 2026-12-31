import { useRef, useState, type ReactNode, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../components/AtlasIcon'
import { initialView, useProjection } from '../viewers/projection/useProjection'
import { projections, type Kind, type ProjectionInput } from '../viewers/projection/types'
import '../viewers/projection/projection.css'

function ProjectionIcon({ kind }: { kind: Kind }) {
  const round = kind === 'orthographic'
  const rect = kind === 'plateCarree' || kind === 'mercator'
  return <svg viewBox="0 0 40 30" width="36" height="27" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden>
    {rect ? <path d={kind === 'mercator' ? 'M8 3h24v24H8z M14 3v24M26 3v24M8 7h24M8 23h24M8 15h24'
      : 'M2 6h36v18H2z M10 6v18M30 6v18M2 15h36M2 10h36M2 20h36'} /> :
      round ? <><circle cx="20" cy="15" r="12" /><ellipse cx="20" cy="15" rx="6" ry="12" /><path d="M8 15h24M9 10q11 5 22 0M9 20q11 5 22 0" /></>
        : <path d="M9 5H31Q45 15 31 25H9Q-5 15 9 5ZM15 5Q8 15 15 25M25 5Q32 15 25 25M2 15h36M4 10h32M4 20h32" />}
  </svg>
}

export default function ProjectionPage() {
  const [file, setFile] = useState<File | null>(null)
  return <ProjectionEditor input={file} load={setFile} />
}

type WorldControls = {
  label: string
  basename: string
  controls: ReactNode
  message?: 'empty' | 'missing' | 'noSatellite' | 'failed' | 'loadingSurface'
  retry?: () => void
  restore: () => void
}

export function ProjectionEditor({ input, load, world }: {
  input: ProjectionInput | undefined
  load: (file: File | null) => void
  world?: WorldControls
}) {
  const { t } = useTranslation('map', { keyPrefix: 'projectionTool' })
  const local = input === null || input instanceof File
  const file = input instanceof File ? input : null
  const label = local ? file?.name || t('sample') : world?.label
  const basename = local ? file?.name.replace(/\.[^.]+$/, '') : world?.basename
  const { source, view, setView, canvas, error, limited, width, setWidth, progress, ready, complete, restart, save } =
    useProjection(input, basename || 'dreamulator')
  const upload = useRef<HTMLInputElement>(null)
  const start = useRef<{ x: number; y: number; lon: number; lat: number } | null>(null)
  const [drop, setDrop] = useState(false)
  const globe = view.kind === 'orthographic'
  const busy = progress !== null
  const warning = local && source && Math.abs(source.width / source.height - 2) > .01
  function drag(e: PointerEvent<HTMLCanvasElement>) {
    if (!start.current || busy || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const rect = e.currentTarget.getBoundingClientRect()
    const dx = (e.clientX - start.current.x) / rect.width
    const dy = (e.clientY - start.current.y) / rect.height
    const lon = Math.round(start.current.lon - dx * (globe ? 135 : 360))
    const lat = globe ? Math.round(start.current.lat + dy * 135) : view.lat
    setView({ ...view, lon: ((lon + 180) % 360 + 360) % 360 - 180, lat: Math.max(-90, Math.min(90, lat)) })
  }
  function angle(key: 'lon' | 'lat', max: number) {
    return <label className="project-angle">
      <span>{t(key)}</span><output>{view[key]}°</output>
      <input type="range" aria-label={t(key)} min={-max} max={max} value={view[key]}
        onChange={e => setView({ ...view, [key]: Number(e.target.value) })} />
    </label>
  }
  return <article className="project-map">
    <header>
      <div><h1>{t('title')}</h1><p>{t('intro')}</p></div>
      <div className="project-files">
        <input hidden type="file" ref={upload} aria-label={t('open')} accept="image/png,image/jpeg,image/webp"
          onChange={e => {
            const input = e.target.files?.[0]
            if (input) load(input)
            e.target.value = ''
          }} />
        {world && local && <button className="atlas-tool-button" disabled={busy} onClick={world.restore}>{t('backToWorld')}</button>}
        {(file || !local) && <button className="atlas-tool-button" disabled={busy} onClick={() => load(null)}>{t('example')}</button>}
        <button className="atlas-tool-button" disabled={busy} onClick={() => upload.current?.click()}>
          <AtlasIcon name="import" className="size-4" />{t('open')}</button>
      </div>
    </header>
    {world && !local && <fieldset className="project-world" disabled={busy}>{world.controls}</fieldset>}
    <div className="project-work">
      <section className={'project-stage' + (drop ? ' is-over' : '')}
        onDragOver={e => { e.preventDefault(); if (!busy) setDrop(true) }}
        onDragLeave={() => setDrop(false)}
        onDrop={e => {
          e.preventDefault()
          setDrop(false)
          if (!busy && e.dataTransfer.files[0]) load(e.dataTransfer.files[0])
        }}>
        <header><span title={label}>{label}</span>
          {source && <small>{source.width} × {source.height} px</small>}</header>
        <div className="project-picture">
          <canvas ref={canvas} hidden={!source} aria-label={t('preview')}
            onPointerDown={e => {
              if (!e.isPrimary || e.button || busy) return
              e.currentTarget.setPointerCapture(e.pointerId)
              start.current = { x: e.clientX, y: e.clientY, ...view }
            }}
            onPointerMove={drag} onLostPointerCapture={() => { start.current = null }} />
          {(!source || error) && <div className="project-message" role="status">
            {error ? <><p>{t(error, { max: limited ? 4096 : 8192 })}</p>
              <button className="atlas-text-action" onClick={restart}>{t('retry')}</button></> :
              world?.message && !local ? <><p>{t(world.message)}</p>
                {world.retry && <button className="atlas-text-action" onClick={world.retry}>{t('retry')}</button>}</> : t('loading')}
          </div>}
          {drop && <strong>{t('drop')}</strong>}
        </div>
        <footer><span>{t(view.kind)}</span><span>{t(globe ? 'rotate' : 'drag')}</span></footer>
      </section>
      <aside>
        <fieldset disabled={busy}>
          <div className="project-head"><h2>{t('projection')}</h2>
            <button className="atlas-text-action" onClick={() => setView(initialView)}>
              <AtlasIcon name="undo" className="size-4" />{t('reset')}</button></div>
          <div className="project-choices">{projections.map(kind =>
            <button key={kind} aria-pressed={view.kind === kind} onClick={() => setView({ ...view, kind })}>
              <ProjectionIcon kind={kind} />{t(kind)}
            </button>)}</div>
          <p className="project-description">{t('tips.' + view.kind)}</p>
          {angle('lon', 180)}
          {globe && angle('lat', 90)}
          <label className="project-grid"><input type="checkbox" checked={view.grid}
            onChange={e => setView({ ...view, grid: e.target.checked })} />{t('grid')}</label>
        </fieldset>
        <div className="project-output">
          <div className="project-head">
            <h2>{t('output')}</h2>
            <select disabled={limited || busy} value={width} aria-label={t('output')} onChange={e => setWidth(Number(e.target.value))}>
              <option value="2048">2048 px</option>
              {!limited && <option value="4096">4096 px</option>}
            </select>
          </div>
          {busy ? <div role="status">
            <div className="project-head">{t(progress < 96 ? 'rendering' : 'encoding')}
              <button className="atlas-text-action" onClick={restart}>{t('cancel')}</button></div>
            <progress value={progress} max="100" className="w-full" />
          </div> : <>
            <button disabled={!ready} className="atlas-primary" onClick={() => save('map')}>
              <AtlasIcon name="download" className="size-4" />{t('save')}</button>
            <button disabled={!ready} className="atlas-tool-button" onClick={() => save('grid')}>{t('saveGrid')}</button>
            {complete && <span role="status">{t('done')}</span>}
          </>}
          {limited && <p>{t('limited')}</p>}
        </div>
      </aside>
    </div>
    {warning && <p role="alert" className="project-warning">{t('ratio')}</p>}
    <p className="project-help">{local ? t('format', { max: limited ? 4096 : 8192 }) : t('worldHint')}</p>
  </article>
}
