import type { CityViewport } from './cityMapRenderer'

/** Pan in CSS pixels and zoom around an anchor relative to the viewport centre. */
export function moveCityViewport(
  view: CityViewport, dx: number, dy: number, factor = 1, anchorX = 0, anchorY = 0,
): CityViewport {
  const scale = view.scale * factor
  const delta = 1 / view.scale - 1 / scale
  return {
    centerX: view.centerX + anchorX * delta - dx / scale,
    centerY: view.centerY - anchorY * delta + dy / scale,
    scale,
  }
}
