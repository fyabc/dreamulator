import { afterEach, expect, it, vi } from 'vitest'
import type { ExploreInitMessage, ExploreWorkerReply, ExploreWorkerRequest } from '../viewers/explore/exploreTileProtocol'
import { meshArrays } from '../viewers/explore/exploreTileProtocol'
import { paletteStamp, persistentKey, sourceStamp, truthStamp, windowStamp } from './exploreTileIdentity'
import { validTile } from './exploreTileStore'
import { shadeTile, type ShadeInput } from './exploreShade'
import { readElevationCodes, readElevationPng } from '../viewers/packs/elevationRaster'

vi.mock('../viewers/packs/elevationRaster', async importOriginal => ({
  ...await importOriginal<typeof import('../viewers/packs/elevationRaster')>(),
  readElevationPng: vi.fn(),
  readElevationCodes: vi.fn(),
}))

const init: ExploreInitMessage = {
  type: 'init', exchangeBlob: new Blob(), elevMinM: -100, elevMaxM: 100, seaLevelM: 0, radiusKm: 6371,
  cellIdMap: new Uint32Array(1), cellMapWidth: 1, cellMapHeight: 1,
  cells: {
    ids: new Uint32Array(1), elevation: new Float32Array(1), land: new Uint8Array(1),
    lake: new Uint8Array(1), ice: new Float32Array(1), biome: ['grassland'],
    temperature: new Float32Array(1), precipitation: new Float32Array(1),
  },
  tables: { reflectance: {}, whittaker: {} }, repoUrl: null, statusUrl: null,
  sources: { browserTiles: [], preferBrowser: false }, tier: '30m',
}
const truth = { type: 'truth', blob: new Blob(), minM: -1000, maxM: 64535 } as const
const raster = (heightM: number) => ({
  width: 2, height: 2, values: new Float32Array(4).fill(heightM), depth: 16 as const,
})

const codedRaster = (heightM: number) => ({
  width: 2, height: 2, values: new Uint16Array(4).fill(heightM - truth.minM), depth: 16 as const,
})

async function startWorker() {
  const postMessage = vi.fn<(reply: ExploreWorkerReply) => void>()
  const scope: { postMessage: typeof postMessage; onmessage?: (event: { data: ExploreWorkerRequest }) => Promise<void> } = { postMessage }
  vi.stubGlobal('self', scope)
  await import('./exploreTiles.worker')
  const send = (data: ExploreWorkerRequest) => scope.onmessage!({ data })
  const probe = async () => {
    await send({ type: 'probe', id: 1, lat: 0, lon: 0 })
    const calls = postMessage.mock.calls
    const reply = calls[calls.length - 1]?.[0]
    if (reply?.type !== 'result') throw Error(JSON.stringify(reply))
    return new Float32Array(reply.buffer)[0]
  }
  return { postMessage, send, probe }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.resetModules()
})

it('uses the truth scale before mesh initialization and skips the exchange decode', async () => {
  const { send, postMessage, probe } = await startWorker()
  vi.mocked(readElevationCodes).mockResolvedValueOnce(codedRaster(1234))
  await send(truth)
  await send(init)
  expect(readElevationPng).not.toHaveBeenCalled()
  expect(readElevationCodes).toHaveBeenCalledExactlyOnceWith(truth.blob, truth.minM, truth.maxM)
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'ready', stats: expect.objectContaining({ truthReady: true }),
  }))
  expect(await probe()).toBe(1234)
})

it('samples both sides of the date line continuously and wraps repeated longitudes', async () => {
  const { send, postMessage } = await startWorker()
  vi.mocked(readElevationCodes).mockResolvedValueOnce({
    width: 2, height: 2, values: Uint16Array.of(1001, 1003, 1005, 1007), depth: 16,
  })
  await send(truth)
  await send(init)
  for (const [id, lon] of [-180, 180, 540, -540, 0, 90].entries()) {
    await send({ type: 'probe', id, lat: 0, lon })
    const reply = postMessage.mock.calls.map(([r]) => r).find(r => r.type === 'result' && r.id === id)
    if (reply?.type !== 'result') throw Error(JSON.stringify(reply))
    expect(new Float32Array(reply.buffer)[0]).toBe(lon === 90 ? 5 : 4)
  }
})

