/**
 * Share a successful probe between the viewer entry point and texture sizing.
 * Failed attempts remain retryable, including when a browser blocks getContext.
 */
let cachedMaxTextureSize: number | null = null

export type WebGLIssue = 'unsupported' | 'unavailable'

export function checkWebGL2(): WebGLIssue | null {
  if (cachedMaxTextureSize !== null) return null
  if (typeof WebGL2RenderingContext === 'undefined') return 'unsupported'

  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) return 'unavailable'
    try {
      const size = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE))
      if (!Number.isFinite(size) || size <= 0 || gl.isContextLost()) return 'unavailable'
      cachedMaxTextureSize = size
      return null
    } finally {
      // The viewer creates its own canvas. Don't hold a second context open.
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  } catch {
    return 'unavailable'
  }
}

/** Conservative sizing for callers outside the viewer, including tests. */
export function maxTextureSize(): number {
  checkWebGL2()
  return cachedMaxTextureSize ?? 4096
}
