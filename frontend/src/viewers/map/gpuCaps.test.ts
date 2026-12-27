import { afterEach, describe, expect, it, vi } from 'vitest'

function mockCanvas(getContext: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('WebGL2RenderingContext', class {})
  vi.stubGlobal('document', { createElement: () => ({ getContext }) })
}

function context(size = 8192) {
  const loseContext = vi.fn()
  return {
    MAX_TEXTURE_SIZE: 0x0d33,
    getParameter: () => size,
    isContextLost: () => false,
    getExtension: (name: string) => name === 'WEBGL_lose_context' ? { loseContext } : null,
    loseContext,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('WebGL 2 viewer checks', () => {
  it('distinguishes a missing API from a blocked context', async () => {
    const { checkWebGL2, maxTextureSize } = await import('./gpuCaps')
    vi.stubGlobal('WebGL2RenderingContext', undefined)
    expect(checkWebGL2()).toBe('unsupported')
    expect(maxTextureSize()).toBe(4096)
    const getContext = vi.fn(() => null)
    mockCanvas(getContext)
    expect(checkWebGL2()).toBe('unavailable')
    expect(getContext.mock.calls).toEqual([['webgl2']])
  })

  it('retries after a blocked context and shares texture limits without retaining the canvas', async () => {
    const { checkWebGL2, maxTextureSize } = await import('./gpuCaps')
    const gl = context()
    const getContext = vi.fn().mockReturnValueOnce(null).mockReturnValue(gl)
    mockCanvas(getContext)
    expect(maxTextureSize()).toBe(4096)
    expect(checkWebGL2()).toBeNull()
    expect(maxTextureSize()).toBe(8192)
    expect(gl.loseContext).toHaveBeenCalledOnce()
    expect(getContext).toHaveBeenCalledTimes(2)
  })

  it('handles browser exceptions, lost contexts and missing optional extensions', async () => {
    const { checkWebGL2 } = await import('./gpuCaps')
    const lost = { ...context(), isContextLost: () => true }
    const getContext = vi.fn()
      .mockImplementationOnce(() => { throw new Error('Blocked') })
      .mockReturnValueOnce(lost)
      .mockReturnValueOnce(context(0))
      .mockReturnValue({ ...context(), getExtension: () => null })
    mockCanvas(getContext)
    expect(checkWebGL2()).toBe('unavailable')
    expect(checkWebGL2()).toBe('unavailable')
    expect(lost.loseContext).toHaveBeenCalledOnce()
    expect(checkWebGL2()).toBe('unavailable')
    expect(checkWebGL2()).toBeNull()
  })
})
