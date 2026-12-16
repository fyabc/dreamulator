/**
 * Ground skirt for the local 3D view (phase 0 §4.3): a circular ring of terrain
 * framing the selection so the ground runs out to a smooth horizon instead of
 * ending at a floating slab edge. Height comes from the 8K elevation truth (the
 * unrefined ground deserves ~5 km detail, not the 4K exchange's ~10 km; exchange
 * fallback decoded with its own range), sampled through a per-vertex footprint
 * mip; water clamps to sea level; a planet-curvature drop-off curves the far
 * ground to the horizon. Colour is the shared client composer surface picture
 * (Whittaker / satellite reflectance, same texture as the refined surface and the
 * map satellite layer) mapped equirectangularly; GPU trilinear mipmapping
 * area-averages it so the noisy source never aliases into radial fan streaks.
 */

import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import * as THREE from 'three'
import { api } from '../../api/client'
import { interpolate, readElevationPng, type ElevationRaster } from '../packs/elevationRaster'
import { truthPalette } from '../packs/useRegionElevationSource'
import { buildSkirtGeometry } from './skirtGeometry'

/** Box-mean mip chain so far vertices area-average the noisy source raster. */
function buildMips(raster: ElevationRaster): ElevationRaster[] {
  const mips: ElevationRaster[] = [raster]
  let cur = raster
  while (cur.width > 256 && mips.length < 6) {
    const w = cur.width >> 1
    const h = cur.height >> 1
    const out = new Float32Array(w * h)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * 2) * cur.width + x * 2
        out[y * w + x] = (cur.values[i] + cur.values[i + 1] +
          cur.values[i + cur.width] + cur.values[i + cur.width + 1]) / 4
      }
    }
    cur = { width: w, height: h, values: out }
    mips.push(cur)
  }
  return mips
}

interface Props {
  world: string
  planet: string
  branch: string | null
  lat: number
  lon: number
  spanKm: number
  spanKmY: number
  unitM: number
  exaggeration: number
  radiusKm: number
  /** Shared composer surface picture (global equirectangular), Whittaker colours. */
  surface: THREE.Texture | null
  ringFactor?: number
  /** Full-disc base ground (unrefined) rendered beneath the refined window. */
  disc?: boolean
  /** Sample the cheap 4K exchange instead of the 8K truth (fast base layer). */
  useExchange?: boolean
  /** Vertical bias in scene units so layered ground wins/loses depth deterministically. */
  yBias?: number
}

export default function TerrainSkirt({ world, planet, branch, lat, lon, spanKm, spanKmY, unitM, exaggeration, radiusKm, surface, ringFactor = 6, disc = false, useExchange = false, yBias = 0 }: Props) {
  const meta = useQuery({
    queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet, branch),
    enabled: !!world && !!planet,
    retry: false,
    staleTime: Infinity,
  })
  const palette = truthPalette(meta.data)
  const truth = useQuery({
    queryKey: ['skirtTruth', world, planet, branch],
    queryFn: async () => {
      if (!palette) throw new Error('no elevation palette')
      const blob = await api.getTruthPngBlob(world, planet, branch)
      if (!blob) throw new Error('no truth')
      return readElevationPng(blob, palette.min, palette.max)
    },
    enabled: !useExchange && !!meta.data && !!palette,
    retry: false,
    staleTime: Infinity,
  })
  const exchange = useQuery({
    queryKey: ['skirtExchange', world, planet, branch],
    queryFn: async () => {
      const blob = await api.getElevationBlob(world, planet, branch)
      return readElevationPng(blob, meta.data?.elevation_min_m ?? -1, meta.data?.elevation_max_m ?? 1)
    },
    enabled: !!meta.data && (useExchange || truth.isError),
    retry: false,
    staleTime: Infinity,
  })
  const raster = (useExchange ? exchange.data : truth.data) ?? exchange.data ?? null
  const mips = useMemo(() => (raster ? buildMips(raster) : null), [raster])
  const seaLevelM = meta.data?.sea_level_m ?? 0
  const geometry = useMemo(() => {
    if (!mips) return null
    const base = mips[0]
    const kmPerPx = (360 / base.width) * 111.32 * Math.max(0.01, Math.cos(lat * Math.PI / 180))
    const heightAt = (lon: number, lat: number, footprintKm: number): number => {
      const level = Math.max(0, Math.min(mips.length - 1, Math.floor(Math.log2(Math.max(1e-6, footprintKm / kmPerPx)))))
      const m = mips[level]
      return interpolate(m, (lon + 180) / 360 * (m.width - 1), (90 - lat) / 180 * (m.height - 1), true)
    }
    return buildSkirtGeometry({
      lat0: lat, lon0: lon, spanKm, spanKmY,
      ringKm: ringFactor * Math.max(spanKm, spanKmY), seaLevelM, unitM, exaggeration,
      radiusKm, heightAt, disc, yBias,
    })
  }, [mips, lat, lon, spanKm, spanKmY, ringFactor, seaLevelM, unitM, exaggeration, radiusKm, disc, yBias])
  useEffect(() => () => { geometry?.dispose() }, [geometry])
  if (!geometry || !surface) return null
  return (
    <mesh geometry={geometry}>
      <meshLambertMaterial map={surface} side={THREE.DoubleSide} />
    </mesh>
  )
}
