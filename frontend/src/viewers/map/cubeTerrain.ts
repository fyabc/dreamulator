import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import * as THREE from 'three'
import { cubeBytes } from './cubeTextures'
import { cubeUV } from './cubeProjection'
import { api } from '../../api/client'
import { usePaletteStore } from '../../stores/paletteStore'
import { surfaceFaces, surfacePalette } from './cubeSurface'
import type { CVTMesh, MapMetadata } from './types'
import type { BaseSource } from './elevationSource'
import { makeTerrainColor, DEFAULT_WATER_DEPTH_FACTOR } from './utils/terrainColor'

type Spec = NonNullable<MapMetadata['cube_terrain']>

export function cubeSources(spec: Spec | undefined, maxTexture: number): BaseSource[] {
  if (!spec || spec.projection !== 'eac-v1' || !/^[0-9a-f]{64}$/.test(spec.revision)
    || !(spec.scale_m > 0) || !Number.isFinite(spec.offset_m) || !Number.isFinite(spec.scale_m)
    || !Number.isInteger(spec.size) || !Number.isInteger(spec.preview)
    || spec.preview < 1 || spec.preview > spec.size || spec.preview + 2 > maxTexture
    || spec.size > 4096 || spec.frames?.length !== 6
    || !Array.isArray(spec.frames) || !spec.frames.every(f => Array.isArray(f) && f.length === 3
      && f.every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)))) return []
  if (spec.preview === spec.size) return ['native']
  return spec.size + 2 <= maxTexture ? ['auto', 'preview', 'native'] : ['preview']
}

/** Inflate into the final texture buffer, never allocating a globe-sized Float32 copy. */
export async function unpackCube(blob: Blob, size: number, signal: AbortSignal) {
  const side = size + 2
  const bytes = new Uint8Array(12 * side * side)
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'), { signal })
  const reader = stream.getReader()
  let offset = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    if (offset + chunk.value.length > bytes.length) {
      await reader.cancel()
      throw new Error('Oversized terrain cube')
    }
    bytes.set(chunk.value, offset)
    offset += chunk.value.length
  }
  if (offset !== bytes.length) throw new Error('Incomplete terrain cube')
  const codes = new Uint16Array(bytes.buffer)
  for (let i = 0; i < codes.length; i += side) {
    for (let j = i + 1; j < i + side; j++) codes[j] += codes[j - 1]
  }
  return { size, codes }
}

export function sampleCube(codes: Uint16Array, size: number, frames: number[][][], lon: number, lat: number) {
  const point = cubeUV(frames, lon, lat)
  const face = point.face, u = point.u * size + .5, v = point.v * size + .5
  const col = Math.floor(u), row = Math.floor(v), side = size + 2
  const index = (face * side + row) * side + col
  const line = (i: number) => codes[i] + (u - col) * (codes[i + 1] - codes[i])
  return (line(index) * (1 - (v-row)) + line(index+side) * (v-row)) / 65535
}

function textures({ codes, size }: { codes: Uint16Array<ArrayBuffer>; size: number }, spec: Spec, sea: number) {
  const minM = spec.offset_m, maxM = minM + spec.scale_m * 65535
  // RG8 carries both bytes without floating point texture extensions. Reconstruction is linear.
  const tex = cubeBytes(new Uint8Array(codes.buffer), size + 2, THREE.RGFormat)
  const lut = new Uint8Array(65536 * 4)
  const paint = makeTerrainColor(minM, maxM, sea, DEFAULT_WATER_DEPTH_FACTOR)
  for (let i = 0; i < 65536; i++) {
    const m = minM + i * spec.scale_m
    lut.set(paint(m, m <= sea), 4*i)
    lut[4*i+3] = 255
  }
  const palette = new THREE.DataTexture(lut, 256, 256)
  palette.colorSpace = THREE.SRGBColorSpace
  palette.needsUpdate = true
  return { tex, palette, size, minM, maxM, sea: (sea-minM)/(maxM-minM), axes: new Float32Array(spec.frames.flat(2)),
    at: (lon: number, lat: number) => sampleCube(codes, size, spec.frames, lon, lat) }
}

export type CubeTerrain = ReturnType<typeof textures> & { surface?: ReturnType<typeof surfaceFaces> | null }

export function useCubeTerrain(world: string, planet: string, branch: string | null, spec: Spec | undefined,
  sea: number, full: boolean, satellite?: CVTMesh | null) {
  const tier = (size: number, enabled: boolean) => ({
    queryKey: ['cubeTerrain', world, planet, branch, spec?.revision, size],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      if (!spec) throw new Error('Missing cube metadata')
      const blob = await api.getCubeTerrain(world, planet, branch, spec.revision, size, signal)
      if (!blob) throw new Error('Missing cube terrain')
      return unpackCube(blob, size, signal)
    },
    enabled: Boolean(spec && world && planet && enabled), staleTime: Infinity, gcTime: 30000, retry: false,
  })
  const preview = useQuery(tier(spec?.preview ?? 0, true))
  const upgrade = full && spec?.size !== spec?.preview
  const detail = useQuery(tier(upgrade ? spec!.size : -1, upgrade && (preview.isSuccess || preview.isError)))
  const data = upgrade && detail.data ? detail.data : preview.data
  const terrain = useMemo(() => spec && data ? textures(data, spec, sea) : null, [spec, data, sea])
  useEffect(() => () => { terrain?.tex.dispose(); terrain?.palette.dispose() }, [terrain])
  // Zoom changes the elevation texture only. A palette edit changes the
  // reflectance field only, without re-uploading the full height texture.
  const tables = usePaletteStore(s => s.tables)
  const surface = useMemo(() => satellite ? surfaceFaces(satellite, sea, tables) : null, [satellite, sea, tables])
  const ramp = useMemo(() => spec && satellite ? surfacePalette(spec.offset_m, spec.scale_m, sea) : null,
    [spec, satellite, sea])
  useEffect(() => () => surface?.tex.dispose(), [surface])
  useEffect(() => () => ramp?.dispose(), [ramp])
  const cube = useMemo<CubeTerrain | null>(() => terrain && ramp && surface
    ? { ...terrain, surface, palette: ramp } : terrain, [terrain, surface, ramp])
  const requested = upgrade ? detail : preview
  return { cube, failed: !!spec && requested.isError, pending: !!spec && requested.isPending, retry: requested.refetch }
}
