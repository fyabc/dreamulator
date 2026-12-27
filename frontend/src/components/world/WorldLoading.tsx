import { useTranslation } from 'react-i18next'

/** Reserve the final layout without inventing a planet, metrics or navigation targets. */
export function WorldPlaceholder({ className }: { className: string }) {
  return <span aria-hidden="true" className={`block rounded-md bg-slate-300/10 motion-safe:animate-pulse ${className}`} />
}

export function WorldLoadingLabel({ children }: { children: string }) {
  return <span role="status" className="flex items-center gap-2 text-sm text-neon-cyan">
    <span aria-hidden="true" className="size-4 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin" />
    {children}
  </span>
}

export function WorldStatsPlaceholder() {
  return <div className="world-stats flex h-[1.9em] items-center">
    <WorldPlaceholder className="h-[1em] w-4/5" />
  </div>
}

export function LibraryLoading({ showRows }: { showRows: boolean }) {
  const { t } = useTranslation('worlds')
  return <>
    <div className="featured-world world-space">
      <div className="world-intro">
        <WorldLoadingLabel>{t('library.loadingList')}</WorldLoadingLabel>
        <div className="world-loading-title flex h-[1.24em] items-center">
          <WorldPlaceholder className="h-[.8em] w-2/5" />
        </div>
        <WorldStatsPlaceholder />
        <WorldPlaceholder className="mt-6 h-11 w-28 md:h-[38px]" />
      </div>
    </div>
    {showRows && <div aria-hidden="true">
      <div className="world-list-head">
        <WorldPlaceholder className="h-5 w-28" />
        <WorldPlaceholder className="h-11 w-2/5 max-w-56 md:h-[38px]" />
      </div>
      {[0, 1, 2].map(row => <div key={row} className="flex items-center gap-4 border-t border-space-border py-5">
        <WorldPlaceholder className="size-11 shrink-0 !rounded-full" />
        <div className="flex-1">
          <WorldPlaceholder className="h-4 w-2/5 max-w-40" />
          <WorldPlaceholder className="mt-3 h-3 w-4/5 max-w-md" />
        </div>
      </div>)}
    </div>}
  </>
}
