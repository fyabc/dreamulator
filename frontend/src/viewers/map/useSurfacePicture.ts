/**
 * Client-composed satellite surface picture: the truth decode, per-cell
 * rasterization and reflectance pass run in the composer worker; the main
 * thread only builds the per-cell channel arrays and uploads the returned
 * RGBA.  This is the satellite/globe base picture; palette edits take effect
 * immediately with no server product involved.
 * Module-level cache keyed by inputs + palette version + elevation range.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { withGlobalAnisotropy } from './textureQuality'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { packRgb, processSurfaceJob, remapReflectance, type PaletteTables, type SurfaceJob } from './surfaceComposer'
import { opfsGet, opfsPut } from '../../utils/opfsCache'
import { usePaletteStore } from '../../stores/paletteStore'
import useCellIdMap from './useCellIdMap'
import type { CellIdMap } from './useCellIdMap'
import { inlandLake, rasterHeightAboveSea, type ClimateRasterTerrain } from './rasterDomain'
import { isOceanCell } from './scalarLayers'
import type { CVTMesh } from './types'


function hashTag(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

function meshFingerprint(cells: CVTMesh['cells'], seaLevelM: number): string {
  let hash = 5381
  const mix = (value: number) => { hash = (Math.imul(33, hash) + value) | 0 }
  for (const cell of cells) {
    mix(cell.id)
    mix(Math.round(cell.elevation))
    mix(Number(inlandLake(cell)))
    mix(Number(isOceanCell(cell, seaLevelM)))
    mix(Math.round((cell.ice_thickness_m ?? 0) * 100))
    const name = cell.biome ?? ''
    for (let i = 0; i < name.length; i++) mix(name.charCodeAt(i))
    mix(Math.round((cell.temperature_C ?? -999) * 10))
    mix(Math.round(cell.precipitation_mm ?? -1))
  }
  return `${cells.length}-${(hash >>> 0).toString(36)}`
}

function surfaceChannels(cells: CVTMesh['cells'], seaLevelM: number) {
  return {
    ids: Uint32Array.from(cells, cell => cell.id),
    land: Uint8Array.from(cells, cell => Number(!isOceanCell(cell, seaLevelM))),
    lake: Uint8Array.from(cells, cell => Number(inlandLake(cell))),
    ice: Float32Array.from(cells, cell => cell.ice_thickness_m ?? 0),
    biome: cells.map(cell => cell.biome ?? ''),
    climate: {
      tempC: Float32Array.from(cells, cell => cell.temperature_C ?? NaN),
      rainMm: Float32Array.from(cells, cell => cell.precipitation_mm ?? NaN),
    },
  }
}

/** Bump to invalidate every cached surface picture (memory + OPFS) after a
 *  cache-keying or palette-source fix; stale pictures must never survive it. */
const CACHE_SCHEMA = 6
const cache = new Map<string, THREE.DataTexture>()
const lastPicture = new Map<string, { rgba: Uint8Array; tables: PaletteTables }>()

function makeTexture(rgba: Uint8Array, width: number, height: number): THREE.DataTexture {
  const texture = new THREE.DataTexture(rgba as unknown as BufferSource, width, height, THREE.RGBAFormat)
  texture.flipY = false
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.ClampToEdgeWrapping
  texture.colorSpace = THREE.SRGBColorSpace
  texture.generateMipmaps = true
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  withGlobalAnisotropy(texture)
  texture.needsUpdate = true
  return texture
}

export interface SurfacePictureOptions {
  world: string
  planet: string
  branch: string | null
  mesh: CVTMesh | null | undefined
  cellIdMap: CellIdMap | null | undefined
  width: number
  height: number
  seaLevelM: number
  elevMinM: number
  elevMaxM: number
  enabled: boolean
  /** Exchange raster for the coarse satellite stage before truth arrives. */
  coarseElevation?: ClimateRasterTerrain | null
  /** Stop at the orbital 1024×512 exchange-raster stage: no truth download, no
   *  full-resolution compose. Used by the stellar system view, where a low
   *  precision satellite picture is enough and must be cheap. The coarse result
   *  shares the OPFS cache key scheme with the full picture. */
  coarseOnly?: boolean
}

