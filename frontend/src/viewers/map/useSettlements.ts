import { useCallback } from 'react'
import type { SettlementDocument } from '../../api/settlements'
import { displaySettlements } from '../../api/placeNames'
import { usePlaceNameMode } from '../../stores/placeNameMode'
import { useQuery } from '@tanstack/react-query'
import type { NetworkLayer, Roads, Districts, Shipping } from '../../api/settlements'
import { api } from '../../api/client'

/** Derived settlements for a world+branch; null when the layer is not built. */
export function useSettlements(world: string | undefined, branch: string | null | undefined, enabled = true,
  gridId?: string | null) {
  const mode = usePlaceNameMode()
  const select = useCallback((doc: SettlementDocument | null) => {
    if (doc && gridId !== undefined && (doc.inputs?.grid_id ?? null) !== gridId)
      throw new Error('Settlement regions do not match the active simulation grid')
    return doc && displaySettlements(doc, mode)
  }, [gridId, mode])
  return useQuery({
    queryKey: ['settlements', world ?? '', branch ?? ''],
    enabled: enabled && Boolean(world),
    retry: false,
    staleTime: 60_000,
    queryFn: () => api.getSettlements(world!, branch),
    // Geography-only consumers can use lon/lat. A map also indexes naming regions by cell.
    select,
  })
}

export function useGeometry(world: string | undefined, branch: string | null | undefined, kind: 'roads' | 'shipping' | 'districts',
  key: string | null | undefined, alpha: number) {
  return useQuery({
    queryKey: ['civilization', world, branch, kind, key],
    enabled: Boolean(world && key && alpha > 0),
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const layer = await api.getCivilizationLayer(world!, kind, branch)
      if (!layer || layer.key !== key || layer.schema !== kind + '-v1') throw new Error('Inconsistent civilization data')
      return layer
    },
  })
}

export function useNetwork(world: string | undefined, branch: string | null | undefined,
  key: string | null | undefined, { roads: roadAlpha, shipping: seaAlpha, districts: districtAlpha }: { roads: number; shipping: number; districts: number }) {
  const a = useGeometry(world, branch, 'roads', key, roadAlpha)
  const b = useGeometry(world, branch, 'districts', key, districtAlpha)
  const c = useGeometry(world, branch, 'shipping', key, seaAlpha)
  const sea: NetworkLayer | undefined = c.data
  const shipping: Shipping | undefined = seaAlpha > 0 && sea?.schema === 'shipping-v1' ? sea : undefined
  const roads: NetworkLayer | undefined = a.data
  const districts: NetworkLayer | undefined = b.data
  const visibleRoads: Roads | undefined = roadAlpha > 0 && roads?.schema === 'roads-v1' ? roads : undefined
  const visibleDistricts: Districts | undefined = districtAlpha > 0 && districts?.schema === 'districts-v1' ? districts : undefined
  return {
    roadAlpha, districtAlpha, seaAlpha, shipping, visible: seaAlpha > 0 || roadAlpha > 0 || districtAlpha > 0,
    roads: visibleRoads, districts: visibleDistricts,
    error: (seaAlpha > 0 && c.isError) || (roadAlpha > 0 && a.isError) || (districtAlpha > 0 && b.isError),
    loading: a.isFetching || b.isFetching || c.isFetching,
  }
}
