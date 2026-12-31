import { REGION_WINDOW_PARAM } from './regionWindow'

/** Query string for the same view on another body.  Layer, time, lighting and
 *  branch are properties of the viewing state and stay; the region window,
 *  draft, climate result and selected settlement belong to the body being left. */
export function bodySwitchQuery(searchParams: URLSearchParams): string {
  const next = new URLSearchParams(searchParams)
  for (const key of [REGION_WINDOW_PARAM, 'draft', 'climateResult', 'settlement', 'compare', 'measure']) next.delete(key)
  const query = next.toString()
  return query ? `?${query}` : ''
}
