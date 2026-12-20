export const latentBatchSizes = [1, 2, 4, 8] as const
export type LatentBatchSize = typeof latentBatchSizes[number]

export function isLatentBatchSize(value: unknown): value is LatentBatchSize {
  return latentBatchSizes.some(batch => batch === value)
}

// A sample is the warm milliseconds per tile. null marks a failed batch.
type BatchTimings = Partial<Record<LatentBatchSize, number | null>>

export function terrainBatchProfileKey(hash: string, adapter: GPUAdapter) {
  const info = adapter.info
  if (!info || !(info.vendor || info.architecture || info.device || info.description)) return
  return 'dreamulator-terrain-batch-v1:' + JSON.stringify([
    __GIT_COMMIT__, __APP_VERSION__, typeof navigator === 'undefined' ? '' : navigator.userAgent, hash,
    info.vendor, info.architecture, info.device, info.description,
  ])
}

function readTimings(key: string): BatchTimings {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as BatchTimings | null
    const timings: BatchTimings = {}
    for (const batch of latentBatchSizes) {
      const sample = saved?.[batch]
      if (sample === null || (typeof sample === 'number' && Number.isFinite(sample) && sample > 0)) {
        timings[batch] = sample
      }
    }
    return timings
  } catch {
    return {}
  }
}

export function chooseTerrainBatch(key: string): LatentBatchSize {
  const timings = readTimings(key)
  let best: LatentBatchSize = 1
  let fastest = Infinity
  for (const batch of latentBatchSizes) {
    const sample = timings[batch]
    // Use the next real job to sample the first untried batch.
    if (sample === undefined) return batch
    if (sample !== null && sample < fastest) {
      best = batch
      fastest = sample
    }
  }
  return best
}

export function rememberTerrainBatch(key: string, batch: LatentBatchSize, msPerTile: number | null) {
  const timings = readTimings(key)
  if (msPerTile !== null && timings[batch] !== undefined) return
  try {
    localStorage.setItem(key, JSON.stringify({ ...timings, [batch]: msPerTile }))
  } catch {
    // Inference still works when browser storage is unavailable.
  }
}
