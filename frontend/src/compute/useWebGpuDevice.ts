import { useEffect, useState } from 'react'
import { getWebGpuDevice, type WebGpuDevice } from './webGpuDevice'

/** The browser's GPU: undefined while detecting, null when there is none. */
export function useWebGpuDevice(enabled = true): WebGpuDevice | null | undefined {
  const [device, setDevice] = useState<WebGpuDevice | null>()
  useEffect(() => {
    if (!enabled) return
    let mounted = true
    void getWebGpuDevice().then((found) => { if (mounted) setDevice(found) })
    return () => { mounted = false }
  }, [enabled])
  return device
}
