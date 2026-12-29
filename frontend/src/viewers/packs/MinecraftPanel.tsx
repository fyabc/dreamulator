import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob } from '../../utils/downloadBlob'
import { useQuery } from '@tanstack/react-query'
import AtlasIcon from '../../components/AtlasIcon'
import { api } from '../../api/client'
import { useCityCatalog } from '../../api/useCityCatalog'
import { compatibleCityPlan, matchesCityWindow } from '../explore/exploreCitySelection'
import { decodeSheet } from './regionSheet'
import CityCutPreview from './CityCutPreview'
import { cityCentre, inFrame, type CityCut, type CityJob, blockDimensions, blockSizes, type MinecraftJob, type MinecraftReply } from './minecraftExport'
import { regionSurface, riverPixels } from './regionSurface'
import type { ElevationRaster } from './elevationRaster'
import { useElevationPreview } from './useElevationPreview'

type Props = Pick<MinecraftJob, 'frame' | 'origin' | 'masks' | 'rivers' | 'palette' | 'source'> & {
  elevation: Exclude<MinecraftJob['elevation'], MessagePort> | ((size: number) => MessagePort)
  filename: string
}

function Selection({ elevation, frame, palette, masks, rivers, water }: Props & { water: boolean }) {
  const { min, max, sea } = palette
  const [data, setData] = useState<{ raster: ElevationRaster; water: Uint8Array } | null>(null)
  const style = useMemo(() => ({ water: data?.water, shade: true, contours: false }), [data])
  const image = useElevationPreview(data?.raster ?? null, min, max, sea, false, undefined, style)
  useEffect(() => {
    let active = true
    const size = 256
    const input = typeof elevation === 'function' ? elevation(size) : elevation
    regionSurface({ frame, size, elevation: input, palette: { min, max, sea }, masks: water ? masks : undefined })
      .then(({ raster, ctx, lake, ocean }) => {
        if (!active) return
        const channels = water && rivers ? riverPixels(ctx, frame, rivers) : null
        const mask = Uint8Array.from(raster.values, (z, i) => {
          if (ocean ? ocean[i] : z < sea) return 1
          return lake?.[i] || channels?.[4 * i + 3] ? 2 : 0
        })
        setData({ raster, water: mask })
      }).catch(() => { if (active) setData(null) })
    return () => { active = false; if (input instanceof MessagePort) input.close() }
  }, [elevation, frame, min, max, sea, masks, rivers, water])
  return image && <img className="h-full w-full object-contain" src={image.url} alt="" />
}

type Start = Props | { origin: MinecraftJob['origin']; cityKey: string }

function landscape({ sheet, key, plan }: CityCut, origin: MinecraftJob['origin']): Props {
  const { frame, raster, rivers, mask, sea, widths, lakeLevels, spacing } = sheet
  let min = sea, max = sea
  for (const value of raster.values) { min = Math.min(min,value); max = Math.max(max,value) }
  return { origin, frame, elevation: raster, rivers, masks: { pixels: mask, width: raster.width, height: raster.height },
    palette: { min, max, sea }, source: { widths, levels: lakeLevels, spacing, tier: plan.tile.tier_id,
      revision: plan.tile.parent }, filename: key + '-region' }
}

