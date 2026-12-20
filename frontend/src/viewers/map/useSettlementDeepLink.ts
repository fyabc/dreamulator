import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { SettlementDocument, SettlementRecord } from '../../api/settlements'

interface SettlementDeepLinkOptions {
  worldName: string | undefined
  planet: string | undefined
  branch: string | null
  document: SettlementDocument | null
  settlementsOpacity: number
  enableSettlementLayer: () => void
}

/** Settlement selection, hover, and `?settlement=<id>` URL deep-link state.
 *
 * The URL is the source of truth for the selected settlement: opening a link
 * selects and centres it once, clicking a marker writes the id, and closing
 * the inspector removes it.  Invalid ids are dropped after the document loads.
 */
export default function useSettlementDeepLink({
  worldName,
  planet,
  branch,
  document: settlementDoc,
  settlementsOpacity,
  enableSettlementLayer,
}: SettlementDeepLinkOptions) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [selectedSettlement, setSelectedSettlement] = useState<SettlementRecord | null>(null)
  const [hoveredSettlement, setHoveredSettlement] = useState<SettlementRecord | null>(null)
  const [focusPoint, setFocusPoint] = useState<{ id: string; lon: number; lat: number } | null>(null)
  const skipFocusRef = useRef(false)
  const handledFocusRef = useRef<string | null>(null)
  const settlementsOpacityRef = useRef(settlementsOpacity)
  const enableSettlementLayerRef = useRef(enableSettlementLayer)
  settlementsOpacityRef.current = settlementsOpacity
  enableSettlementLayerRef.current = enableSettlementLayer
  const scopeKey = `${worldName ?? ''}|${planet ?? ''}|${branch ?? ''}`
  const settlementParam = searchParams.get('settlement')
  const settlementById = useMemo(() => {
    const map = new Map<string, SettlementRecord>()
    for (const record of settlementDoc?.settlements ?? []) map.set(record.id, record)
    return map
  }, [settlementDoc])

  useEffect(() => {
    setSelectedSettlement(null)
    setHoveredSettlement(null)
    setFocusPoint(null)
    skipFocusRef.current = false
    handledFocusRef.current = null
  }, [scopeKey])

  useEffect(() => {
    if (settlementsOpacity <= 0) setHoveredSettlement(null)
  }, [settlementsOpacity])

  useEffect(() => {
    if (!settlementDoc) return
    if (!settlementParam) {
      setSelectedSettlement(null)
      return
    }
    const record = settlementById.get(settlementParam) ?? null
    if (!record) {
      setSelectedSettlement(null)
      setSearchParams((previous) => {
        if (!previous.has('settlement')) return previous
        const next = new URLSearchParams(previous)
        next.delete('settlement')
        return next
      }, { replace: true })
      return
    }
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
  }, [settlementDoc, settlementParam, settlementById, scopeKey, setSearchParams])

  const selectSettlement = useCallback((record: SettlementRecord | null) => {
    setSelectedSettlement(record)
    const nextId = record?.id ?? null
    if (nextId === settlementParam) return
    if (nextId) skipFocusRef.current = true
    else setFocusPoint(null)
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous)
      if (nextId) next.set('settlement', nextId)
      else next.delete('settlement')
      return next
    }, { replace: true })
  }, [settlementParam, setSearchParams])

  return {
    selectedSettlement,
    setSelectedSettlement,
    hoveredSettlement,
    setHoveredSettlement,
    selectSettlement,
    focusPoint,
  }
}
