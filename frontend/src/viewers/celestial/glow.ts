const canvases = new Map<boolean, HTMLCanvasElement>()
export function skyGlow(haloOnly = false): HTMLCanvasElement {
  const glowCanvas = canvases.get(haloOnly)
  if (glowCanvas) return glowCanvas
  const size = 256
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  // A compact bright core (the visible disk) with a faint halo; billboard
  // dimensions are enlarged so the core matches the angular diameter.
  if (haloOnly) {
    g.addColorStop(1 / 2.6, 'rgba(255,255,255,0)')
  } else {
    g.addColorStop(0, 'rgba(255,255,255,1)')
    g.addColorStop(0.29, 'rgba(255,255,255,0.98)')
  }
  g.addColorStop(0.39, 'rgba(255,255,255,0.33)')
  g.addColorStop(0.7, 'rgba(255,255,255,0.08)')
  g.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, size, size)
  canvases.set(haloOnly, canvas)
  return canvas
}