export default function MinecraftPanel(props: Start) {
  const { t } = useTranslation('map')
  const { world, planet, branch } = props.origin
  const direct = 'cityKey' in props
  const [urban, setUrban] = useState(direct)
  const [selected, setSelected] = useState(direct ? props.cityKey : '')
  const [centre, setCentre] = useState({ east: 0, north: 0 })
  const [size,setSize] = useState(512)
  const catalog = useCityCatalog(planet ? world ?? undefined : undefined, branch)
  const cities = catalog.data?.cities.filter(c => c.planet === planet && c.tile?.window &&
    (direct ? c.settlement_key === props.cityKey : inFrame(c,props.frame))) ?? []
  const directory = useQuery({
    queryKey: ['region-directory',world,planet,branch],
    enabled: cities.length > 0,
    retry: false, staleTime: 60000,
    queryFn: () => api.getRegionCandidates(world!,planet!,branch),
  })
  const index = directory.data
  const choices = cities.filter(c => index && matchesCityWindow(c.tile, index.parent, index.windows[c.tile!.window!]))
  const entry = choices.find(c => c.settlement_key === selected) ?? choices[0]
  const id = entry?.settlement_key
  const digest = entry?.tile?.window
  const city = useQuery({
    queryKey: ['minecraft-cut',world,planet,branch,id,entry?.content_sha256,digest,index?.parent],
    enabled: !!id && (urban || direct),
    staleTime: 60000, retry: false,
    queryFn: async (): Promise<CityCut> => {
      const row = index!.windows[digest!]
      const [plan, bytes, meta] = await Promise.all([
        api.getCityPlan(world!,id!,branch),api.getRegionSheet(world!,planet!,digest!,branch),
        api.getMapMeta(world!,planet!,branch),
      ])
      if (!meta.radius_km || meta.radius_km <= 0 || !plan || plan.planet !== planet || !plan.anchor.pixel?.every(Number.isFinite) ||
          !/^[0-9a-f]{64}$/.test(plan.content_sha256 ?? "") || !compatibleCityPlan(plan, entry, index!.parent,row)) {
        throw new Error('Unmatched city')
      }
      const sheet = decodeSheet(bytes,planet!,index!.parent,{ ...row,digest:digest!,bytes:0,tiles:[] },meta.radius_km)
      if (plan.tile.shape?.[0] !== sheet.raster.height || plan.tile.shape[1] !== sheet.raster.width)
        throw new Error('Mismatched city grid')
      return { key:id!, plan, sheet }
    },
  })
  const cut = city.data
  const regional = useMemo(() => direct && cut ? landscape(cut, props.origin) : null, [direct,cut,props.origin])
  const base = direct ? regional : props
  const pending = catalog.isFetching || directory.isFetching || city.isFetching
  const failed = catalog.isError || (cities.length > 0 && directory.isError) || (urban && city.isError)
  return <div className="mt-3">
    <div className="grid grid-cols-2 gap-2">
      {[true,false].map(isCity => <button key={String(isCity)} type="button" data-testid={isCity ? 'mc-city' : 'mc-landscape'}
        onClick={() => setUrban(isCity)} aria-pressed={urban === isCity} disabled={isCity ? !id : !base}
        className="rounded-lg border border-space-border px-3 py-2 text-left transition hover:border-space-muted aria-pressed:border-neon-cyan/60 aria-pressed:bg-neon-cyan/10 aria-pressed:text-neon-cyan disabled:opacity-50">
        <span className="flex items-center gap-1.5 font-semibold"><AtlasIcon className="size-4" name={isCity?'city':'globe'}/>
          {t(isCity?'minecraft.city':'minecraft.landscape')}</span>
        <span className="mt-1 block text-xs text-gray-400">{t(isCity?'minecraft.streets':'minecraft.scenery')}</span>
      </button>)}
    </div>
    {(!id || (urban && !cut) || failed) && <div role="status" className="mt-2 text-xs leading-5 text-space-muted">
      {t(pending ? 'minecraft.checking' : failed ? 'minecraft.mismatch' : 'minecraft.unavailable')}
      {failed && <button type="button" className="ml-2 text-neon-cyan" onClick={() => {
        if (catalog.isError) void catalog.refetch()
        else if (directory.isError) void directory.refetch()
        else void city.refetch()
      }}>{t('common:action.retry')}</button>}
    </div>}
    {urban && choices.length > 1 && <select className="atlas-field mt-2 w-full" value={id}
      aria-label={t('city.cityList')} onChange={e => { setSelected(e.target.value); setCentre({east:0,north:0}) }}>
      {choices.map(c => <option key={c.settlement_key} value={c.settlement_key}>{c.settlement.name || c.settlement_key}</option>)}
    </select>}
    {base && (!urban || (cut && !failed)) && <Options {...base} key={urban ? id : 'region'} cut={urban ? cut : undefined}
      centre={centre} move={(east,north) => setCentre({east,north})} citySize={size} setCitySize={setSize} />}
  </div>
}

