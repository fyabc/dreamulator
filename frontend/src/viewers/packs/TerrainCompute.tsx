/**
 * TerrainCompute — the refinement entry of a regional map: the "where to
 * compute" box and, under it, the one refinement form, running on the backend
 * it selected.
 */

import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import useIsDesktop from '../../hooks/useIsDesktop'
import { useComputeChoice } from '../../hooks/useComputeChoice'
import AtlasIcon from '../../components/AtlasIcon'
import ComputeBackendSelect from '../../components/compute/ComputeBackendSelect'
import { useSettingsDrawerStore } from '../../stores/settingsDrawerStore'
import RegionRefinementForm, { type BrowserRefinementInput, type LocalRefinementInput } from './RegionRefinementForm'
import { useTerrainDevices } from './useTerrainDevices'
import type { LocalRegionJobs } from './useLocalRegionJob'

export default function TerrainCompute({ browser, local, jobs, selectionKey, onBrowserRunning }: {
  browser?: BrowserRefinementInput; local?: LocalRefinementInput
  /** The local backend's job for this selection; the page keeps it so that the map can follow it. */
  jobs?: LocalRegionJobs
  /** Identifies the selection; a browser run is stopped when it changes. */
  selectionKey?: string
  /** Reports whether a browser run is in progress. */
  onBrowserRunning?: (running: boolean) => void
}) {
  const { t } = useTranslation('map', { keyPrefix: 'packs.compute' })
  const desktopLayout = useIsDesktop()
  const openSettings = useSettingsDrawerStore((state) => state.openDrawer)
  const devices = useTerrainDevices({ local: !!local, browser: !!browser })
  const { selection, backend, select } = useComputeChoice('terrain', devices.backends)
  const runnable = !!browser || !!local
  const checking = desktopLayout && devices.views.some(view => view.pending)
  // The chooser sits in the form's top row, right after the start button; without
  // a runnable form it stands alone.
  const backendSelect = <ComputeBackendSelect title={devices.backends.length > 1 ? t('backend.title') : t('title')} backends={devices.views}
    selection={devices.backends.length > 1 ? selection : undefined} active={backend?.id} onSelect={select}
    action={<button type="button" className="shrink-0 rounded p-1 text-gray-400 hover:text-neon-cyan"
      aria-label={t('deviceDetails')} title={t('deviceDetails')} onClick={() => openSettings('compute')}>
      <AtlasIcon name="help" className="size-3.5" /></button>}>
    {!desktopLayout && backend && runnable && <p role="status" className="mt-2 rounded border border-space-border p-2">{t('mobileUnavailable')}</p>}
  </ComputeBackendSelect>
  return <div className="space-y-2 text-xs text-gray-400">
    {desktopLayout && backend && runnable
      ? <RegionRefinementForm backend={backend.id} gpu={backend.id === 'webgpu' ? devices.gpu : null} browser={browser} local={local}
        jobs={jobs} selectionKey={selectionKey} onBrowserRunning={onBrowserRunning} computeControl={backendSelect}
        repository={local?.source.kind === 'world' || (isStaticMode() && !!browser?.worldSource)}
        deviceName={(() => {
          const status = devices.backends.find(item => item.id === backend.id)?.status
          return status && 'device' in status ? status.device : null
        })()} />
      : <div data-tutorial-anchor={checking ? 'regionChecking' : 'regionDevice'}>{backendSelect}</div>}
  </div>
}

export type { BrowserTerrainResult, BrowserRefinementInput, LocalRefinementInput, RefinementElevation } from './RegionRefinementForm'