it('serves exchange heights while truth is unavailable and upgrades when it arrives', async () => {
  const { send, probe } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  vi.mocked(readElevationCodes).mockResolvedValueOnce(codedRaster(1234))
  await send(init)
  expect(await probe()).toBe(45)
  await send(truth)
  expect(await probe()).toBe(1234)
})

it('keeps truth active if the exchange decode finishes last', async () => {
  const { send, probe } = await startWorker()
  let finish!: (data: ReturnType<typeof raster>) => void
  const delayed = new Promise<ReturnType<typeof raster>>(resolve => { finish = resolve })
  vi.mocked(readElevationPng).mockReturnValueOnce(delayed)
  vi.mocked(readElevationCodes).mockResolvedValueOnce(codedRaster(1234))
  const starting = send(init)
  await send(truth)
  finish(raster(45))
  await starting
  expect(await probe()).toBe(1234)
})

it.each([true, false])('reloads only if a tile used the coarse fallback (waitRefine=%s)', async waitRefine => {
  vi.useFakeTimers()
  const refinement = await import('../viewers/explore/exploreRefinement')
  vi.spyOn(refinement, 'exploreCoverage').mockReturnValueOnce([{
    id: 'local', lonMin: -1, lonMax: 1, latMin: -1, latMax: 1, load: async () => raster(90),
  }])
  const { send, postMessage } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  await send(init)
  await send({ type: 'probe', id: 1, lat: 0, lon: 0, waitRefine })
  await vi.runAllTimersAsync()
  const replies = postMessage.mock.calls.map(([reply]) => reply)
  const result = replies.find(reply => reply.type === 'result')
  if (result?.type !== 'result') throw Error(JSON.stringify(replies))
  expect(new Float32Array(result.buffer)[0]).toBe(waitRefine ? 90 : 45)
  expect(replies.filter(reply => reply.type === 'repoWindow')).toHaveLength(waitRefine ? 0 : 1)
})

it('reuses each projected land vertex for the refinement weight and the terrain normal', async () => {
  const refinement = await import('../viewers/explore/exploreRefinement')
  const project = vi.spyOn(refinement, 'explorePixelAtOffset')
  vi.spyOn(refinement, 'exploreCoverage').mockReturnValueOnce([{
    id: 'local', lonMin: -1, lonMax: 1, latMin: -1, latMax: 1, load: async () => raster(90),
  }])
  const { send, postMessage } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  await send(init)
  const job = { x: 0, y: 0, level: 10, west: -0.001, east: 0.001, south: -0.001, north: 0.001,
    width: 3, height: 3, waitRefine: true }
  // Start with a cold height cache so a second projection pass would be visible.
  project.mockClear()
  await send({ type: 'terrainMesh', id: 2, ...job })
  const reply = postMessage.mock.calls.map(([r]) => r).find(r => r.type === 'result' && r.id === 2)
  if (reply?.type !== 'result') throw Error(JSON.stringify(reply))
  const header = new DataView(reply.buffer)
  expect(header.getFloat64(0, true)).toBe(90)
  expect(header.getFloat64(8, true)).toBe(90)
  expect(project).toHaveBeenCalledTimes(job.width * job.height)
})

it('keeps weighted native heights and the unrounded depth of a shallow shoreline', async () => {
  const refinement = await import('../viewers/explore/exploreRefinement')
  vi.spyOn(refinement, 'exploreCoverage').mockReturnValueOnce([
    { id: 'top', lonMin: -1, lonMax: 1, latMin: -1, latMax: 1,
      nativeWeight: () => 0.25, load: async () => raster(2) },
    { id: 'base', lonMin: -1, lonMax: 1, latMin: -1, latMax: 1, load: async () => raster(-2) },
  ])
  const { send, postMessage } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  await send(init)
  const job = { x: 0, y: 0, level: 10, west: -0.001, east: 0.001, south: -0.001, north: 0.001,
    width: 3, height: 3, waitRefine: true }
  await send({ ...job, id: 1, type: 'terrainMesh' })
  const reply = postMessage.mock.calls.map(([r]) => r).find(r => r.type === 'result')
  if (reply?.type !== 'result') throw Error(JSON.stringify(reply))
  const mesh = meshArrays(reply.buffer, 9)
  expect(new DataView(reply.buffer).getFloat64(8, true)).toBe(0)
  // One metre below the sea surface, inside the 2.5 metre reflection ramp.
  expect(mesh.waterMask).toEqual(new Uint8Array(9).fill(102))
})

