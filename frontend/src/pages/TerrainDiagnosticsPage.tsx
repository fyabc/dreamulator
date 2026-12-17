import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useWebGpuDevice } from '../compute/useWebGpuDevice'
import { isHardwareGpu } from '../compute/webGpuDevice'
import { makeTerrainColor } from '../viewers/map/utils/terrainColor'
import { resizeElevation, type ElevationRaster } from '../viewers/packs/elevationRaster'
import { methodSupported, refinementMethods } from '../viewers/packs/refinementOptions'
import TerrainRefinementProgress from '../viewers/packs/TerrainRefinementProgress'
import {
  makeTerrainDiagnosticFixture, terrainDiagnosticFixtures, terrainDiagnosticSpanKm,
  type TerrainDiagnosticFixture,
} from '../viewers/packs/terrainDiagnosticFixtures'
import { isLatentBatchSize, latentBatchSizes, type LatentBatchSize } from '../viewers/packs/terrainBatch'
import { browser30mPublished, terrainModelHashFor, type TerrainTier } from '../viewers/packs/terrainModelSource'
import { defaultTerrainSeed, terrainRecipe, type TerrainMethod } from '../viewers/packs/terrainRecommendation'
import type { TerrainProgress, TerrainStage } from '../viewers/packs/terrainRefinement'
import { useRefinementRun } from '../viewers/packs/useRefinementRun'

const control = 'w-full rounded border border-space-border bg-space-bg px-3 py-2 text-sm text-gray-100 disabled:opacity-50'
const button = 'rounded border border-space-border px-4 py-2 text-sm text-gray-100 hover:border-neon-cyan disabled:opacity-50'
const stages = ['coarse', 'base', 'decoder'] as const
const methods = refinementMethods.filter(method => methodSupported('webgpu', method))
type Phase = Pick<TerrainProgress, 'stage' | 'phase'>
type StageTime = { setup: number; compile: number; tiles: number }
type Timing = Partial<Record<TerrainStage, StageTime>>
type DiagnosticResult = { raster: ElevationRaster; batch?: LatentBatchSize; elapsed: number; timing: Timing; hash?: string }

function rangeOf(rasters: ElevationRaster[]) {
  let min = 0
  let max = 1
  for (const raster of rasters) {
    for (const value of raster.values) {
      if (!Number.isFinite(value)) continue
      min = Math.min(min, value)
      max = Math.max(max, value)
    }
  }
  return { min, max }
}

function ElevationPreview({ raster, title, range }: {
  raster?: ElevationRaster
  title: string
  range: ReturnType<typeof rangeOf>
}) {
  const { t } = useTranslation('map')
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!raster || !context) return
    const side = Math.min(512, raster.width)
    const display = resizeElevation(raster, side, side)
    const color = makeTerrainColor(range.min, range.max, 0, 0.5)
    const pixels = context.createImageData(side, side)
    const elevation = display.values
    const pitch = terrainDiagnosticSpanKm * 1000 / side
    elevation.forEach((value, index) => {
      const i = index * 4
      const rgb = color(value, value < 0)
      const x = index % side
      const y = Math.floor(index / side)
      const dx = (elevation[index + (x + 1 < side ? 1 : 0)] - elevation[index - (x > 0 ? 1 : 0)]) / pitch
      const dy = (elevation[index + (y + 1 < side ? side : 0)] - elevation[index - (y > 0 ? side : 0)]) / pitch
      // Light from the upper left makes the same horizontal scale readable in both previews.
      const light = (Math.SQRT1_2 + (dx + dy) * 0.5) / Math.hypot(dx, dy, 1)
      const shade = 0.5 + 0.5 * Math.max(0, light)
      pixels.data[i] = rgb[0] * shade
      pixels.data[i + 1] = rgb[1] * shade
      pixels.data[i + 2] = rgb[2] * shade
      pixels.data[i + 3] = 255
    })
    context.putImageData(pixels, 0, 0)
  }, [raster, range])
  const side = Math.min(512, raster?.width ?? 512)
  return <figure className="min-w-0">
    <figcaption className="mb-2 flex flex-wrap justify-between gap-1 text-sm">
      <span className="font-medium text-gray-100">{title}</span>
      {raster && <span className="tabular-nums text-gray-400">{t('packs.compute.budget.outputValue', {
        sizeX: raster.width, sizeY: raster.height,
      })}</span>}
    </figcaption>
    {raster
      ? <canvas ref={canvas} width={side} height={side} role="img" aria-label={title}
        className="aspect-square w-full rounded-lg border border-space-border" />
      : <div className="flex aspect-square items-center justify-center rounded-lg border border-space-border bg-space-panel px-3 text-center text-sm text-gray-400">
        {t('terrainDiagnostics.empty')}
      </div>}
  </figure>
}