export function useSurfacePicture(opts: SurfacePictureOptions): THREE.DataTexture | null {
  const { world, planet, branch, mesh, cellIdMap, width, height, seaLevelM, elevMinM, elevMaxM, enabled, coarseElevation, coarseOnly } = opts
  const fingerprint = useMemo(() => enabled && mesh ? meshFingerprint(mesh.cells, seaLevelM) : '', [enabled, mesh, seaLevelM])
  const cw = coarseOnly ? 1024 : 512
  const ch = cw / 2
  const coarseIds = useCellIdMap({ cvtMesh: mesh ?? null, width: cw, height: ch })
  const tables = usePaletteStore(s => s.tables)
  const baseTables = usePaletteStore(s => s.baseTables)
  const overrideActive = usePaletteStore(s => Object.keys(s.overrides).length > 0)
  const paletteKey = JSON.stringify(tables)
  const paletteTag = hashTag(paletteKey)
  const truth = useQuery({
    queryKey: ['surfaceTruth', world, planet, branch],
    queryFn: () => api.getTruthPngBlob(world, planet, branch),
    enabled: enabled && !!mesh && !!cellIdMap && !coarseOnly,
    retry: false,
    staleTime: Infinity,
  })
  const [texture, setTexture] = useState<THREE.DataTexture | null>(null)
  // Coarse satellite stage: as soon as the mesh arrives, compose a 512x256
  // satellite picture from the exchange raster (no truth decode, cheap KD) so
  // the user watches refinement instead of a placeholder.
  useEffect(() => {
    if (!enabled || !mesh || texture) return
    let cancelled = false
    let worker: Worker | null = null
    const cells = mesh.cells
    const geoKey = [world, planet, branch ?? '', `${cw}x${ch}`, seaLevelM, elevMinM, elevMaxM,
      fingerprint].join('_').replace(/[^A-Za-z0-9_.-]/g, '_')
    const opfsKey = `${CACHE_SCHEMA}_${geoKey}_${paletteTag}`
    const buildJob = (): SurfaceJob => {
      if (!coarseElevation || !coarseIds) throw new Error('coarse inputs unavailable')
      const coarseFinal = new Float32Array(cw * ch)
      const heightAt = rasterHeightAboveSea(coarseElevation, cw, ch)
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) coarseFinal[y * cw + x] = seaLevelM + heightAt(x, y)
      }
      return {
        blob: new Blob([]), width: cw, height: ch, seaLevelM, elevMinM, elevMaxM,
        cellIdMap: coarseIds,
        ...surfaceChannels(cells, seaLevelM), tables, coarseFinal,
      }
    }
    void (async () => {
      const cached = await opfsGet('surface', opfsKey)
      if (cancelled) return
      if (cached) {
        setTexture(makeTexture(cached, cw, ch))
        return
      }
      if (!coarseIds || !coarseElevation) return
      const job = buildJob()
      if (typeof Worker === 'undefined') {
        const rgba = await processSurfaceJob(job)
        if (!cancelled) {
          setTexture(makeTexture(rgba, cw, ch))
          void opfsPut('surface', opfsKey, rgba)
        }
        return
      }
      worker = new Worker(new URL('./surfaceComposer.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data }: MessageEvent<{ rgba: Uint8Array; interim?: boolean }>) => {
        worker?.terminate()
        if (!cancelled && data.interim !== false) {
          setTexture(makeTexture(data.rgba, cw, ch))
          void opfsPut('surface', opfsKey, data.rgba)
        }
      }
      worker.postMessage(job)
    })()
    return () => { cancelled = true; worker?.terminate() }
  }, [fingerprint, enabled, coarseOnly, cw, ch, mesh, coarseIds, texture, coarseElevation, seaLevelM, elevMinM, elevMaxM, tables, world, planet, branch, paletteTag])
  useEffect(() => {
    if (!enabled || coarseOnly || !overrideActive || !mesh || texture || width < 2 || height < 2) return
    let cancelled = false
    void (async () => {
      const geoKey = [world, planet, branch ?? '', `${width}x${height}`, seaLevelM, elevMinM, elevMaxM,
        fingerprint].join('_').replace(/[^A-Za-z0-9_.-]/g, '_')
      const oldKey = `${CACHE_SCHEMA}_exchange_${geoKey}_${hashTag(JSON.stringify(baseTables))}`
      const old = await opfsGet('surface', oldKey)
      if (!old || cancelled) return
      const changes: Array<readonly [number, number]> = []
      for (const name of Object.keys(tables.reflectance)) {
        const a = baseTables.reflectance[name]
        const b = tables.reflectance[name]
        if (a && b && (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2])) changes.push([packRgb(a), packRgb(b)])
      }
      if (!changes.length || cancelled) return
      const interim = remapReflectance(old, changes)
      if (!cancelled) setTexture(makeTexture(interim, width, height))
    })()
    return () => { cancelled = true }
  }, [fingerprint, enabled, overrideActive, mesh, texture, width, height, seaLevelM, elevMinM, elevMaxM, world, planet, branch, tables, baseTables])
  const lastKey = useRef<string | null>(null)
  useEffect(() => {
    const key = `${CACHE_SCHEMA}|${coarseElevation ? "exchange" : "truth"}|${world}|${planet}|${branch}|${width}x${height}|${seaLevelM}|${elevMinM}|${elevMaxM}|${coarseOnly}|${paletteKey}|${fingerprint}`
    // Only a genuinely different view clears the picture; intermediate dependency
    // arrivals (KD map, truth blob) must not blank an already-painted coarse stage.
    if (key !== lastKey.current) {
      lastKey.current = key
      setTexture(null)
    }
    if (!enabled || coarseOnly || !mesh || !cellIdMap || !truth.data || width < 2 || height < 2) return
    const blob = truth.data
    const hit = cache.get(key)
    if (hit) {
      setTexture(hit)
      return
    }
    let cancelled = false
    let worker: Worker | null = null
    const cells = mesh.cells
    const geoKey = [world, planet, branch ?? '', `${width}x${height}`, seaLevelM, elevMinM, elevMaxM,
      fingerprint].join('_').replace(/[^A-Za-z0-9_.-]/g, '_')
    const opfsKey = `${CACHE_SCHEMA}_${coarseElevation ? "exchange" : "truth"}_${geoKey}_${paletteTag}`
    const publish = (rgba: Uint8Array, interim = false) => {
      if (cancelled) return
      const made = makeTexture(rgba, width, height)
      setTexture(made)
      if (interim) return
      lastPicture.set(geoKey, { rgba: rgba.slice(), tables })
      if (cache.size >= 4) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) {
          cache.get(oldest)?.dispose()
          cache.delete(oldest)
        }
      }
      cache.set(key, made)
    }
    void (async () => {
      const cached = await opfsGet('surface', opfsKey)
      if (cancelled) return
      if (cached) {
        publish(cached)
        return
      }
      const job: SurfaceJob = {
        blob, exchange: coarseElevation,
        width, height, seaLevelM, elevMinM, elevMaxM,
        // postMessage clones this read-only map. Do not transfer its buffer.
        cellIdMap,
        ...surfaceChannels(cells, seaLevelM),
        tables,
        prevRgba: lastPicture.get(geoKey)?.rgba.slice(),
        prevTables: lastPicture.get(geoKey)?.tables,
      }
      if (typeof Worker === 'undefined') {
        const rgba = await processSurfaceJob(job)
        publish(rgba)
        void opfsPut('surface', opfsKey, rgba)
      } else {
        worker = new Worker(new URL('./surfaceComposer.worker.ts', import.meta.url), { type: 'module' })
        worker.onmessage = ({ data }: MessageEvent<{ rgba: Uint8Array; interim?: boolean }>) => {
          if (data.interim) {
            publish(data.rgba, true)
            return
          }
          worker?.terminate()
          publish(data.rgba)
          void opfsPut('surface', opfsKey, data.rgba)
        }
        worker.postMessage(job)
      }
    })()
    return () => {
      cancelled = true
      worker?.terminate()
    }
  }, [fingerprint, enabled, coarseOnly, mesh, cellIdMap, truth.data, coarseElevation, width, height, seaLevelM, elevMinM, elevMaxM, world, planet, branch, tables])
  return texture
}