it('returns compact mesh copies and replaces cached land when truth reveals water', async () => {
  const { send, postMessage } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  vi.mocked(readElevationCodes).mockResolvedValueOnce(codedRaster(-12))
  await send(init)
  const mesh = async (id: number) => {
    await send({ type: 'terrainMesh', id, x: 0, y: 0, level: 10,
      west: -0.001, east: 0.001, south: -0.001, north: 0.001, width: 65, height: 65 })
    const result = postMessage.mock.calls.map(([r]) => r).find(r => r.type === 'result' && r.id === id)
    if (result?.type !== 'result') throw Error(JSON.stringify(result))
    return result.buffer
  }
  const first = await mesh(1)
  const n = 65 * 65
  expect(first.byteLength).toBe(76 + 8 * n + 1)
  expect(meshArrays(first, n).waterMask).toEqual(Uint8Array.of(0))
  const copy = structuredClone(first, { transfer: [first] })
  expect(new Uint8Array(await mesh(2))).toEqual(new Uint8Array(copy))
  await send(truth)
  const water = await mesh(3)
  expect(new DataView(water).getFloat64(0, true)).toBe(0)
  expect(meshArrays(water, n).waterMask).toEqual(Uint8Array.of(1))
})

const imageJob = { type: 'imagery', x: 0, y: 0, level: 10,
  west: -0.001, east: 0.001, south: -0.001, north: 0.001, width: 8, height: 8 } as const

function mockShader() {
  const samples: ShadeInput[] = []
  class Shader {
    onmessage!: (event: { data: ReturnType<typeof shadeTile> }) => void
    onerror!: (event: Event) => void
    terminate = vi.fn()
    postMessage(input: ShadeInput, transfer: Transferable[]) {
      samples.push(structuredClone(input, { transfer }))
      expect(input.finalM.byteLength).toBe(0)
    }
  }
  const child = new Shader()
  vi.stubGlobal('Worker', vi.fn(() => child))
  return { child, samples }
}

it('keeps a narrow island at the same longitude across orbital film tiles and isolates the overview cache', async () => {
  const { child, samples } = mockShader()
  const { send } = await startWorker()
  // A strip midway between two coarse samples, inside the western child.
  const width = 32768
  const values = new Float32Array(width * 2).fill(-80)
  for (const row of [0, 1]) {
    const center = row * width + width / 2 + 34 * 8
    values.fill(80, center - 5, center + 5)
  }
  vi.mocked(readElevationPng).mockResolvedValueOnce({ width, height: 2, depth: 16, values })
  await send(init)
  async function mask(level: number, filmCoast: boolean) {
    const id = samples.length + 1
    const span = Math.PI / 2 ** level
    const job = send({ ...imageJob, id, level, filmCoast, width: 256, height: 32,
      west: 0, east: span, north: 0, south: -span })
    await vi.waitFor(() => expect(samples).toHaveLength(id))
    const sample = samples[id - 1]
    const row = sample.landMask.slice(0, 256)
    child.onmessage({ data: shadeTile(sample) })
    await job
    return row
  }
  const overview = await mask(4, false)
  const parent = await mask(4, true)
  const childMask = await mask(5, true)
  expect(overview[68]).toBe(0)
  expect(parent[68]).toBe(1)
  expect(childMask[136]).toBe(1)
  expect(parent.indexOf(1) * 2).toBe(childMask.indexOf(1))
})