async function digest(values: Float32Array) {
  const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength)
  const hash = await crypto.subtle.digest('SHA-256', bytes.slice())
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('')
}

export default function TerrainDiagnosticsPage() {
  const { t, i18n } = useTranslation('map')
  const { t: common } = useTranslation('common')
  const gpu = useWebGpuDevice()
  const run = useRefinementRun('webgpu', undefined)
  const [fixture, setFixture] = useState<TerrainDiagnosticFixture>('hills')
  const [tier, setTier] = useState<TerrainTier>('90m')
  const [method, setMethod] = useState<TerrainMethod>('redraw')
  const [batch, setBatch] = useState<LatentBatchSize>()
  const [result, setResult] = useState<DiagnosticResult>()
  const [showProgress, setShowProgress] = useState(false)
  const raster = useMemo(() => makeTerrainDiagnosticFixture(fixture), [fixture])
  const output = result?.raster
  const range = useMemo(() => rangeOf(output ? [raster, output] : [raster]), [raster, output])
  const seconds = new Intl.NumberFormat(i18n.language, { style: 'unit', unit: 'second', maximumFractionDigits: 2 })
  const formatTime = (ms?: number) => ms ? seconds.format(ms / 1000) : '—'
  const recipe = terrainRecipe(method, terrainDiagnosticSpanKm / raster.width, Number.parseInt(tier) / 1000)

  function resetResult() {
    setShowProgress(false)
    setResult(undefined)
  }

  function start() {
    if (run.busy || !recipe || !isHardwareGpu(gpu)) return
    setResult(undefined)
    setShowProgress(true)
    const started = performance.now()
    let phaseStarted = started
    let current: Phase = { phase: 'prepare' }
    const timing: Timing = {}
    const record = (next: Phase, now: number) => {
      if (next.phase === current.phase && next.stage === current.stage) return
      if (current.stage) {
        const stage = timing[current.stage] ??= { setup: 0, compile: 0, tiles: 0 }
        const field = current.phase === 'compile' ? 'compile'
          : current.phase === 'tiles' || current.phase === 'merge' ? 'tiles' : 'setup'
        stage[field] += now - phaseStarted
      }
      phaseStarted = now
      current = next
    }
    run.start({
      backend: 'webgpu', gpu,
      job: { raster, tier, latentBatchSize: batch, recipe, sea: 0, spanKm: terrainDiagnosticSpanKm },
      onProgress: state => record(state, performance.now()),
      onResult(data) {
        const now = performance.now()
        record({ phase: 'prepare' }, now)
        const completed = { raster: data.raster, batch: data.latentBatchSize, elapsed: now - started, timing }
        setResult(completed)
        void digest(data.raster.values).then(hash => {
          setResult(previous => previous === completed ? { ...completed, hash } : previous)
        }).catch(() => {})
      },
    })
  }

  return <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
    <header className="border-b border-space-border pb-4">
      <Link to="/settings" className="inline-block text-sm text-neon-cyan underline-offset-4 hover:underline">
        {common('settings.title')}
      </Link>
      <h1 className="mt-2 text-2xl font-semibold text-gray-100">{common('devMode.terrainDiagnostics')}</h1>
      <p className="mt-1 max-w-prose text-sm text-gray-300">{t('terrainDiagnostics.description', {
        span: terrainDiagnosticSpanKm, seed: defaultTerrainSeed,
      })}</p>
    </header>

    <form className="space-y-3" onSubmit={event => { event.preventDefault(); start() }}>
      <fieldset disabled={run.busy} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="space-y-1 text-sm text-gray-300">
          <span>{t('terrainDiagnostics.fixture')}</span>
          <select className={control} value={fixture} onChange={event => {
            const value = terrainDiagnosticFixtures.find(item => item === event.target.value)
            if (value) { setFixture(value); resetResult() }
          }}>
            {terrainDiagnosticFixtures.map(item => <option key={item} value={item}>{t(`terrainDiagnostics.fixtures.${item}`)}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm text-gray-300">
          <span>{t('terrainDiagnostics.tier')}</span>
          <select className={control} value={tier} onChange={event => {
            setTier(event.target.value === '30m' ? '30m' : '90m')
            resetResult()
          }}>
            <option value="90m">{common('settings.models.tier.90m')}</option>
            {browser30mPublished && <option value="30m">{common('settings.models.tier.30m')}</option>}
          </select>
        </label>
        <label className="space-y-1 text-sm text-gray-300">
          <span>{t('packs.compute.method.label')}</span>
          <select className={control} value={method} onChange={event => {
            const value = methods.find(item => item === event.target.value)
            if (value) { setMethod(value); resetResult() }
          }}>
            {methods.map(item => <option key={item} value={item}>{t(`packs.compute.method.${item}`)}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm text-gray-300">
          <span>{t('terrainDiagnostics.batch')}</span>
          <select className={control} value={batch ?? ''} onChange={event => {
            const value = Number(event.target.value)
            setBatch(isLatentBatchSize(value) ? value : undefined)
            resetResult()
          }}>
            <option value="">{t('packs.compute.parameters.auto')}</option>
            {latentBatchSizes.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        {run.busy
          ? <button key="cancel" type="button" className={button} onClick={run.cancel} disabled={run.cancelling}>{t('packs.compute.cancel')}</button>
          : <button key="start" type="submit" className={`${button} bg-neon-cyan/10`} disabled={!isHardwareGpu(gpu) || !recipe}>
            {t('packs.compute.run')}
          </button>}
        <span role="status" className="text-sm text-gray-400">
          {gpu === undefined ? t('terrainDiagnostics.probing') : isHardwareGpu(gpu) ? gpu.name ?? 'WebGPU' : t('terrainDiagnostics.noGpu')}
        </span>
      </div>
    </form>

    {showProgress && <TerrainRefinementProgress view={run.view} buttonClassName={button} />}
    <div className="grid gap-4 sm:grid-cols-2">
      <ElevationPreview raster={raster} title={t('terrainDiagnostics.input')} range={range} />
      <ElevationPreview raster={output} title={t('terrainDiagnostics.output')} range={range} />
    </div>
    {result && <section className="space-y-3 border-t border-space-border pt-4" aria-labelledby="terrain-diagnostic-result">
      <h2 id="terrain-diagnostic-result" className="text-base font-semibold text-gray-100">{t('terrainDiagnostics.measurement')}</h2>
      <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_minmax(0,1fr)] sm:gap-x-4">
        <dt className="text-gray-400">{t('terrainDiagnostics.actualBatch')}</dt>
        <dd className="tabular-nums text-gray-100">{result.batch ?? '—'}</dd>
        <dt className="text-gray-400">{t('terrainDiagnostics.elapsed')}</dt>
        <dd className="tabular-nums text-gray-100">{formatTime(result.elapsed)}</dd>
        <dt className="text-gray-400">{t('terrainDiagnostics.manifest')}</dt>
        <dd className="break-all font-mono text-xs text-gray-200">{terrainModelHashFor(tier)}</dd>
        <dt className="text-gray-400">{t('terrainDiagnostics.hash')}</dt>
        <dd className="break-all font-mono text-xs text-gray-200">{result.hash ?? '—'}</dd>
      </dl>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs tabular-nums sm:text-sm">
          <thead className="text-gray-400"><tr>
            <th scope="col" className="py-2 pr-2 font-medium sm:pr-4">{t('terrainDiagnostics.stage')}</th>
            <th scope="col" className="py-2 pr-2 text-right font-medium sm:pr-4">{t('terrainDiagnostics.setup')}</th>
            <th scope="col" className="py-2 pr-2 text-right font-medium sm:pr-4">{t('terrainDiagnostics.compile')}</th>
            <th scope="col" className="py-2 text-right font-medium">{t('terrainDiagnostics.tiles')}</th>
          </tr></thead>
          <tbody className="divide-y divide-space-border text-gray-200">
            {stages.map(stage => <tr key={stage}>
              <th scope="row" className="py-2 pr-2 font-normal sm:pr-4">{t(`packs.compute.stage.${stage}`)}</th>
              <td className="whitespace-nowrap py-2 pr-2 text-right sm:pr-4">{formatTime(result.timing[stage]?.setup)}</td>
              <td className="whitespace-nowrap py-2 pr-2 text-right sm:pr-4">{formatTime(result.timing[stage]?.compile)}</td>
              <td className="whitespace-nowrap py-2 text-right">{formatTime(result.timing[stage]?.tiles)}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </section>}
  </div>
}
