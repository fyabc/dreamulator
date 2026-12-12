/// <reference types="vite/client" />
/// <reference types="@webgpu/types" />

/** Injected by Vite define — auto-synced with package.json version. */
declare const __APP_VERSION__: string
declare const __EARTHLIKE_ATMOSPHERE__: { surface_pressure_atm: number; composition: Record<string, number> }

/** Injected by Vite define — short git commit of the build source, empty when unavailable. */
declare const __GIT_COMMIT__: string

/** Injected by Vite define — ISO date string (YYYY-MM-DD) at build time. */
declare const __BUILD_DATE__: string

declare const __PLAYGROUND_RUNTIME_PATH__: string
declare const __EBM_PACKAGES__: string[]
