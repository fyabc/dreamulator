const canvases = new Map<boolean, HTMLCanvasElement>()

// The physical radius is set by the disc. Only scattered light broadens for
// distant stars. Keep unresolved catalogue points small.
export function stellarGlowSize(diameterPx: number) {
  const t = Math.max(0, Math.min(1, (diameterPx - 2) / 10))
  return Math.max(4, diameterPx * 2.6 + 156 * t * t * (3 - 2 * t))
}

// The outer pixel of the opaque disc is composited against the same
// radiance as the billboard behind it, including at subpixel coverage.
export function stellarRadiance(r: number) {
  const intensity = 1.12 * Math.exp(-10 * r) + .46 * Math.exp(-4 * r) + .10 * Math.exp(-2 * r)
  return Math.min(1, Math.max(0, intensity * (1 - r * r)))
}

export function skyGlow(stellar = false): HTMLCanvasElement {
  const glowCanvas = canvases.get(stellar)
  if (glowCanvas) return glowCanvas
  const size = stellar ? 512 : 256
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  if (stellar) {
    // Sample a compact glare core over a softer, longer exposure tail.
    for (let i = 0; i <= 96; i++) {
      const r = i / 96
      g.addColorStop(r, `rgba(255,255,255,${stellarRadiance(r)})`)
    }
  } else {
    g.addColorStop(0, 'rgba(255,255,255,1)')
    g.addColorStop(0.29, 'rgba(255,255,255,0.98)')
    g.addColorStop(0.39, 'rgba(255,255,255,0.33)')
    g.addColorStop(0.47, 'rgba(255,255,255,0.22)')
    g.addColorStop(0.7, 'rgba(255,255,255,0.08)')
    g.addColorStop(1, 'rgba(255,255,255,0)')
  }
  ctx.fillStyle = g
  ctx.fillRect(0, 0, size, size)
  canvases.set(stellar, canvas)
  return canvas
}
