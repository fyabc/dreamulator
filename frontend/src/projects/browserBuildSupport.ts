import { gridRules } from './worldCreation'

// Browser builds run on the viewing device. A local API build runs on its server.
export function initialGrid(defaultCells: number | undefined, mobile: boolean) {
  return mobile && defaultCells !== undefined ? Math.min(defaultCells, gridRules.presets.draft) : defaultCells
}

export function missingWorldFeatures(build: boolean) {
  const missing: string[] = []
  if (typeof globalThis.crypto?.randomUUID !== 'function') missing.push('crypto.randomUUID')
  if (!globalThis.crypto?.subtle) missing.push('crypto.subtle')
  if (typeof CompressionStream !== 'function') missing.push('CompressionStream')
  if (typeof DecompressionStream !== 'function') missing.push('DecompressionStream')
  if (typeof indexedDB === 'undefined') missing.push('IndexedDB')
  if (build) {
    if (typeof Worker !== 'function') missing.push('Worker')
    if (typeof WebAssembly !== 'object') missing.push('WebAssembly')
    if (typeof AbortSignal === 'undefined' || typeof AbortSignal.prototype.throwIfAborted !== 'function') {
      missing.push('AbortSignal.throwIfAborted')
    }
  }
  return missing
}
