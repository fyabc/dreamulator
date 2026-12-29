import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { SettlementDocument, SettlementRecord } from '../../api/settlements'
import { settlementUrlKey } from '../../api/settlements'

interface SettlementDeepLinkOptions {
  worldName: string | undefined
  planet: string | undefined
  branch: string | null
  document: SettlementDocument | null
  settlementsReady: boolean
  settlementsOpacity: number
  enableSettlementLayer: () => void
}

export type SettlementDeepLinkResolution =
  | { state: 'wait' }
  | { state: 'empty' }
  | { state: 'clear' }
  | { state: 'invalid' }
  | { state: 'selected'; record: SettlementRecord }

/** Decide what a settlement URL parameter means for the current document. */
export function resolveSettlementDeepLink(
  document: SettlementDocument | null, ready: boolean, id: string | null,
): SettlementDeepLinkResolution {
  if (!id) return { state: 'empty' }
  if (!document) return ready ? { state: 'clear' } : { state: 'wait' }
  const record = document.settlements.find(item => settlementUrlKey(item.id) === id) ?? null
  return record ? { state: 'selected', record } : { state: 'invalid' }
}

/** Settlement selection, hover, and `?settlement=<url-key>` URL deep-link state.
 *
 * The URL is the source of truth for the selected settlement: opening a link
 * selects and centres it once, clicking a marker writes the ID's URL key, and closing
 * the inspector removes it.  Invalid keys are dropped after the document loads.
 */
export default function useSettlementDeepLink({
  worldName,
  planet,
  branch,
  document: settlementDoc,
  settlementsReady,
  settlementsOpacity,
  enableSettlementLayer,
}: SettlementDeepLinkOptions) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [selectedSettlement, setSelectedSettlement] = useState<SettlementRecord | null>(null)
  const [hoveredSettlement, setHoveredSettlement] = useState<SettlementRecord | null>(null)
  const [focusPoint, setFocusPoint] = useState<{ id: string; lon: number; lat: number } | null>(null)
  const [missingSettlement, setMissingSettlement] = useState(false)
  const skipFocusRef = useRef(false)
  const handledFocusRef = useRef<string | null>(null)
  const settlementsOpacityRef = useRef(settlementsOpacity)
  const enableSettlementLayerRef = useRef(enableSettlementLayer)
  settlementsOpacityRef.current = settlementsOpacity
  enableSettlementLayerRef.current = enableSettlementLayer
  const scopeKey = `${worldName ?? ''}|${planet ?? ''}|${branch ?? ''}`
  const settlementParam = searchParams.get('settlement')

  useEffect(() => {
    setSelectedSettlement(null)
    setHoveredSettlement(null)
    setMissingSettlement(false)
    setFocusPoint(null)
    skipFocusRef.current = false
    handledFocusRef.current = null
  }, [scopeKey])

  useEffect(() => {
    if (settlementsOpacity <= 0) setHoveredSettlement(null)
  }, [settlementsOpacity])

  useEffect(() => {
    const resolution = resolveSettlementDeepLink(settlementDoc, settlementsReady, settlementParam)
    if (resolution.state === 'wait') return
    if (resolution.state !== 'selected') {
      setSelectedSettlement(null)
      setFocusPoint(null)
      handledFocusRef.current = null
      skipFocusRef.current = false
      if ((resolution.state === 'clear' || resolution.state === 'invalid') && settlementParam !== null) {
        setMissingSettlement(true)
        setSearchParams((previous) => {
          if (!previous.has('settlement')) return previous
          const next = new URLSearchParams(previous)
          next.delete('settlement')
          return next
        }, { replace: true })
      }
      return
    }
    setMissingSettlement(false)
    const { record } = resolution
    setSelectedSettlement(record)
    const key = `${scopeKey}|${record.id}`
    if (skipFocusRef.current) {
      skipFocusRef.current = false
      handledFocusRef.current = key
      return
    }
    if (handledFocusRef.current !== key) {
      handledFocusRef.current = key
      if (settlementsOpacityRef.current <= 0) enableSettlementLayerRef.current()
      setFocusPoint({ id: record.id, lon: record.lon, lat: record.lat })
    }
  }, [settlementDoc, settlementsReady, settlementParam, scopeKey, setSearchParams])

  const selectSettlement = useCallback((target: SettlementRecord | null, locate = false) => {
    // Marker clicks toggle. Search and inspector links always locate their target.
    const record = !locate && target?.id === selectedSettlement?.id ? null : target
    setSelectedSettlement(record)
    const nextKey = record ? settlementUrlKey(record.id) : null
    if (record && locate) {
      enableSettlementLayerRef.current()
      setFocusPoint({ id: record.id, lon: record.lon, lat: record.lat })
    }
    if (nextKey === settlementParam) return
    skipFocusRef.current = Boolean(record)
    if (!record) setFocusPoint(null)
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous)
      if (nextKey) next.set('settlement', nextKey)
      else next.delete('settlement')
      return next
    }, { replace: true })
  }, [selectedSettlement, settlementParam, setSearchParams])

  return {
    missingSettlement,
    dismissMissingSettlement: () => setMissingSettlement(false),
    selectedSettlement,
    setSelectedSettlement,
    hoveredSettlement,
    setHoveredSettlement,
    selectSettlement,
    focusPoint,
  }
}
