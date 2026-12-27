import type { SettlementRecord } from '../../api/settlements'
import type { PosterData, terrainRenderer } from './posterTerrain'
import { labelVisible, type PosterView } from './posterView'
import { regionPoint } from './regionExport'

type Shot = ReturnType<ReturnType<typeof terrainRenderer>['draw']>
export interface PosterText { title: string; caption: string; scale: string; height: string; peak: string; sea: string; horizontal: string }
type Context = CanvasRenderingContext2D
const gold = '#e1be7d', ivory = '#fcf7e8', muted = '#a9c4c6'

function label(ctx: Context, s: string, x: number, y: number, size: number, color: string, max: number, serif = false) {
  ctx.font = serif ? 'bold ' + size + 'px Georgia, "Songti SC", SimSun, serif' : '500 ' + size + 'px "Segoe UI", sans-serif'
  ctx.fillStyle = color
  ctx.fillText(s, x, y, max)
}

function placeLabels(ctx: Context, data: PosterData, shot: Shot, view: PosterView, markers: SettlementRecord[], peak: string) {
  const { frame, width, height, values, bytes } = data
  const vertical = view.exaggeration / 1000
  const occupied: { x: number; y: number }[] = []
  function pin(i: number, j: number, name: string, summit: boolean) {
    const k = j * width + i
    const z = values[k] * vertical
    if (bytes[k*4+3] || bytes[k*4+2] === 255 || !labelVisible(i+.5, j+.5, z, frame,
      shot.camera.front, vertical, values, width, height)) return
    const { x, y } = shot.camera.project(((i+.5)/width-.5)*frame.extentKmX, (.5-(j+.5)/height)*frame.extentKmY, z)
    if (x < 445 || x > 1730 || y < 128 || y > 928 ||
      occupied.some(p => Math.abs(p.x - x) < 190 && Math.abs(p.y - y) < 98)) return
    occupied.push({ x, y })
    ctx.save()
    ctx.shadowBlur = 6
    ctx.shadowColor = '#000'
    ctx.fillStyle = summit ? gold : '#ebfffe'
    ctx.beginPath()
    if (summit) {
      ctx.moveTo(x, y-7); ctx.lineTo(x+7, y+5); ctx.lineTo(x-7, y+5)
    } else ctx.arc(x, y, 4, 0, Math.PI*2)
    ctx.closePath()
    ctx.fill()
    ctx.font = '600 19px "Segoe UI", sans-serif'
    ctx.lineWidth = 4
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#091e21bf'
    ctx.strokeText(name, x+13, y+6, 165)
    ctx.fillText(name, x+13, y+6, 165)
    ctx.restore()
  }
  if (data.peak >= 0 && data.max > data.min) pin(data.peak%width, Math.floor(data.peak/width), peak, true)
  for (const marker of markers) {
    if (occupied.length >= 7) break
    if (!marker.name || /^\D*\d+$/.test(marker.name)) continue
    const { x, y } = regionPoint(marker, frame, width, height)
    pin(Math.floor(x), Math.floor(y), marker.name, false)
  }
}

