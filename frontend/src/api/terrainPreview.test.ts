import { afterEach, describe, expect, it, vi } from 'vitest'
import { sha256 } from '../projects/creationSnapshot'
import { nativeSubdivisionPlan } from '../td-core/nativeScale'
import type { NativeLevel, NativeManifest } from '../td-core/nativeSurface'
import { api } from './client'

describe('explicit terrain preview', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it.each(['true', 'false'])('checks the complete branch preview in static mode %s', async mode => {
    vi.stubEnv('VITE_STATIC_MODE', mode)
    const parent = 'a'.repeat(64)
    const scale = nativeSubdivisionPlan(1, 8).subdivisions_per_native_pixel
    const files = new Map<string, Blob>()
    const manifest: NativeManifest = {
      schema: 'dreamulator-terrain-native-authority-v1', planet: 'gaia', root_revision: parent,
      registration: 'global-equirectangular-pixel-centre', grid_version: 'b'.repeat(64),
      source_elevation_sha256: 'c'.repeat(64), radius_km: 1, native_shape_yx: [8, 16],
      subdivisions_per_native_pixel: scale, records: {},
    }
    let previous: NativeLevel | null = null
    for (const level of ['overview', 'intermediate', '90m', '30m'] as const) {
      const side = scale[level]
      const data = new Blob([new Float32Array(side * side).fill(side)])
      const hash = await sha256(data)
      const path = `assets/${hash}.f32`
      files.set(path, data)
      manifest.records[level] = {
        level, box_yx: [0, 0, side, side], encoding: 'float32-le-m', path, sha256: hash,
        parent: previous, parent_sha256: previous ? manifest.records[previous].sha256 : null,
        state: previous ? 'candidate' : 'reference',
      }
      previous = level
    }
    const payload = new Blob([JSON.stringify(manifest)])
    const revision = await sha256(payload)
    files.set(`${revision}.json`, payload)
    files.set('index.json', new Blob([JSON.stringify({ parent, revision })]))
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(url).toContain(mode === 'true' ? '/branches/fork/maps/gaia/' : '?branch=fork')
      const blob = files.get(url.split('preview/')[1].split('?')[0])
      return blob ? new Response(blob) : new Response(null, { status: 404 })
    }))
    const read = () => api.getTerrainPreview('demo', 'gaia', parent, 'fork')
    const surface = await read()
    expect(surface?.locate(89, -179, '30m')?.key).toBe('overview')
    const point = surface?.locate(89, -179, '30m', { preview: true })
    expect(point?.key).toBe('30m')
    expect((await surface!.asset(point!.record))[point!.index]).toBe(scale['30m'])
    expect(await api.getTerrainPreview('demo', 'gaia', 'f'.repeat(64), 'fork')).toBeNull()
    const file = manifest.records['90m'].path
    files.set(file, new Blob(['broken']))
    expect(await read()).toBeNull()
    files.delete(file)
    expect(await read()).toBeNull()
  })
})
