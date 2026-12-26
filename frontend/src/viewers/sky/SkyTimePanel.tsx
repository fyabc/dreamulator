import SkyTimeControl, { type SkyTimeControlProps } from './SkyTimeControl'

/** Keep the same controls and clock when the recording hides all other panels. */
export function SkyTimePanel({ cleanMode, ...props }: SkyTimeControlProps & { cleanMode?: boolean }) {
  const position = cleanMode
    ? 'bottom-6 left-1/2 -translate-x-1/2 lg:[zoom:1.2] xl:[zoom:1.4]'
    : 'right-3 top-2'
  return (
    <div className={`pointer-events-auto absolute z-[465] w-[min(880px,calc(100%-1.5rem))] rounded-xl border border-space-border bg-space-panel/95 px-4 py-2 shadow-lg backdrop-blur ${position}`}>
      <SkyTimeControl detailsBelow={!cleanMode} {...props} />
    </div>
  )
}
