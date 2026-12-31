// Speculation must not make a fresh download or compete with a busy map.
export function canWarmKoppen(desktop: boolean, device: { deviceMemory?: number; hardwareConcurrency: number }) {
  return desktop && (device.deviceMemory ?? 8) > 4 && device.hardwareConcurrency >= 4
}

const quietMs = 3000
const activity = ['pointerdown', 'pointermove', 'wheel', 'keydown', 'touchmove']

/** Wait again if the map became busy while the shared index was being built. */
export function onIdleMap<T>(prepare: () => Promise<T>, start: (value: T) => void) {
  let timer: number | undefined, idle: number | undefined
  let stopped = false, preparing = false
  let last = performance.now()
  let prepared: { value: T } | undefined
  function cancel() {
    window.clearTimeout(timer)
    if (idle !== undefined) window.cancelIdleCallback(idle)
    idle = undefined
  }
  function stop() {
    stopped = true
    cancel()
    for (const name of activity) window.removeEventListener(name, reset, true)
    document.removeEventListener('visibilitychange', reset)
  }
  function schedule() {
    if (stopped || preparing || document.hidden) return
    const remaining = last + quietMs - performance.now()
    if (remaining > 0) timer = window.setTimeout(schedule, Math.ceil(remaining))
    else if (typeof window.requestIdleCallback === 'function') idle = window.requestIdleCallback(run)
    else timer = window.setTimeout(run, 0)
  }
  function reset() {
    last = performance.now()
    cancel()
    schedule()
  }
  function run() {
    if (stopped || document.hidden) return
    if (prepared) {
      stop()
      start(prepared.value)
      return
    }
    preparing = true
    prepare().then(value => {
      preparing = false
      prepared = { value }
      schedule()
    }, stop)
  }
  for (const name of activity) window.addEventListener(name, reset, { passive: true, capture: true })
  document.addEventListener('visibilitychange', reset)
  schedule()
  return stop
}