it('keeps delayed shade replies paired with their requests across a palette change', async () => {
  const { child, samples } = mockShader()
  const { send, postMessage } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  await send({ ...init, cells: { ...init.cells, elevation: Float32Array.of(45) } })
  const first = send({ ...imageJob, id: 1 })
  await vi.waitFor(() => expect(samples).toHaveLength(1))
  await send({ type: 'tables', tables: { reflectance: { grassland: [0, 1, 0] }, whittaker: {} } })
  const second = send({ ...imageJob, id: 2 })
  await vi.waitFor(() => expect(samples).toHaveLength(2))
  const [old, current] = samples.map(shadeTile)
  expect(old.rgba).not.toEqual(current.rgba)
  child.onmessage({ data: old })
  child.onmessage({ data: current })
  await Promise.all([first, second])
  await send({ ...imageJob, id: 3 })
  const results = postMessage.mock.calls.flatMap(([r]) => r.type === 'result' ? [[r.id, new Uint8Array(r.buffer)]] : [])
  expect(results).toEqual([[1, old.rgba], [2, current.rgba], [3, current.rgba]])
  expect(samples).toHaveLength(2)
})

it('bounds queued tiles and resamples lost transfers locally when the child fails', async () => {
  const { child, samples } = mockShader()
  const { send, postMessage } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(-12))
  await send(init)
  const jobs = Array.from({ length: 13 }, (_, id) => send({ ...imageJob, x: id, id }))
  await vi.waitFor(() => expect(samples).toHaveLength(12))
  await jobs[12]
  child.onerror(new Event('error'))
  await Promise.all(jobs)
  expect(child.terminate).toHaveBeenCalledOnce()
  const results = postMessage.mock.calls.flatMap(([r]) => r.type === 'result' ? [new Uint8Array(r.buffer)] : [])
  expect(results).toHaveLength(13)
  const expected = shadeTile(samples[0]).rgba
  for (const result of results) expect(result).toEqual(expected)
})

it('keys tiles by actual source content and only applies palette changes to imagery', async () => {
  const cells = sourceStamp(init)
  const elevation = truthStamp(new Blob(['terrain']), -50, 100)
  const colors = paletteStamp(init.tables)
  const other = paletteStamp({ ...init.tables, whittaker: { desert: '#987654' } })
  const job = { ...imageJob, id: 1 }
  const mesh = { ...job, type: 'terrainMesh' as const }
  const frame = { centerLat: 0, centerLon: 0, radiusKm: 6371, extentKmX: 1, extentKmY: 1 }
  const window = (value: number) => windowStamp('0/1/2', frame, 1, 1, Float32Array.of(value))
  const key = await persistentKey(job, cells, elevation, colors, [window(0)])
  expect(key).toBeTruthy()
  expect(await persistentKey({ ...job, filmCoast: true }, cells, elevation, colors, [window(0)])).not.toBe(key)
  expect(await persistentKey({ ...job, id: 22 }, cells, elevation, colors, [window(0)])).toBe(key)
  expect(await persistentKey(job, cells, elevation, colors, [window(1)])).not.toBe(key)
  expect(await persistentKey(job, cells, elevation, other, [window(0)])).not.toBe(key)
  expect(await persistentKey(mesh, cells, elevation, colors, [])).toBe(await persistentKey(mesh, cells, elevation, other, []))
  expect(await persistentKey({ ...job, noRefine: true }, cells, elevation, colors, [])).toBeUndefined()
  expect(await persistentKey(job, cells, elevation, colors, [Promise.resolve(null)])).toBeUndefined()
  expect(await cells).not.toBe(await sourceStamp({ ...init, cacheScope: 'another-world' }))
  expect(await cells).not.toBe(await sourceStamp({ ...init, cells: { ...init.cells, ice: Float32Array.of(1) } }))
  expect(await elevation).not.toBe(await truthStamp(new Blob(['terrain']), -50, 101))
  expect(await elevation).not.toBe(await truthStamp(new Blob(['other']), -50, 100))
})

it('rejects incomplete imagery, incompatible mesh layouts and nonfinite bounds', () => {
  expect(validTile('imagery', new ArrayBuffer(256 * 256 * 4))).toBe(true)
  expect(validTile('imagery', new ArrayBuffer(256 * 256 * 4 - 1))).toBe(false)
  for (const mask of [1, 65 * 65]) {
    const buffer = new ArrayBuffer(76 + 65 * 65 * 8 + mask)
    expect(validTile('terrainMesh', buffer)).toBe(false)
    const header = new DataView(buffer)
    header.setUint32(72, 65 * 65, true)
    expect(validTile('terrainMesh', buffer)).toBe(true)
    header.setFloat64(0, NaN, true)
    expect(validTile('terrainMesh', buffer)).toBe(false)
  }
})

