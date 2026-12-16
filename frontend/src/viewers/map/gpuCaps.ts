/** GPU capability probe shared by the map viewers. */

let cachedMaxTextureSize: number | null = null

/** GPU maximum texture side; 4096 when no context is available (tests, SSR). */
export function maxTextureSize(): number {
  if (cachedMaxTextureSize !== null) return cachedMaxTextureSize
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
    cachedMaxTextureSize = gl ? Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) : 4096
  } catch {
    cachedMaxTextureSize = 4096
  }
  return cachedMaxTextureSize
}
