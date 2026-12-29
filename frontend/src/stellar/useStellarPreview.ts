import type { Addition, Proposal } from './structure'
import { useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import type { ResolvedStar, StellarUpdate, StellarSettings } from './model'
import type { BodyResult, BodyUpdate, OrbitResult, OrbitUpdate } from './orbit'

type Overlay = { world: string; branch: string | null; id: string; star: ResolvedStar }
export const useStarOverlay = create<{ active: Overlay | null }>(() => ({ active: null }))

export const useOrbitOverlay = create<{ active: Omit<Overlay, 'star'> & { orbit: OrbitResult } | null }>(() => ({ active: null }))

export const useBodyOverlay = create<{ active: Omit<Overlay, 'star'> & { body: BodyResult } | null }>(() => ({ active: null }))

type Result<T> = { key: string; result?: T; error?: 'invalid' | 'unavailable' }

export function useStellarPreview<T extends OrbitResult | ResolvedStar | BodyResult | Proposal>(system: StellarSettings, request: StellarUpdate | OrbitUpdate | BodyUpdate | Addition, active: boolean) {
  const worker = useRef<Worker | null>(null)
  const nonce = useRef(0)
  const lastSent = useRef(0)
  const [result, setResult] = useState<Result<T>>()
  const [retry, setRetry] = useState(0)
  const key = JSON.stringify({ ...request, system, retry })
  const invalid = Object.values(request.values).some(v => typeof v === 'number' && !Number.isFinite(v))
  useEffect(() => {
    if (!active) return
    const instance = new Worker(new URL('./stellar.worker.ts', import.meta.url), { type: 'module' })
    worker.current = instance
    return () => { instance.terminate(); worker.current = null }
  }, [active, retry])
  useEffect(() => {
    const instance = worker.current
    if (!instance || !active || invalid) return
    const ticket = ++nonce.current
    // Throttle rather than waiting for pointer release. Cleanup coalesces intermediate edits.
    const timer = setTimeout(() => {
      lastSent.current = performance.now()
      instance.onerror = () => setResult({ key, error: 'unavailable' })
      instance.onmessage = ({ data }) => {
        if (data.ticket === ticket) setResult({ key, result: data.result, error: data.error })
      }
      instance.postMessage({ ...JSON.parse(key), ticket,
        runtime: new URL(import.meta.env.BASE_URL + __PLAYGROUND_RUNTIME_PATH__, document.baseURI).href })
    }, Math.max(0, lastSent.current + 50 - performance.now()))
    return () => { clearTimeout(timer); instance.onmessage = null; instance.onerror = null }
  }, [key, active, invalid, retry])
  const current: Partial<Result<T>> = invalid ? { error: 'invalid' } : result?.key === key ? result : {}
  return { ...current, display: current.error ? undefined : result?.result,
    retry: () => setRetry(n => n + 1) }
}