it('keeps exchange and pending refinement out of the persistent cache', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('indexedDB', {})
  const { ExploreTileStore } = await import('./exploreTileStore')
  const write = vi.spyOn(ExploreTileStore.prototype, 'write').mockImplementation(() => {})
  const refinement = await import('../viewers/explore/exploreRefinement')
  let finish!: (data: ReturnType<typeof raster>) => void
  const delayed = new Promise<ReturnType<typeof raster>>(resolve => { finish = resolve })
  vi.spyOn(refinement, 'exploreCoverage').mockReturnValueOnce([{
    id: 'local', lonMin: -1, lonMax: 1, latMin: -1, latMax: 1, load: () => delayed,
  }])
  const { send } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  vi.mocked(readElevationCodes).mockResolvedValueOnce(codedRaster(60))
  await send({ ...init, cacheScope: 'demo' })
  await send({ ...imageJob, id: 1, west: 1, east: 1.01 })
  await send(truth)
  await send({ ...imageJob, id: 2 })
  expect(write).not.toHaveBeenCalled()
  finish(raster(100))
  await send({ ...imageJob, id: 3, x: 1, waitRefine: true })
  expect(write).toHaveBeenCalledTimes(1)
  await vi.runAllTimersAsync()
})

it.each(['land','lake','river','depression','sea'] as const)('uses the joint %s for ground, point info and vegetation', async kind => {
  const { flightField } = await import('../viewers/explore/flightSurface')
  const refinement = await import('../viewers/explore/exploreRefinement')
  const frame = {centerLat:0,centerLon:0,radiusKm:6371,extentKmX:6,extentKmY:6}
  const field = flightField({
    frame, sea:0, spacing:30, raster:raster(kind==='depression'||kind==='sea'?-1:75), mask:new Uint8Array(4).fill(kind==='lake'?2:kind==='sea'?1:0),
    lakeLevels:new Float32Array(4).fill(96), widths:[600],
    rivers:{segs:kind==='river'?[[[-2,0],[2,0]]]:[],regimes:[0],flows:[4000],flowMax:4000},
  })
  vi.spyOn(refinement,'exploreCoverage').mockReturnValueOnce([{
    id:'flight/one',lonMin:-1,lonMax:1,latMin:-1,latMax:1,frame,flight:async()=>field,
  }])
  const {send,postMessage}=await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45))
  await send({...init,cells:{...init.cells,biome:['temperate_deciduous_forest'],elevation:Float32Array.of(100),land:Uint8Array.of(1)}})
  await send({type:'probe',id:1,lat:0,lon:0,waitRefine:true})
  await send({type:'cover',id:2,lat:0,lon:0,radiusKm:0.12})
  const results=postMessage.mock.calls.flatMap(([r])=>r.type==='result'?[new Float32Array(r.buffer)]:[])
  expect(results[0][7]).toBe(Number(kind==='sea'))
  if (kind === 'depression' || kind === 'sea') {
    expect(results[0][0]).toBe(-1)
    await send({ type:'terrainMesh', id:3, x:0, y:0, level:16, west:-0.00001, east:0.00001,
      south:-0.00001, north:0.00001, width:3, height:3, waitRefine:true })
    const reply = postMessage.mock.calls.map(([r]) => r).find(r => r.type === 'result' && r.id === 3)
    if (reply?.type !== 'result') throw Error(JSON.stringify(reply))
    expect(meshArrays(reply.buffer, 9).waterMask).toEqual(kind === 'sea' ? new Uint8Array(9).fill(102) : Uint8Array.of(0))
    return
  }
  expect(results[0][0]).toBe(kind==='lake'?96:75)
  expect(results[0][2]).toBe(Number(kind==='lake'))
  expect(results[0][4]).toBe(kind==='river'?600:0)
  if(kind==='land') expect(results[1].length).toBeGreaterThan(0)
  else expect(results[1].length).toBe(0)
})
