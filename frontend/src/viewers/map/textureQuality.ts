import type * as THREE from 'three'

/**
 * Anisotropic-filtering tap count for global equirectangular textures.
 *
 * The high-latitude footprint of a screen pixel on a sphere is strongly
 * elongated in texture space (longitude spans many texels while latitude spans
 * only a few). Isotropic trilinear filtering picks the mip level from the long
 * axis and blurs latitude detail across the whole polar cap; anisotropic
 * filtering samples along the long axis at the mip level the short axis needs.
 * Three.js clamps the value to renderer.capabilities.getMaxAnisotropy() when
 * the texture is uploaded, so 16 is safe on lower-capability devices.
 */
export const GLOBAL_TEXTURE_ANISOTROPY = 16

/** Apply the global-texture anisotropy setting and return the texture. */
export function withGlobalAnisotropy<T extends THREE.Texture>(texture: T): T {
  texture.anisotropy = GLOBAL_TEXTURE_ANISOTROPY
  return texture
}
