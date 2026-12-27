import { strToU8, Zip, ZipPassThrough } from 'fflate'
import type { SettlementRecord } from '../../api/settlements'
import { settlementMarkerColor, settlementMarkerPolygon, settlementMarkerRadius } from './settlementLayer'

/** Keep compressed PNGs only. One instance per download worker. */
export function layerArchive(done: (file: Blob) => void) {
  const parts: Blob[] = []
  const archive = new Zip((error, bytes, final) => {
    if (error) throw error
    parts.push(new Blob([new Uint8Array(bytes)]))
    if (final) done(new Blob(parts, { type: 'application/zip' }))
  })
  function append(name: string, bytes: Uint8Array) {
    const entry = new ZipPassThrough(name)
    archive.add(entry)
    entry.push(bytes, true)
  }
  return {
    append,
    finish(manifest: object) {
      append('manifest.json', strToU8(JSON.stringify(manifest, null, 2)))
      archive.end()
    },
  }
}

export function paintMarkers(ctx: OffscreenCanvasRenderingContext2D, width: number,
  markers: SettlementRecord[], positions: (point: SettlementRecord, radius: number) => { x: number; y: number }[]) {
  ctx.strokeStyle = '#13212b'
  ctx.lineWidth = Math.max(0.6, width / 3072)
  for (const point of markers) {
    const radius = Math.max(1, settlementMarkerRadius(point.tier) * width / 3072)
    ctx.fillStyle = settlementMarkerColor(point)
    for (const { x, y } of positions(point, radius + ctx.lineWidth)) {
      ctx.beginPath()
      for (const [px, py] of settlementMarkerPolygon(point.tier, x, y, radius)) ctx.lineTo(px, py)
      ctx.closePath()
      ctx.fill()
      ctx.stroke()
    }
  }
}
