/**
 * useTerrainDevices — probe results of the terrain backends and how each one
 * is described to the user. The refinement panel's switch and the settings
 * page's device report both read from here, so the two never disagree.
 */

import { useTranslation } from 'react-i18next'
import type { ComputeBackendView } from '../../components/compute/ComputeBackendSelect'
import type { BackendStatus, ComputeBackend } from '../../compute/computeBackend'
import { isHardwareGpu, type HardwareGpu } from '../../compute/webGpuDevice'
import { useWebGpuDevice } from '../../compute/useWebGpuDevice'
import { terrainModelConfigured } from './terrainModelSource'
import { useRegionDevice } from './useRegionDevice'

export type TerrainBackendId = 'local' | 'webgpu'

export interface TerrainDevices {
  backends: ComputeBackend<TerrainBackendId>[]
  views: ComputeBackendView<TerrainBackendId>[]
  /** The hardware adapter the browser backend runs on, when it has one. */
  gpu: HardwareGpu | null
}

export function useTerrainDevices({ local, browser }: { local: boolean; browser: boolean }): TerrainDevices {
  const { t } = useTranslation('map', { keyPrefix: 'packs.compute' })
  const device = useRegionDevice(local)
  const detected = device.data?.kind === 'gpu' ? device.data : null
  const gpu = useWebGpuDevice(browser || !local)
  // A local GPU is the fastest and reaches the discrete GPU of a dual-GPU
  // machine directly; a hardware WebGPU adapter comes next, a local CPU last.
  const localStatus: BackendStatus = device.isError ? { state: 'unavailable', reason: 'localUnreachable' }
    : device.data?.kind === 'unavailable' ? { state: 'unavailable', reason: device.data.reason ?? 'td_config' }
    : device.isPending ? { state: 'pending' }
    : { state: 'ready', device: device.data.kind === 'gpu' ? device.data.name : null }
  const webgpuStatus: BackendStatus = !terrainModelConfigured ? { state: 'unavailable', reason: 'modelMissing' }
    : gpu === undefined ? { state: 'pending' }
    : gpu === null ? { state: 'unavailable', reason: 'noWebgpu' }
    : gpu.kind !== 'hardware' ? { state: 'unavailable', reason: gpu.kind === 'software' ? 'softwareWebgpu' : 'unknownWebgpu' }
    : { state: 'ready', device: gpu.name }
  const backends: ComputeBackend<TerrainBackendId>[] = []
  if (local) backends.push({ id: 'local', rank: detected ? 0 : 2, status: localStatus })
  if (browser || !local) backends.push({ id: 'webgpu', rank: 1, status: webgpuStatus })

  const describe = (status: BackendStatus, text: string | null) => status.state === 'pending' ? t('checking')
    : status.state === 'unavailable'
      ? `${t('unavailable')} · ${t(`deviceReasons.${status.reason}`, { defaultValue: status.reason })}`
      : text ?? t('unknownDevice')
  const found = device.data?.location === 'detected'
  const views: ComputeBackendView<TerrainBackendId>[] = backends.map((backend) => backend.id === 'local'
    ? {
      id: 'local', label: t('backend.local'), hint: t('backend.localHint'), tone: 'emerald',
      pending: localStatus.state === 'pending', unavailable: localStatus.state === 'unavailable',
      status: describe(localStatus, device.data?.kind === 'cpu' ? t('cpu') : device.data?.name ?? null),
      note: found && localStatus.state === 'ready' ? t('autoDetected') : null,
      statusHint: localStatus.state === 'unavailable'
        ? t(`deviceReasonHints.${localStatus.reason}`, { defaultValue: '' }) : found ? t('autoDetectedHint') : undefined,
    }
    : {
      id: 'webgpu', label: t('backend.webgpu'), hint: t('backend.webgpuHint'), tone: 'cyan',
      pending: webgpuStatus.state === 'pending', unavailable: webgpuStatus.state === 'unavailable',
      status: describe(webgpuStatus, gpu?.kind === 'hardware' ? gpu.name : null),
      note: gpu?.alternative && webgpuStatus.state === 'ready' ? t('highPerformance') : null,
      statusHint: gpu?.alternative ? t('highPerformanceHint') : undefined,
    })
  return { backends, views, gpu: isHardwareGpu(gpu) ? gpu : null }
}
