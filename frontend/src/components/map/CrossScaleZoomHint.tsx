interface CrossScaleZoomHintProps {
  /** Short transition label shown at the top center, matching GlobeViewer's TransitionPrompt. */
  label: string
  /** Progress in [0, 1] as the user scrolls past the zoom boundary; hidden when <= 0. */
  progress: number
}

/**
 * Unified top-center transition banner shared across StellarSystemViewer,
 * GlobeViewer, MapViewer, and PackMap.
 */
export default function CrossScaleZoomHint({ label, progress }: CrossScaleZoomHintProps) {
  if (progress <= 0) return null
  const pct = Math.max(0, Math.min(100, Math.round(progress * 100)))
  return (
    <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 z-[520]">
      <div className="flex flex-col items-center gap-2">
        <span className="text-xs text-neon-cyan/80 tracking-wider animate-pulse">{label}</span>
        <div className="w-48 h-1.5 rounded-full bg-white/10 overflow-hidden">
          <div
            className="h-full rounded-full bg-gradient-to-r from-neon-cyan/60 to-neon-cyan transition-[width] duration-75 ease-linear"
            style={{ width: `${pct}%` }}
          />
        </div>
        <span className="text-[10px] text-gray-500 font-mono tabular-nums">{pct}%</span>
      </div>
    </div>
  )
}