function surveyFrame(ctx: Context, key: ImageBitmap, data: PosterData, shot: Shot,
  text: PosterText, coords: string) {
  const ink = '#193d40', brass = '#a6773a'
  ctx.save()
  ctx.lineWidth = 2
  ctx.strokeStyle = ink
  ctx.strokeRect(32, 32, 1856, 1016)
  ctx.fillStyle = brass
  ctx.fillRect(52, 122, 1816, 1.5)
  ctx.fillRect(52, 985, 1816, 1.5)
  label(ctx, text.title, 64, 96, 49, ink, 670, true)
  label(ctx, coords, 768, 92, 24, ink, 500)
  ctx.textAlign = 'right'
  ctx.letterSpacing = '4px'
  label(ctx, 'DREAMULATOR    /    SURVEY', 1854, 92, 20, brass, 490)
  ctx.letterSpacing = '0px'
  label(ctx, text.scale, 1854, 1026, 23, ink, 530)
  const { extentKmX, extentKmY } = data.frame
  ctx.textAlign = 'center'
  label(ctx, Math.round(extentKmX)+' × '+Math.round(extentKmY)+' km', 960,1026,22,ink,350)
  const ratio = Math.min(151 / key.width, 660 / key.height)
  ctx.drawImage(key, 144-key.width*ratio/2, 953-key.height*ratio, key.width*ratio, key.height*ratio)
  // Project local north onto the image plane. The horizontal axis is unaffected by pitch.
  const { right, up, scale } = shot.camera
  ctx.translate(144,215)
  ctx.strokeStyle = brass
  ctx.beginPath(); ctx.arc(0,0,60,0,2*Math.PI); ctx.stroke()
  ctx.rotate(Math.atan2(right[1],up[1]))
  for (const side of [-1,1]) {
    ctx.fillStyle = side < 0 ? ink : brass
    ctx.beginPath(); ctx.moveTo(0,-28); ctx.lineTo(side*22,37); ctx.lineTo(0,20); ctx.fill()
  }
  ctx.translate(0,-43)
  ctx.rotate(-Math.atan2(right[1],up[1]))
  label(ctx,'N',0,7,21,ink,45)
  ctx.restore()
  const decade = 10 ** Math.floor(Math.log10(270 / scale))
  const km = ([5,2,1].find(n => n*decade*scale <= 270) ?? 1) * decade
  for (const part of [0,1]) {
    ctx.fillStyle = part ? brass : ink
    ctx.fillRect(65+part*km*scale/2,1013,km*scale/2,8)
  }
  label(ctx, text.horizontal+'   '+(km >= 1 ? km+' km' : Math.round(km*1000)+' m'),
    84+km*scale,1026,21,ink,330)
}

export function drawPoster(ctx: Context, data: PosterData, shot: Shot, view: PosterView, markers: SettlementRecord[], text?: PosterText, key?: ImageBitmap) {
  const { centerLat, centerLon, extentKmX, extentKmY } = data.frame
  const bg = ctx.createRadialGradient(1110, 370, 0, 1110, 370, 1280)
  bg.addColorStop(0, '#234448')
  bg.addColorStop(.57, '#0c242a')
  bg.addColorStop(1, '#051116')
  ctx.fillStyle = key ? '#f8f4e9' : bg
  ctx.fillRect(0, 0, 1920, 1080)
  ctx.save()
  ctx.shadowColor = key ? '#3a301f43' : '#000b'
  ctx.shadowBlur = 50
  ctx.shadowOffsetY = 32
  ctx.drawImage(shot.image, 0, 0)
  ctx.restore()
  if (!text) return
  placeLabels(ctx, data, shot, view, markers, text.peak)
  const coords = Math.abs(centerLat).toFixed(2) + '°' + (centerLat < 0 ? 'S' : 'N') +
    '    ' + Math.abs(centerLon).toFixed(2) + '°' + (centerLon < 0 ? 'W' : 'E')
  if (key) return surveyFrame(ctx, key, data, shot, text, coords)
  ctx.save()
  const veil = ctx.createLinearGradient(0,0,535,0)
  veil.addColorStop(0, '#041115e8'); veil.addColorStop(.46, '#041115ac'); veil.addColorStop(1, '#04111500')
  ctx.fillStyle = veil
  ctx.fillRect(0,0,535,1080)
  ctx.fillStyle = gold
  ctx.fillRect(72,72,44,3)
  ctx.letterSpacing = '4px'
  label(ctx, 'DREAMULATOR   /   ATLAS', 136,80,18,gold,395)
  ctx.letterSpacing = '1px'
  label(ctx, text.title, 68,197,72,ivory,430,true)
  label(ctx, text.caption, 74,251,24,muted,382)
  label(ctx, coords, 74,296,21,ivory,370)
  label(ctx, text.height, 73,756,19,muted,240)
  label(ctx, Math.round(data.low + data.range).toLocaleString('en-US') + ' m', 70,813,47,ivory,224,true)
  label(ctx, text.sea, 73,869,19,muted,240)
  label(ctx, (data.ocean*100).toFixed(1)+'%', 70,927,47,ivory,214,true)
  ctx.fillStyle = '#d0c9ac70'
  ctx.fillRect(72,988,1776,1)
  label(ctx, text.scale, 72,1034,21,gold,600)
  ctx.textAlign = 'right'
  label(ctx, Math.round(extentKmX)+' × '+Math.round(extentKmY)+' km', 1848,1034,21,muted,350)
  ctx.restore()
}
