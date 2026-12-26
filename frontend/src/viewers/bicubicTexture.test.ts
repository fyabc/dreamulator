import { describe, expect, it } from 'vitest'
import { BICUBIC_TEXTURE_FUNCTIONS } from './bicubicTexture'

import { fragmentShader } from './celestial/BodyMaterial'

describe('planet bicubic map sampling', () => {
  it('samples the real map with magnify-aware filtering before shared lighting', () => {
    expect(fragmentShader).toContain(BICUBIC_TEXTURE_FUNCTIONS)
    expect(fragmentShader).toContain('bicubicMapSample(terrain, mapCoord)')
    expect(fragmentShader).toContain('bodyLighting(albedo, mu, sun, kind, atmosphere)')
  })
})
