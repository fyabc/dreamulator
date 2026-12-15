import type { BrowserWorldBuild } from './elevationProject'

const storageKey = (world: string) => `dreamulator-build-duration:${world}`

export interface BrowserBuildTiming {
  seconds: number
  includesSaving: boolean
  layers: { name: string; seconds: number }[]
}

export function rememberBrowserBuildDuration(world: string, savedAt: string, seconds: number) {
  try {
    localStorage.setItem(storageKey(world), JSON.stringify({ savedAt, seconds }))
  } catch {
    // A restricted browser can still show the pipeline timing from the archive.
  }
}

export async function readBrowserBuildTiming(world: string, build: BrowserWorldBuild): Promise<BrowserBuildTiming | null> {
  const file = build.files.get('build_profile.json')
  if (!file) return null
  const profile = JSON.parse(await file.text()) as {
    total_wall_seconds?: number
    engines?: { layer?: string; wall_seconds?: number; success?: boolean }[]
  } | null
  const pipeline = profile?.total_wall_seconds
  if (typeof pipeline !== 'number' || !Number.isFinite(pipeline) || pipeline < 0 || !Array.isArray(profile?.engines)) return null

  const layers = profile.engines.flatMap(engine =>
    engine?.success && typeof engine.layer === 'string' && typeof engine.wall_seconds === 'number' &&
      Number.isFinite(engine.wall_seconds) && engine.wall_seconds >= 0
      ? [{ name: engine.layer, seconds: engine.wall_seconds }]
      : [],
  )
  try {
    const recorded = JSON.parse(localStorage.getItem(storageKey(world)) ?? 'null')
    if (recorded?.savedAt === build.savedAt && Number.isFinite(recorded.seconds) && recorded.seconds >= 0) {
      return { seconds: recorded.seconds, includesSaving: true, layers }
    }
  } catch {
    // Imported archives and older worlds may only have engine wall times.
  }
  return { seconds: pipeline, includesSaving: false, layers }
}
