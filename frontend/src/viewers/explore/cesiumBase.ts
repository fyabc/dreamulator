/**
 * Cesium static-asset base URL. Imported before `cesium` itself so the engine
 * finds its Workers/Assets/Widgets under the path the vite plugin serves (dev)
 * or copies into the build output (production).
 */

declare global {
  interface Window { CESIUM_BASE_URL?: string }
}

window.CESIUM_BASE_URL = `${import.meta.env.BASE_URL}cesium/`

export {}