function Options(props: Props & { cut?: CityCut; centre: {east: number; north:number}; move: (east:number, north:number) => void
  citySize: number; setCitySize: (size:number) => void }) {
  const { cut, centre, move, citySize, setCitySize } = props
  const { frame, origin, elevation, masks, palette, rivers, source, filename } = props
  const { t } = useTranslation('map')
  const [regionSize, setRegionSize] = useState(512)
  const size = cut ? citySize : regionSize
  const setSize = cut ? setCitySize : setRegionSize
  const location = cut && cityCentre(cut,size,centre.east,centre.north)
  const [trees, setTrees] = useState(true)
  const [climate, setClimate] = useState(true)
  const [water, setWater] = useState(true)
  const [exaggeration, setExaggeration] = useState(16)
  const [state, setState] = useState<MinecraftReply | null>(null)
  const [preview, setPreview] = useState('')
  const task = useRef<Worker | null>(null)
  const result = state?.status === 'done' ? state : null
  const busy = !!state && !result && state.status !== 'error'
  const { width, height, dx, dy } = cut ? { width:size, height:size,dx:1,dy:1 } : blockDimensions(frame, size)
  const valid = cut ? !!location : Math.min(width, height) >= 16
  const hasWater = Boolean(masks || rivers?.segs.length)
  const hasClimate = !!source.climate
  const approximateLakes = !source.levels && masks && ('pixels' in masks ? masks.pixels.includes(2) : true)
  const name = (cut ? cut.key + "-city" : filename) + '-java-' + width + 'x' + height + '.zip'
  useEffect(() => () => { task.current?.terminate(); task.current = null }, [])
  useEffect(() => {
    if (!result) return
    const url = URL.createObjectURL(result.preview)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [result])

  function stop(next: MinecraftReply | null = null) {
    task.current?.terminate()
    task.current = null
    setState(next)
  }
  function start() {
    if (task.current || !valid) return
    try {
      const worker = new Worker(new URL('./minecraftExport.worker.ts', import.meta.url), { type: 'module' })
      task.current = worker
      worker.onmessageerror = worker.onerror = () => {
        if (worker === task.current) stop({ status: 'error' })
      }
      worker.onmessage = ({ data }: MessageEvent<MinecraftReply>) => {
        if (worker !== task.current) return
        if (data.status === 'done' || data.status === 'error') stop(data)
        else setState(data)
        if (data.status === 'done') downloadBlob(data.file, name)
      }
      const runtime = new URL(import.meta.env.BASE_URL + __PLAYGROUND_RUNTIME_PATH__, document.baseURI).href
      setState({ status: 'loading' })
      if (cut && location) {
        worker.postMessage({ ...cut, ...location, origin, runtime, size, trees } satisfies CityJob)
        return
      }
      const input = typeof elevation === 'function' ? elevation(size) : elevation
      worker.postMessage({ size, frame, origin, palette, runtime, elevation: input, rivers, masks, source,
        trees, climate: climate && hasClimate, water: water && hasWater, exaggeration } satisfies MinecraftJob,
      input instanceof MessagePort ? [input] : [])
    } catch { stop({ status: 'error' }) }
  }

  return <div className="mt-4">
    {cut ? <>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <strong className="truncate text-white">{cut.plan.settlement.name || cut.key}</strong>
        <span className="shrink-0 text-xs text-neon-cyan">{t('minecraft.area',{size})}</span>
      </div>
      <CityCutPreview cut={cut} size={size} east={location?.east ?? 0} north={location?.north ?? 0}
        disabled={busy} move={(x,y) => { setState(null); move(x,y) }}/>
      <p className="text-xs leading-5 text-gray-300">{t('minecraft.cityNote',{n:+cut.sheet.spacing.toPrecision(4)})}</p>
    </> : <div className="flex items-center gap-4 rounded-lg border border-space-border bg-space-surface/60 p-3">
      <div className="size-24 w-[34%] shrink-0 overflow-hidden rounded bg-black/25">
        {result && preview ? <img alt={t('minecraft.preview')} className="h-full w-full object-contain" src={preview} /> : <Selection {...props} water={water && hasWater} />}
      </div>
      <div className="min-w-0 text-xs leading-5 text-gray-300">
        <strong className="block text-sm text-white">Java Edition · 1.20.4</strong>
        <p>{t('minecraft.extent',{ x:+frame.extentKmX.toPrecision(4), y:+frame.extentKmY.toPrecision(4) })}</p>
        <p>{exaggeration ? t('minecraft.fit',{ n:exaggeration }) : t('minecraft.full')}</p>
        {source.spacing && <p>{t('minecraft.spacing', { n: +source.spacing.toPrecision(4) })}</p>}
        {valid && <p className="text-neon-cyan">{t('minecraft.pitch', { x: +dx.toPrecision(4), y: +dy.toPrecision(4) })}</p>}
      </div>
    </div>}
    <details className="my-2">
    <summary className="cursor-pointer py-2 text-xs font-semibold text-neon-cyan">{t('minecraft.advanced')}</summary>
    <fieldset disabled={busy} onChange={() => setState(null)} className="space-y-3 py-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs">{t(cut?'minecraft.width':'minecraft.blocks')}</span>
        <div className="flex gap-1">{blockSizes.map(n => <button key={n} type="button" aria-pressed={size === n}
          data-testid={'mc-' + n} className={'atlas-tool-button px-3 ' + (size === n ? 'bg-neon-cyan/15 text-neon-cyan' : '')}
          onClick={() => { setSize(n); setState(null) }}>{n}</button>)}</div>
      </div>
      {cut && size === 1024 && <p className="text-xs leading-5 text-amber-200">{t('minecraft.largeCity')}</p>}
      {!cut && <><label className="flex items-center justify-between gap-2 text-xs">{t('minecraft.vertical')}
        <select className="min-w-0 rounded border border-space-border bg-space-surface px-2 py-2" data-testid="mc-exaggeration" value={exaggeration}
          onChange={e => setExaggeration(Number(e.target.value))}>
          {[1, 2, 4, 8, 16, 32, 64].map(n => <option value={n} key={n}>{t('minecraft.fit', { n })}</option>)}
          <option value={0}>{t('minecraft.full')}</option>
        </select>
      </label>
      {(exaggeration === 0 || exaggeration > 4) && <p className="text-xs text-amber-200">{t('minecraft.steep')}</p>}</>}
      <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs">
        <label><input type="checkbox" className="accent-neon-cyan" checked={trees} onChange={e => setTrees(e.target.checked)} /> {t('minecraft.trees')}</label>
        {!cut && <><label className={hasClimate ? '' : 'text-gray-500'}><input type="checkbox" className="accent-neon-cyan" checked={climate && hasClimate}
          disabled={!hasClimate} onChange={e => setClimate(e.target.checked)} /> {t('minecraft.climate')}</label>
        <label className={hasWater ? '' : 'text-gray-500'}><input type="checkbox" className="accent-neon-cyan" checked={water && hasWater}
          disabled={!hasWater} onChange={e => setWater(e.target.checked)} /> {t('minecraft.water')}</label></>}
      </div>
      <button type="button" className="text-xs text-neon-cyan" onClick={() => {
        setState(null); setSize(512); setTrees(true); setClimate(true); setWater(true); setExaggeration(16)
        if (cut) move(0,0)
      }}>{t('minecraft.reset')}</button>
    </fieldset>
    </details>
    <div className="space-y-1 border-t border-space-border pt-2 text-xs leading-5 text-gray-400">
      {!cut && <>{!hasClimate && <p>{t(source.pending ? 'minecraft.waitClimate' : 'minecraft.noClimate')}</p>}
      {!hasWater ? <p>{t('minecraft.noWater')}</p> : water && <p>{t(origin.water_mode === 'strict' ? 'minecraft.strict' : 'minecraft.display')}</p>}
      {water && approximateLakes && <p>{t('minecraft.approximate')}</p>}</>}
      <p>{t('minecraft.outsideVoid')} {!cut && t('minecraft.note')}</p>
      <p>{t('minecraft.install')}</p>
    </div>
    <div role="status" className="my-3 text-xs leading-5 text-gray-300">
      {!valid ? t(cut?'minecraft.noRoom':'minecraft.narrow') : result ? t('minecraft.done', { size: (result.file.size / 1048576).toFixed(1),
        scale: result.scale, factor: +(dx / result.scale).toFixed(2), spawn: result.spawn.join(', ') }) : state?.status === 'chunks' ? t('minecraft.chunks', { n: state.percent })
        : state?.status === 'loading' ? t('minecraft.loading') : state?.status === 'terrain' ? t('minecraft.terrain')
        : state?.status === 'packing' ? t('minecraft.packing') : state?.status === 'error' ? t(state.reason === 'height' ? 'minecraft.tooHigh' : state.reason === 'empty' ? 'minecraft.empty' : 'minecraft.error')
        : t('minecraft.ready', { width, height })}
    </div>
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-space-muted">Java 1.20.4 · {t('minecraft.mode')}</span>
      {busy ? <button className="atlas-tool-button" onClick={() => stop()}>{t('mapExport.cancel')}</button>
        : <button data-testid="mc-download" disabled={!valid || (!cut && climate && source.pending)}
          className="rounded-lg bg-neon-cyan px-4 py-2 font-semibold text-gray-950 disabled:opacity-40"
          onClick={result ? () => downloadBlob(result.file, name) : start}>
          {t(result ? 'minecraft.again' : 'minecraft.download')}
        </button>}
    </div>
  </div>
}
