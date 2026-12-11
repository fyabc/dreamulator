/**
 * The browser's best GPU, detected once per thread and shared by the main
 * thread and the workers.
 *
 * A page cannot list the machine's GPUs. It can only ask for a
 * "high-performance" and a "low-power" adapter: when the browser exposes two
 * GPUs the two answers differ and the high-performance one is the better GPU;
 * when it exposes only one, both answers agree and there is no other choice.
 * Windows commonly hands a browser with two GPUs just the power-saving one.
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
  requestAdapter(options: { powerPreference: 'high-performance' | 'low-power' }): Promise<BrowserAdapter | null>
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

export function getWebGpuDevice() {
  return browserDevice ??= detectWebGpu().then((device) => {
    if (!device) browserDevice = undefined
    return device
  })
}

/** Asks for both power preferences so the better of two offered adapters is used. */
export async function detectWebGpu(): Promise<WebGpuDevice | null>
export async function detectWebGpu(gpu: BrowserGpu): Promise<WebGpuDevice<BrowserAdapter> | null>
export async function detectWebGpu(
  gpu: BrowserGpu | undefined = globalThis.navigator?.gpu,
): Promise<WebGpuDevice<BrowserAdapter> | null> {
  if (!gpu) return null
  try {
    const [fast, efficient] = await Promise.all([
      gpu.requestAdapter({ powerPreference: 'high-performance' }),
      gpu.requestAdapter({ powerPreference: 'low-power' }),
    ])
    const adapter = fast ?? efficient
    if (!adapter) return null
    const vendorName = (vendor: string) => vendors[vendor.toLowerCase()] ?? vendor
    const describe = (info: AdapterInfo | undefined) => info?.description?.trim() ||
      [info?.vendor && vendorName(info.vendor), info?.architecture].filter(Boolean).join(' ') || null
    const identity = (info: AdapterInfo | undefined) =>
      JSON.stringify([info?.vendor, info?.architecture, info?.device, info?.description])
    const fallback = adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter
    return {
      adapter,
      kind: fallback === true ? 'software' : fallback === false ? 'hardware' : 'unknown',
      name: describe(adapter.info),
      alternative: efficient && identity(efficient.info) !== identity(adapter.info)
        ? describe(efficient.info) : null,
    }
  } catch {
    return null
  }
}
