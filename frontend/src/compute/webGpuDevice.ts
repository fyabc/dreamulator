/**
 * Shared adapter selection for the page and its workers. Each thread probes
 * its own adapters because GPUAdapter objects cannot be sent to a worker.
 *
 * A page cannot list the machine's GPUs. It can only ask for a
 * "high-performance" and a "low-power" adapter. Prefer high performance,
 * unless only the power-saving adapter is confirmed to be hardware.
 */

interface AdapterInfo {
  description?: string
  vendor?: string
  architecture?: string
  device?: string
  isFallbackAdapter?: boolean
}

interface BrowserAdapter {
  info?: AdapterInfo
  /** Deprecated spelling of `info.isFallbackAdapter`, still the only one in older browsers. */
  isFallbackAdapter?: boolean
}

interface BrowserGpu {
  requestAdapter(options: { powerPreference: GPUPowerPreference }): Promise<BrowserAdapter | null>
}

export type WebGpuDevice<Adapter extends BrowserAdapter = GPUAdapter> = {
  adapter: Adapter
  /** What the browser states about the adapter: a real GPU, a software fallback, or nothing. */
  kind: 'hardware' | 'software' | 'unknown'
  /** Vendor, architecture and description as the browser reports them, never a guessed model. */
  name: string | null
  /** A second, power-saving adapter the browser offers besides this one, when it offers two. */
  alternative: string | null
}

/** An adapter the browser states is a real GPU; only these run inference. */
export type HardwareGpu<Adapter extends BrowserAdapter = GPUAdapter> = WebGpuDevice<Adapter> & { kind: 'hardware' }

export function isHardwareGpu(device: WebGpuDevice | null | undefined): device is HardwareGpu {
  return device?.kind === 'hardware'
}

const vendors: Record<string, string> = { nvidia: 'NVIDIA', intel: 'Intel', amd: 'AMD', apple: 'Apple', google: 'Google' }
let browserDevice: Promise<WebGpuDevice | null> | undefined

/** Cache the adapter for capability checks or a worker that owns a single run. */
export function getWebGpuDevice() {
  return browserDevice ??= detectWebGpu().then((device) => {
    if (!device) browserDevice = undefined
    return device
  })
}

function adapterKind(adapter: BrowserAdapter): WebGpuDevice['kind'] {
  const fallback = adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter
  return fallback === true ? 'software' : fallback === false ? 'hardware' : 'unknown'
}

function describeAdapter(info: AdapterInfo | undefined) {
  return info?.description?.trim() ||
    [info?.vendor && (vendors[info.vendor.toLowerCase()] ?? info.vendor), info?.architecture].filter(Boolean).join(' ') || null
}

/** Probes both power preferences. Use a fresh probe when creating multiple devices in one thread. */
export async function detectWebGpu(): Promise<WebGpuDevice | null>
export async function detectWebGpu(gpu: BrowserGpu): Promise<WebGpuDevice<BrowserAdapter> | null>
export async function detectWebGpu(
  gpu: BrowserGpu | undefined = globalThis.navigator?.gpu,
): Promise<WebGpuDevice<BrowserAdapter> | null> {
  if (!gpu) return null
  const request = async (powerPreference: GPUPowerPreference) => gpu.requestAdapter({ powerPreference })
  const [fastResult, efficientResult] = await Promise.allSettled([
    request('high-performance'),
    request('low-power'),
  ])
  const fast = fastResult.status === 'fulfilled' ? fastResult.value : null
  const efficient = efficientResult.status === 'fulfilled' ? efficientResult.value : null
  const adapter = fast && (adapterKind(fast) === 'hardware' || !efficient || adapterKind(efficient) !== 'hardware')
    ? fast : efficient
  if (!adapter) return null
  const kind = adapterKind(adapter)
  const identity = (info: AdapterInfo | undefined) =>
    JSON.stringify([info?.vendor, info?.architecture, info?.device, info?.description])
  return {
    adapter,
    kind,
    name: describeAdapter(adapter.info),
    alternative: kind === 'hardware' && efficient && adapterKind(efficient) === 'hardware' &&
      identity(efficient.info) !== identity(adapter.info) ? describeAdapter(efficient.info) : null,
  }
}

/** Explicitly request the software adapter used by diagnostic runs. */
export async function detectSoftwareWebGpu(): Promise<WebGpuDevice | null> {
  try {
    const adapter = await globalThis.navigator?.gpu?.requestAdapter({
      powerPreference: 'high-performance',
      forceFallbackAdapter: true,
    })
    return adapter ? { adapter, kind: adapterKind(adapter), name: describeAdapter(adapter.info), alternative: null } : null
  } catch {
    return null
  }
}
