// Estimate whether full-resolution frames can keep up with a drag. Ignore
// isolated long frames and never chase the faster timings at reduced scale.
export class MotionResolution {
  private slow = 0
  private idleMs = 0
  private scale = 1

  static scaleFor(pixels: number): number {
    // Limit the temporary reduction to 2/3 in each dimension and keep at
    // least the measured 960x600 pixel budget on larger displays.
    return Math.min(1, Math.max(2 / 3, Math.sqrt(960 * 600 / pixels)))
  }

  update(elapsed: number, moving: boolean, pixels: number): number {
    // A single blocking shader compile is not a pause in the drag.
    this.idleMs = moving ? 0 : this.idleMs + Math.min(elapsed, 100)
    if (this.scale === 1) {
      this.slow = Math.max(0, Math.min(6, this.slow + (elapsed > 24 ? 1 : -1)))
      if (moving && this.slow >= 4) {
        this.scale = MotionResolution.scaleFor(pixels)
      }
    } else if (this.idleMs > 250) {
      this.scale = 1
    }
    return this.scale
  }
}
