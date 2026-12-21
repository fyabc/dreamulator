import { describe, expect, it } from 'vitest'
import { applyBicubicMapSampling, BICUBIC_TEXTURE_FUNCTIONS } from './bicubicTexture'

describe('planet bicubic map sampling', () => {
  it('replaces the built-in map lookup with magnify-aware bicubic sampling', () => {
    const shader = { fragmentShader: 'void main() {\n#include <map_fragment>\n}' }
    applyBicubicMapSampling(shader)
    expect(shader.fragmentShader).toContain(BICUBIC_TEXTURE_FUNCTIONS)
    expect(shader.fragmentShader).toContain('bicubicMapSample(map, vMapUv)')
    expect(shader.fragmentShader).not.toContain('#include <map_fragment>')
  })
})
