import { afterEach, expect, it, vi } from 'vitest'
import { TextureMinificationFilter, WebGLConstants, type Scene } from 'cesium'
import { installClouds } from './exploreClouds'

const gpu = vi.hoisted(() => ({
  upload: vi.fn(), generateMipmap: vi.fn(), destroy: vi.fn(),
}))

// Use Cesium's real sampler and stage. Only GPU allocation needs a browser.
vi.mock('cesium', async importOriginal => {
  const cesium = await importOriginal<typeof import('cesium')>()
  return {
    ...cesium,
    Texture: class {
      constructor(options: unknown) { gpu.upload(options) }
      generateMipmap = gpu.generateMipmap
      destroy = gpu.destroy
    },
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('creates a single trilinear cloud pyramid and owns it until teardown', () => {
  const image = { onload: null as (() => void) | null }
  vi.stubGlobal('Image', class { constructor() { return image } })
  const stages = { add: vi.fn(), remove: vi.fn() }
  const scene = { postProcessStages: stages, requestRender: vi.fn(), context: {} }
  let scale = 1
  const dispose = installClouds(scene as unknown as Scene, 'atlas.png', 6800,
    { low_km: 4, cirrus_km: 9 }, () => undefined, () => scale)
  image.onload!()
  expect(gpu.upload).toHaveBeenCalledWith(expect.objectContaining({
    source: image,
    sampler: expect.objectContaining({
      wrapS: WebGLConstants.REPEAT,
      wrapT: WebGLConstants.CLAMP_TO_EDGE,
      minificationFilter: TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
    }),
  }))
  const stage = stages.add.mock.calls[0][0]
  expect(stage.uniforms.cloudSampleScale()).toBe(1)
  scale = 2
  expect(stage.uniforms.cloudSampleScale()).toBe(2)
  const atlas = stage.uniforms.cloudAtlas()
  expect(stage.uniforms.cloudAtlas()).toBe(atlas)
  expect(gpu.generateMipmap).toHaveBeenCalledTimes(1)
  dispose()
  expect(stages.remove).toHaveBeenCalledWith(stage)
  expect(gpu.destroy).toHaveBeenCalledTimes(1)
  expect(image.onload).toBeNull()
})
