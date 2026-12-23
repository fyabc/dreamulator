import { afterEach, expect, it, vi } from 'vitest'
import type { ExploreInitMessage, ExploreWorkerReply, ExploreWorkerRequest } from '../viewers/explore/exploreTileProtocol'
import { readElevationPng } from '../viewers/packs/elevationRaster'

vi.mock('../viewers/packs/elevationRaster', async importOriginal => ({
  ...await importOriginal<typeof import('../viewers/packs/elevationRaster')>(),
  readElevationPng: vi.fn(),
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
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(1234))
  await send(truth)
  await send(init)
  expect(readElevationPng).toHaveBeenCalledExactlyOnceWith(truth.blob, truth.minM, truth.maxM)
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'ready', stats: expect.objectContaining({ truthReady: true }),
  }))
  expect(await probe()).toBe(1234)
})

it('serves exchange heights while truth is unavailable and upgrades when it arrives', async () => {
  const { send, probe } = await startWorker()
  vi.mocked(readElevationPng).mockResolvedValueOnce(raster(45)).mockResolvedValueOnce(raster(1234))
  await send(init)
  expect(await probe()).toBe(45)
  await send(truth)
  expect(await probe()).toBe(1234)
})

it('keeps truth active if the exchange decode finishes last', async () => {
  const { send, probe } = await startWorker()
  let finish!: (data: ReturnType<typeof raster>) => void
  const delayed = new Promise<ReturnType<typeof raster>>(resolve => { finish = resolve })
  vi.mocked(readElevationPng).mockReturnValueOnce(delayed).mockResolvedValueOnce(raster(1234))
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
