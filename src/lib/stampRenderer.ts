import type { StampMode } from './types'
import {
  BITMAP_GLYPH_ROWS,
  drawBatteryIcon,
  drawBitmapText,
  drawPauseBars,
  drawPlayTriangle,
  drawRecDot,
  measureBitmapText,
} from './bitmapFont'

export type StampDateFormat = 'ymd' | 'dmy' | 'iso'

/**
 * Returns true for emissive quartz LED date-back modes so the WebGL2 pipeline can
 * composite them additively in linear light before film grain is applied.
 */
export function isEmissiveMode(mode: StampMode): boolean {
  return mode === 'date' || mode === 'datetime'
}

export interface StampRenderOptions {
  mode: StampMode
  width: number
  height: number
  isRecording: boolean
  recordingSeconds: number
  frameCount?: number
  stockName?: string
  fps?: number
  isBw?: boolean
  dateFormat?: StampDateFormat
  /** Real battery level 0..1; when omitted no battery icon is drawn. */
  batteryLevel?: number
  /** Actual capture/re-grade timestamp (defaults to now). */
  now?: Date
  /** Amber accent used by film-edge markings (matches CSS `--amber`). */
  accentColor?: string
}

const DEFAULT_ACCENT = '#e08e36'

function colorWithAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())
  if (!m) return color
  let hex = m[1]
  if (hex.length === 3) {
    hex = hex
      .split('')
      .map((c) => c + c)
      .join('')
  }
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

// Standard 7-segment bitmask: bits 0..6 map to segments a, b, c, d, e, f, g
const SEG_DIGITS: Record<string, number> = {
  '0': 0b0111111,
  '1': 0b0000110,
  '2': 0b1011011,
  '3': 0b1001111,
  '4': 0b1100110,
  '5': 0b1101101,
  '6': 0b1111101,
  '7': 0b0000111,
  '8': 0b1111111,
  '9': 0b1101111,
  '-': 0b1000000,
}

const SLANT_TAN = Math.tan((6 * Math.PI) / 180) // Authentic ~6° quartz LED slant

const FILM_CODE_RULES: Array<[RegExp, string]> = [
  [/5219|500\s*t/i, 'KODAK 5219 500T'],
  [/5207|250\s*d/i, 'KODAK 5207 250D'],
  [/5213|200\s*t/i, 'KODAK 5213 200T'],
  [/5203|50\s*d/i, 'KODAK 5203 50D'],
  [/2383/i, 'KODAK 2383'],
  [/2393/i, 'KODAK 2393'],
  [/3513/i, 'FUJI 3513'],
  [/3510/i, 'FUJI 3510'],
  [/portra\s*400/i, 'PORTRA 400'],
  [/portra\s*160/i, 'PORTRA 160'],
  [/portra\s*800/i, 'PORTRA 800'],
  [/ektar\s*100/i, 'EKTAR 100'],
  [/kodachrome\s*25/i, 'KODACHROME 25'],
  [/kodachrome\s*64/i, 'KODACHROME 64'],
  [/kodachrome\s*200/i, 'KODACHROME 200'],
  [/ektachrome\s*100|e[- ]?100/i, 'EKTACHROME E100'],
  [/tri[- ]?x/i, 'TRI-X 400'],
  [/t[- ]?max\s*3200|tmax\s*3200/i, 'T-MAX P3200'],
  [/t[- ]?max\s*400|tmax\s*400/i, 'T-MAX 400'],
  [/t[- ]?max\s*100|tmax\s*100/i, 'T-MAX 100'],
  [/bw\s*400\s*cn/i, 'BW400CN'],
  [/\bhie\b/i, 'KODAK HIE IR'],
  [/velvia\s*50/i, 'VELVIA 50'],
  [/velvia\s*100/i, 'VELVIA 100'],
  [/velvia/i, 'VELVIA 50'],
  [/provia\s*400x/i, 'PROVIA 400X'],
  [/provia\s*400f/i, 'PROVIA 400F'],
  [/provia/i, 'PROVIA 100F'],
  [/astia/i, 'ASTIA 100F'],
  [/classic\s*chrome/i, 'CLASSIC CHROME'],
  [/pro\s*neg\s*hi/i, 'PRO NEG HI'],
  [/pro\s*neg\s*std/i, 'PRO NEG STD'],
  [/acros/i, 'ACROS 100'],
  [/neopan\s*1600/i, 'NEOPAN 1600'],
  [/400\s*h/i, 'PRO 400H'],
  [/800\s*z/i, 'PRO 800Z'],
  [/160\s*c/i, 'PRO 160C'],
  [/superia\s*1600/i, 'SUPERIA 1600'],
  [/superia\s*hg\s*1600/i, 'SUPERIA HG1600'],
  [/superia.*800/i, 'SUPERIA 800'],
  [/superia\s*400/i, 'SUPERIA 400'],
  [/superia\s*200/i, 'SUPERIA 200'],
  [/superia\s*100/i, 'SUPERIA 100'],
  [/superia\s*reala/i, 'REALA 100'],
  [/hp\s*5|hp5/i, 'HP5 PLUS'],
  [/fp\s*4|fp4/i, 'FP4 PLUS'],
  [/xp\s*2|xp2/i, 'XP2 SUPER'],
  [/pan\s*f/i, 'PAN F 50'],
  [/delta\s*3200/i, 'DELTA 3200'],
  [/delta\s*400/i, 'DELTA 400'],
  [/delta\s*100/i, 'DELTA 100'],
  [/fp[- ]?100c/i, 'FP-100C'],
  [/fp[- ]?3000b/i, 'FP-3000B'],
  [/polaroid\s*690/i, 'POLAROID 690'],
  [/polaroid\s*669/i, 'POLAROID 669'],
  [/polaroid\s*665/i, 'POLAROID 665'],
  [/polaroid\s*664/i, 'POLAROID 664'],
  [/polaroid\s*667/i, 'POLAROID 667'],
  [/polaroid\s*672/i, 'POLAROID 672'],
  [/vista\s*200/i, 'AGFA VISTA 200'],
  [/ultra\s*color/i, 'AGFA ULTRA 100'],
  [/precisa\s*100/i, 'PRECISA 100'],
  [/apx\s*100/i, 'APX 100'],
  [/apx\s*25/i, 'APX 25'],
  [/redscale/i, 'REDSCALE 100'],
  [/ortho\s*25/i, 'ORTHO 25'],
  [/retro\s*80s/i, 'RETRO 80S'],
  [/retro\s*100/i, 'RETRO 100'],
  [/\bir\s*400/i, 'ROLLEI IR 400'],
]

function mapFilmEdgeCode(rawStock: string): string {
  const cleaned = rawStock.trim()
  if (!cleaned) return 'DIGITAL RAW'
  for (const [pattern, code] of FILM_CODE_RULES) {
    if (pattern.test(cleaned)) return code
  }
  return cleaned.toUpperCase().replace(/\s+/g, ' ').slice(0, 18)
}

function hashSeed(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * Draws classic analog camera, camcorder, and cinema overlays onto a transparent
 * canvas uploaded to WebGL2 so timestamps and rebates burn straight into live
 * preview, photos, burst stacks, and recorded videos without ever mirroring.
 */
export class StampRenderer {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D | null
  private lastKey = ''

  constructor(width = 1280, height = 720) {
    this.canvas = document.createElement('canvas')
    this.canvas.width = width
    this.canvas.height = height
    this.ctx = this.canvas.getContext('2d')
  }

  /** Resets the dirty-cache key so the next `render()` always redraws and re-uploads. */
  resetKey(): void {
    this.lastKey = ''
  }

  /** Resets the dirty-cache key and clears any previous frame pixels from the canvas. */
  clearCache(): void {
    this.lastKey = ''
    this.ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height)
  }

  private resize(width: number, height: number) {
    if (width <= 0 || height <= 0) return
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
      this.lastKey = ''
    }
  }

  private formatDate(d: Date, format: StampDateFormat = 'ymd'): string {
    const yyyy = String(d.getFullYear())
    const yy = yyyy.slice(-2)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    if (format === 'dmy') return `${dd} ${mm} '${yy}`
    if (format === 'iso') return `${yyyy}.${mm}.${dd}`
    return `'${yy} ${mm} ${dd}`
  }

  private formatVhsDate(d: Date): string {
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
    return `${months[d.getMonth()]} ${String(d.getDate()).padStart(2, '0')} ${d.getFullYear()}`
  }

  private formatVhsTime(d: Date): string {
    let h = d.getHours()
    const ampm = h >= 12 ? 'PM' : 'AM'
    h = h % 12 || 12
    const m = String(d.getMinutes()).padStart(2, '0')
    return `${ampm} ${h}:${m}`
  }

  private formatClock(d: Date): string {
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const ss = String(d.getSeconds()).padStart(2, '0')
    return `${hh}:${mm}:${ss}`
  }

  private formatTapeCounter(totalSec: number, fps = 30): string {
    const safeSec = Math.max(0, totalSec)
    const safeFps = Math.max(1, Math.round(fps || 30))
    // Frame-accurate total so fractional recordingSeconds yields real :FF values
    const totalFrames = Math.floor(safeSec * safeFps + 1e-4)
    const wholeSec = Math.floor(totalFrames / safeFps)
    const h = Math.floor(wholeSec / 3600)
    const m = Math.floor((wholeSec % 3600) / 60)
      .toString()
      .padStart(2, '0')
    const s = (wholeSec % 60).toString().padStart(2, '0')
    const f = (totalFrames % safeFps).toString().padStart(2, '0')
    return `${h}:${m}:${s}:${f}`
  }

  private formatTimecode(totalSec: number, fps = 30, includeFrames = false): string {
    const safeSec = Math.max(0, totalSec)
    const safeFps = Math.max(1, Math.round(fps || 30))
    const totalFrames = Math.floor(safeSec * safeFps + 1e-4)
    const wholeSec = Math.floor(totalFrames / safeFps)
    const h = Math.floor(wholeSec / 3600)
      .toString()
      .padStart(2, '0')
    const m = Math.floor((wholeSec % 3600) / 60)
      .toString()
      .padStart(2, '0')
    const s = (wholeSec % 60).toString().padStart(2, '0')
    if (!includeFrames) return `${h}:${m}:${s}`
    const f = (totalFrames % safeFps).toString().padStart(2, '0')
    return `${h}:${m}:${s}:${f}`
  }

  /** Horizontal bevelled LED segment path centered between x0..x1 at vertical center cy. */
  private addHSeg(ctx: CanvasRenderingContext2D, x0: number, x1: number, cy: number, halfT: number) {
    const tip = halfT * 0.92
    const slant = (y: number) => -y * SLANT_TAN
    ctx.moveTo(x0 + slant(cy), cy)
    ctx.lineTo(x0 + tip + slant(cy - halfT), cy - halfT)
    ctx.lineTo(x1 - tip + slant(cy - halfT), cy - halfT)
    ctx.lineTo(x1 + slant(cy), cy)
    ctx.lineTo(x1 - tip + slant(cy + halfT), cy + halfT)
    ctx.lineTo(x0 + tip + slant(cy + halfT), cy + halfT)
    ctx.closePath()
  }

  /** Vertical bevelled LED segment path centered at cx between y0..y1. */
  private addVSeg(ctx: CanvasRenderingContext2D, cx: number, y0: number, y1: number, halfT: number) {
    const tip = halfT * 0.92
    const slant = (y: number) => -y * SLANT_TAN
    ctx.moveTo(cx + slant(y0), y0)
    ctx.lineTo(cx + halfT + slant(y0 + tip), y0 + tip)
    ctx.lineTo(cx + halfT + slant(y1 - tip), y1 - tip)
    ctx.lineTo(cx + slant(y1), y1)
    ctx.lineTo(cx - halfT + slant(y1 - tip), y1 - tip)
    ctx.lineTo(cx - halfT + slant(y0 + tip), y0 + tip)
    ctx.closePath()
  }

  /** Appends all bevelled polygons for a 7-segment string at bottom-right baseline `(x, y)`. */
  private traceQuartzString(
    ctx: CanvasRenderingContext2D,
    text: string,
    digitH: number,
    thickness: number,
    inset: number
  ): number {
    const digitW = digitH * 0.56
    const halfT = Math.max(0.6, thickness * 0.5)
    const gap = digitH * 0.024
    const charStep = digitH * 0.14
    const spaceW = digitH * 0.36
    const narrowW = digitH * 0.22
    const aposW = digitH * 0.20

    // Coordinate origin y = 0 at baseline, y = -digitH at cap top
    const topY = -digitH + halfT
    const midY = -digitH * 0.5
    const botY = -halfT
    const leftX = halfT
    const rightX = digitW - halfT

    let cursorX = 0
    ctx.beginPath()

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === ' ') {
        cursorX += spaceW
        continue
      }
      if (ch === ':') {
        const dotR = halfT * 1.05
        const cx = cursorX + narrowW * 0.5
        const drawDot = (cy: number) => {
          const r = Math.max(0.5, dotR - inset * 0.55)
          const ox = -cy * SLANT_TAN
          ctx.moveTo(cx + ox, cy - r)
          ctx.lineTo(cx + ox + r, cy)
          ctx.lineTo(cx + ox, cy + r)
          ctx.lineTo(cx + ox - r, cy)
          ctx.closePath()
        }
        drawDot(-digitH * 0.68)
        drawDot(-digitH * 0.30)
        cursorX += narrowW + charStep * 0.8
        continue
      }
      if (ch === '.') {
        const r = Math.max(0.5, halfT * 1.02 - inset * 0.55)
        const cx = cursorX + narrowW * 0.45
        const cy = -halfT
        const ox = -cy * SLANT_TAN
        ctx.moveTo(cx + ox, cy - r)
        ctx.lineTo(cx + ox + r, cy)
        ctx.lineTo(cx + ox, cy + r)
        ctx.lineTo(cx + ox - r, cy)
        ctx.closePath()
        cursorX += narrowW * 0.9 + charStep * 0.7
        continue
      }
      if (ch === "'") {
        // Slanted quartz apostrophe tick sitting near cap height
        const ax = cursorX + aposW * 0.48
        const ay0 = -digitH
        const ay1 = -digitH * 0.72
        const aw = Math.max(0.6, halfT * 0.85 - inset * 0.5)
        ctx.moveTo(ax - aw * 0.8 - ay0 * SLANT_TAN, ay0 + inset * 0.3)
        ctx.lineTo(ax + aw - ay0 * SLANT_TAN, ay0 + inset * 0.3)
        ctx.lineTo(ax + aw * 0.4 - ay1 * SLANT_TAN, ay1 - inset * 0.3)
        ctx.lineTo(ax - aw * 0.9 - ay1 * SLANT_TAN, ay1 - inset * 0.3)
        ctx.closePath()
        cursorX += aposW + charStep * 0.65
        continue
      }

      const mask = SEG_DIGITS[ch] ?? 0
      const segHalfT = Math.max(0.45, halfT - inset * 0.55)
      const g = gap + inset * 0.45
      const ox = cursorX

      // a (top), b (upper-right), c (lower-right), d (bottom), e (lower-left), f (upper-left), g (middle)
      if (mask & 0b0000001) this.addHSeg(ctx, ox + leftX + g, ox + rightX - g, topY, segHalfT)
      if (mask & 0b0000010) this.addVSeg(ctx, ox + rightX, topY + g, midY - g, segHalfT)
      if (mask & 0b0000100) this.addVSeg(ctx, ox + rightX, midY + g, botY - g, segHalfT)
      if (mask & 0b0001000) this.addHSeg(ctx, ox + leftX + g, ox + rightX - g, botY, segHalfT)
      if (mask & 0b0010000) this.addVSeg(ctx, ox + leftX, midY + g, botY - g, segHalfT)
      if (mask & 0b0100000) this.addVSeg(ctx, ox + leftX, topY + g, midY - g, segHalfT)
      if (mask & 0b1000000) this.addHSeg(ctx, ox + leftX + g, ox + rightX - g, midY, segHalfT)

      cursorX += digitW + charStep
    }

    return Math.max(0, cursorX - charStep)
  }

  private measureQuartzWidth(text: string, digitH: number): number {
    const digitW = digitH * 0.56
    const charStep = digitH * 0.14
    const spaceW = digitH * 0.36
    const narrowW = digitH * 0.22
    const aposW = digitH * 0.20
    let w = 0
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === ' ') w += spaceW
      else if (ch === ':') w += narrowW + charStep * 0.8
      else if (ch === '.') w += narrowW * 0.9 + charStep * 0.7
      else if (ch === "'") w += aposW + charStep * 0.65
      else w += digitW + charStep
    }
    return Math.max(0, w - charStep)
  }

  /**
   * Renders procedural bevelled 7-segment quartz LED digits aligned to bottom-right `(x, y)`.
   * No dark background or key outline is drawn so the WebGL2 pipeline can blend additively
   * in linear light before film grain.
   */
  private drawQuartzLed(
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    digitH: number,
    isBw: boolean
  ) {
    const thickness = Math.max(1.8, digitH * 0.125)
    const totalW = this.measureQuartzWidth(text, digitH)
    const slantRight = digitH * SLANT_TAN
    const startX = x - totalW - slantRight

    ctx.save()
    ctx.translate(startX, y)

    if (isBw) {
      // Exposed monochrome negative imprint: soft paper-white halo + crisp white filament
      ctx.shadowColor = 'rgba(255, 255, 255, 0.50)'
      ctx.shadowBlur = Math.max(3, Math.round(digitH * 0.36))
      ctx.fillStyle = 'rgba(235, 233, 226, 0.72)'
      this.traceQuartzString(ctx, text, digitH, thickness * 1.12, 0)
      ctx.fill()

      ctx.shadowColor = 'rgba(255, 255, 255, 0.70)'
      ctx.shadowBlur = Math.max(2, Math.round(digitH * 0.12))
      ctx.fillStyle = '#f2f0ea'
      this.traceQuartzString(ctx, text, digitH, thickness, 0)
      ctx.fill()

      ctx.shadowBlur = 0
      ctx.fillStyle = 'rgba(255, 255, 255, 0.88)'
      this.traceQuartzString(ctx, text, digitH, thickness, thickness * 0.56)
      ctx.fill()
      ctx.restore()
      return
    }

    // Authentic ~600nm amber-red quartz LED exposure:
    // 1. Deep red outer halation scattered inside the emulsion base
    ctx.shadowColor = 'rgba(217, 38, 0, 0.90)'
    ctx.shadowBlur = Math.max(4, Math.round(digitH * 0.40))
    ctx.fillStyle = '#d92600'
    this.traceQuartzString(ctx, text, digitH, thickness * 1.12, 0)
    ctx.fill()

    // 2. Saturated amber-red core body
    ctx.shadowColor = 'rgba(255, 92, 24, 0.86)'
    ctx.shadowBlur = Math.max(2, Math.round(digitH * 0.15))
    ctx.fillStyle = '#ff5c18'
    this.traceQuartzString(ctx, text, digitH, thickness, 0)
    ctx.fill()

    // 3. Hot glowing filament center line
    ctx.shadowBlur = 0
    ctx.fillStyle = 'rgba(255, 202, 136, 0.82)'
    this.traceQuartzString(ctx, text, digitH, thickness, thickness * 0.58)
    ctx.fill()

    ctx.restore()
  }

  private drawRoundedRectPath(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ) {
    const cr = Math.min(r, w * 0.5, h * 0.5)
    ctx.moveTo(x + cr, y)
    ctx.lineTo(x + w - cr, y)
    ctx.quadraticCurveTo(x + w, y, x + w, y + cr)
    ctx.lineTo(x + w, y + h - cr)
    ctx.quadraticCurveTo(x + w, y + h, x + w - cr, y + h)
    ctx.lineTo(x + cr, y + h)
    ctx.quadraticCurveTo(x, y + h, x, y + h - cr)
    ctx.lineTo(x, y + cr)
    ctx.quadraticCurveTo(x, y, x + cr, y)
    ctx.closePath()
  }

  private drawSprocket(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ) {
    ctx.beginPath()
    this.drawRoundedRectPath(ctx, x, y, w, h, r)
    ctx.fillStyle = '#19191d'
    ctx.fill()
    ctx.lineWidth = Math.max(1, Math.round(Math.min(w, h) * 0.035))
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)'
    ctx.stroke()
  }

  /** Draws a tiny Kodak Keykode-style reference dot + latent barcode strip with exact alignment. */
  private drawKeykodeStrip(
    ctx: CanvasRenderingContext2D,
    x: number,
    centerY: number,
    height: number,
    color: string,
    seed: number,
    align: 'left' | 'center' | 'right' = 'left'
  ) {
    const dotR = Math.max(1.5, height * 0.22)
    const unit = Math.max(1, Math.round(height * 0.095))
    const gapAfterDot = Math.max(3, Math.round(dotR * 1.4))
    const bars: Array<{ w: number; gap: number; draw: boolean }> = []
    let state = seed || 0x51a7c3
    let barcodeW = 0

    for (let i = 0; i < 14; i++) {
      state = Math.imul(state ^ (state >>> 13), 1274126177) >>> 0
      const w = unit * ((state & 3) === 0 ? 2 : 1)
      const gap = i === 13 ? 0 : Math.max(1, Math.round(unit * ((state & 4) ? 1.5 : 1.0)))
      const draw = (state & 1) === 0 || i === 0 || i === 13
      bars.push({ w, gap, draw })
      barcodeW += w + gap
    }

    const totalW = dotR * 2 + gapAfterDot + barcodeW
    let cursor = x
    if (align === 'right') cursor -= totalW
    else if (align === 'center') cursor -= totalW * 0.5

    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(cursor + dotR, centerY, dotR, 0, Math.PI * 2)
    ctx.fill()

    let bx = cursor + dotR * 2 + gapAfterDot
    const barY = Math.round(centerY - height * 0.40)
    const barH = Math.max(4, Math.round(height * 0.80))
    for (const bar of bars) {
      if (bar.draw) {
        ctx.fillRect(Math.round(bx), barY, bar.w, barH)
      }
      bx += bar.w + bar.gap
    }
  }

  private renderFilmFrame(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    dateStr: string,
    frameNo: string,
    stockCode: string,
    isBw: boolean,
    accentColor: string = DEFAULT_ACCENT
  ) {
    const isLandscape = w >= h
    const minDim = Math.min(w, h)
    const rebateColor = '#09090a'
    const edgeColor = isBw ? 'rgba(232, 230, 224, 0.88)' : accentColor
    const tickColor = isBw
      ? 'rgba(232, 230, 224, 0.56)'
      : colorWithAlpha(accentColor, 0.62)
    const seed = hashSeed(`${stockCode}|${frameNo}`)

    if (isLandscape) {
      // Horizontal 35mm film strip: KS-1870 sprocket perforations along top & bottom
      const barH = Math.round(h * 0.105)
      const sidePad = Math.max(6, Math.round(w * 0.012))
      const innerR = Math.max(6, Math.round(minDim * 0.016))

      ctx.save()
      ctx.fillStyle = rebateColor
      ctx.beginPath()
      ctx.rect(0, 0, w, h)
      this.drawRoundedRectPath(ctx, sidePad, barH, Math.max(1, w - sidePad * 2), Math.max(1, h - barH * 2), innerR)
      ctx.fill('evenodd')
      ctx.restore()

      // Accurate KS-1870 sprocket geometry (2.79 × 1.98mm -> 1.41:1, corner r ≈ 0.25h, pitch ≈ 1.70w)
      const perfH = Math.max(8, Math.round(barH * 0.34))
      const perfW = Math.round(perfH * 1.41)
      const perfR = Math.max(2, perfH * 0.25)
      const pitch = Math.round(perfW * 1.70)
      const topPerfY = Math.round(barH * 0.16)
      const botPerfY = Math.round(h - barH * 0.16 - perfH)
      const startOffset = sidePad + Math.round(((w - sidePad * 2) % pitch) * 0.5)

      for (let px = startOffset; px + perfW <= w - sidePad; px += pitch) {
        this.drawSprocket(ctx, px, topPerfY, perfW, perfH, perfR)
        this.drawSprocket(ctx, px, botPerfY, perfW, perfH, perfR)
      }

      // Edge ticks & amber KS-1870 typography tucked neatly between sprockets and gate seam
      const textTopY = topPerfY + perfH + (barH - (topPerfY + perfH)) * 0.52
      const textBotY = h - barH + (botPerfY - (h - barH)) * 0.48
      const padX = Math.max(sidePad + 10, Math.round(minDim * 0.044))
      const sz = Math.max(9, Math.round(barH * 0.22))

      ctx.fillStyle = tickColor
      const tickH = Math.max(2, Math.round(barH * 0.055))
      const tickW = Math.max(1, Math.round(w * 0.0011))
      for (let tx = startOffset + Math.round(perfW * 0.5); tx < w - sidePad; tx += pitch) {
        ctx.fillRect(tx, barH - tickH - 1, tickW, tickH)
        ctx.fillRect(tx, h - barH + 1, tickW, tickH)
      }

      ctx.save()
      ctx.font = `600 ${sz}px "IBM Plex Mono", monospace`
      ctx.fillStyle = edgeColor
      ctx.shadowBlur = 0
      ctx.textBaseline = 'middle'

      ctx.textAlign = 'left'
      ctx.fillText(`▸ ${frameNo}A   ${stockCode}`, padX, textTopY)
      ctx.textAlign = 'center'
      this.drawKeykodeStrip(ctx, w * 0.5, textTopY, sz, edgeColor, seed, 'center')
      ctx.textAlign = 'right'
      ctx.fillText(`SAFETY FILM   ${dateStr}`, w - padX, textTopY)

      ctx.textAlign = 'left'
      ctx.fillText(stockCode, padX, textBotY)
      ctx.textAlign = 'center'
      ctx.fillText(`▸ ${frameNo}`, w * 0.5, textBotY)
      this.drawKeykodeStrip(ctx, w - padX, textBotY, sz, edgeColor, seed ^ 0x9e3779b9, 'right')
      ctx.restore()
      return
    }

    // Portrait vertical 35mm film strip: KS-1870 sprocket perforations along left & right
    const barW = Math.round(w * 0.12)
    const endPad = Math.max(6, Math.round(h * 0.012))
    const innerR = Math.max(6, Math.round(minDim * 0.016))

    ctx.save()
    ctx.fillStyle = rebateColor
    ctx.beginPath()
    ctx.rect(0, 0, w, h)
    this.drawRoundedRectPath(ctx, barW, endPad, Math.max(1, w - barW * 2), Math.max(1, h - endPad * 2), innerR)
    ctx.fill('evenodd')
    ctx.restore()

    // Rotated KS-1870 perforations along vertical rails
    const perfW = Math.max(8, Math.round(barW * 0.34))
    const perfH = Math.round(perfW * 1.41)
    const perfR = Math.max(2, perfW * 0.25)
    const pitch = Math.round(perfH * 1.70)
    const leftPerfX = Math.round(barW * 0.16)
    const rightPerfX = Math.round(w - barW * 0.16 - perfW)
    const startOffset = endPad + Math.round(((h - endPad * 2) % pitch) * 0.5)

    for (let py = startOffset; py + perfH <= h - endPad; py += pitch) {
      this.drawSprocket(ctx, leftPerfX, py, perfW, perfH, perfR)
      this.drawSprocket(ctx, rightPerfX, py, perfW, perfH, perfR)
    }

    const tickW = Math.max(2, Math.round(barW * 0.055))
    const tickH = Math.max(1, Math.round(h * 0.0011))
    ctx.fillStyle = tickColor
    for (let ty = startOffset + Math.round(perfH * 0.5); ty < h - endPad; ty += pitch) {
      ctx.fillRect(barW - tickW - 1, ty, tickW, tickH)
      ctx.fillRect(w - barW + 1, ty, tickW, tickH)
    }

    const sz = Math.max(9, Math.round(barW * 0.22))
    const padY = Math.max(endPad + 16, Math.round(h * 0.045))
    const leftTextX = leftPerfX + perfW + (barW - (leftPerfX + perfW)) * 0.52
    const rightTextX = w - barW + (rightPerfX - (w - barW)) * 0.48

    ctx.save()
    ctx.font = `600 ${sz}px "IBM Plex Mono", monospace`
    ctx.fillStyle = edgeColor
    ctx.shadowBlur = 0
    ctx.textBaseline = 'middle'

    // Left rail typography reading bottom-to-top
    ctx.save()
    ctx.translate(leftTextX, h - padY)
    ctx.rotate(-Math.PI / 2)
    ctx.textAlign = 'left'
    ctx.fillText(`▸ ${frameNo}A   ${stockCode}`, 0, 0)
    ctx.restore()

    ctx.save()
    ctx.translate(leftTextX, padY)
    ctx.rotate(-Math.PI / 2)
    ctx.textAlign = 'right'
    ctx.fillText(dateStr, 0, 0)
    ctx.restore()

    // Right rail typography reading top-to-bottom
    ctx.save()
    ctx.translate(rightTextX, padY)
    ctx.rotate(Math.PI / 2)
    ctx.textAlign = 'left'
    ctx.fillText(stockCode, 0, 0)
    ctx.restore()

    ctx.save()
    ctx.translate(rightTextX, h * 0.5)
    ctx.rotate(Math.PI / 2)
    ctx.textAlign = 'center'
    ctx.fillText(`▸ ${frameNo}`, 0, 0)
    ctx.restore()

    ctx.save()
    ctx.translate(rightTextX, h - padY)
    ctx.rotate(Math.PI / 2)
    this.drawKeykodeStrip(ctx, 0, 0, sz, edgeColor, seed, 'right')
    ctx.restore()

    ctx.restore()
  }

  render(options: StampRenderOptions): boolean {
    if (options.mode === 'off') {
      if (this.lastKey === 'off') return false
      this.lastKey = 'off'
      this.ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height)
      return true
    }

    const srcW = Math.max(1, Math.round(options.width || 1280))
    const srcH = Math.max(1, Math.round(options.height || 720))
    // Cap dynamically at 4K (3840px) so stamps stay razor-sharp at native output resolution
    const scale = srcW > 3840 ? 3840 / srcW : 1
    const targetW = Math.max(320, Math.round(srcW * scale))
    const targetH = Math.max(180, Math.round(srcH * scale))
    this.resize(targetW, targetH)

    const now =
      options.now instanceof Date && !Number.isNaN(options.now.getTime())
        ? options.now
        : new Date()
    const safeFps = Math.max(1, Math.round(options.fps || 30))
    const isBw = Boolean(options.isBw)
    const dateFormat: StampDateFormat = options.dateFormat ?? 'ymd'
    const hasBattery =
      typeof options.batteryLevel === 'number' && Number.isFinite(options.batteryLevel)
    const battery = hasBattery ? Math.max(0, Math.min(1, options.batteryLevel as number)) : null
    const batteryKey = battery === null ? 'no-batt' : String(Math.round(battery * 3))
    const accent = (options.accentColor || DEFAULT_ACCENT).trim() || DEFAULT_ACCENT
    const dateStr = this.formatDate(now, dateFormat)
    const clockStr = this.formatClock(now)
    const vhsTimeStr = this.formatVhsTime(now)
    const vhsDateStr = this.formatVhsDate(now)
    const tapeStr = this.formatTapeCounter(options.recordingSeconds, safeFps)
    const tcFramesStr = this.formatTimecode(options.recordingSeconds, safeFps, true)
    const rawStock = (options.stockName || '').trim()
    const stock = (rawStock || 'DIGITAL RAW').toUpperCase()
    const stockCode = mapFilmEdgeCode(rawStock)
    const frameNo = String((options.frameCount ?? 0) + 1).padStart(2, '0')
    const sizeKey = `${targetW}x${targetH}`
    const bwKey = isBw ? 1 : 0

    // Cache key includes ONLY values actually used by the active mode, plus the
    // FULL display stock name (never a 18-char slice) so different stocks never collide.
    let key: string
    switch (options.mode) {
      case 'date':
        key = `date|${bwKey}|${dateFormat}|${dateStr}|${sizeKey}`
        break
      case 'datetime':
        key = `datetime|${bwKey}|${dateFormat}|${dateStr}|${clockStr.slice(0, 5)}|${sizeKey}`
        break
      case 'timecode':
        key = options.isRecording
          ? `timecode|1|${bwKey}|${tcFramesStr}|${safeFps}|${sizeKey}`
          : `timecode|0|${bwKey}|${dateFormat}|${dateStr}|${clockStr}|${safeFps}|${sizeKey}`
        break
      case 'camcorder':
        key = `camcorder|${options.isRecording ? 1 : 0}|${bwKey}|${dateFormat}|${dateStr}|${tcFramesStr}|${batteryKey}|${sizeKey}`
        break
      case 'vhs':
        key = `vhs|${options.isRecording ? 1 : 0}|${bwKey}|${vhsTimeStr}|${vhsDateStr}|${tapeStr}|${safeFps}|${sizeKey}`
        break
      case 'filmframe':
        key = `filmframe|${bwKey}|${dateFormat}|${dateStr}|${frameNo}|${stock}|${stockCode}|${accent}|${sizeKey}`
        break
      case 'cine':
        key = options.isRecording
          ? `cine|1|${bwKey}|${tcFramesStr}|${sizeKey}`
          : `cine|0|${bwKey}|${dateFormat}|${dateStr}|${sizeKey}`
        break
      default:
        key = `${options.mode}|${sizeKey}`
    }
    if (key === this.lastKey) return false
    this.lastKey = key

    const ctx = this.ctx
    if (!ctx) return false

    const w = this.canvas.width
    const h = this.canvas.height
    ctx.clearRect(0, 0, w, h)

    // Aspect-safe margins so portrait captures never push overlays onto the subject
    const minDim = Math.min(w, h)
    const padX = Math.round(minDim * 0.056)
    const padY = Math.round(minDim * 0.050)
    const baseFont = Math.round(Math.max(14, minDim * 0.040))

    if (options.mode === 'date') {
      this.drawQuartzLed(ctx, dateStr, w - padX, h - padY, Math.round(baseFont * 0.96), isBw)
      return true
    }

    if (options.mode === 'datetime') {
      const txt = `${dateStr}  ${clockStr.slice(0, 5)}`
      this.drawQuartzLed(ctx, txt, w - padX, h - padY, Math.round(baseFont * 0.84), isBw)
      return true
    }

    if (options.mode === 'vhs') {
      // Classic 1989 Sony/JVC/Panasonic VHS camcorder OSD (zero blur, solid #080809 key edge)
      const pxScale = Math.max(2, Math.round(minDim * 0.0048))
      const lineH = (BITMAP_GLYPH_ROWS + 3) * pxScale
      const osdWhite = '#f2f2ee'
      const osdRed = isBw ? osdWhite : '#ff4136'

      if (options.isRecording) {
        drawRecDot(ctx, padX, padY, pxScale, osdRed)
        drawBitmapText(ctx, 'REC', padX + 7 * pxScale, padY, pxScale, osdRed)
      } else {
        drawBitmapText(ctx, 'PLAY', padX, padY, pxScale, osdWhite)
        const playW = measureBitmapText('PLAY', pxScale)
        drawPlayTriangle(ctx, padX + playW + 2 * pxScale, padY, pxScale, osdWhite)
      }

      drawBitmapText(ctx, 'SP', w - padX, padY, pxScale, osdWhite, { align: 'right' })

      const botLineY = h - padY - BITMAP_GLYPH_ROWS * pxScale
      drawBitmapText(ctx, vhsTimeStr, padX, botLineY - lineH, pxScale, osdWhite)
      drawBitmapText(ctx, vhsDateStr, padX, botLineY, pxScale, osdWhite)
      drawBitmapText(ctx, tapeStr, w - padX, botLineY, pxScale, osdWhite, { align: 'right' })
      return true
    }

    if (options.mode === 'camcorder') {
      // 90s MiniDV Handycam OSD (zero blur, solid #080809 key edge)
      const pxScale = Math.max(2, Math.round(minDim * 0.0042))
      const osdWhite = '#f2f2ee'
      const osdRed = isBw ? osdWhite : '#ff3b30'

      if (options.isRecording) {
        drawRecDot(ctx, padX, padY, pxScale, osdRed)
        drawBitmapText(ctx, 'REC', padX + 7 * pxScale, padY, pxScale, osdWhite)
      } else {
        drawPauseBars(ctx, padX, padY, pxScale, osdWhite)
        drawBitmapText(ctx, 'STBY', padX + 7 * pxScale, padY, pxScale, osdWhite)
      }

      // Top-right: SP + battery icon ONLY when a real batteryLevel 0..1 is passed
      if (battery !== null) {
        const battW = 12 * pxScale
        const battX = w - padX - battW
        const battColor = battery <= 0.2 && !isBw ? '#ff453a' : osdWhite
        drawBatteryIcon(ctx, battX, padY, pxScale, battery, battColor)
        drawBitmapText(ctx, 'SP', battX - 3 * pxScale, padY, pxScale, osdWhite, { align: 'right' })
      } else {
        drawBitmapText(ctx, 'SP', w - padX, padY, pxScale, osdWhite, { align: 'right' })
      }

      const botLineY = h - padY - BITMAP_GLYPH_ROWS * pxScale
      drawBitmapText(ctx, dateStr, padX, botLineY, pxScale, osdWhite)
      drawBitmapText(ctx, `TC ${tcFramesStr}`, w - padX, botLineY, pxScale, osdWhite, { align: 'right' })
      return true
    }

    if (options.mode === 'timecode') {
      // Crisp bitmap-font viewfinder timecode with real :FF frame counter & fps tag
      // (no blurry fillText / shadowBlur).
      const pxScale = Math.max(2, Math.round(minDim * 0.0046))
      const osdWhite = '#f4f3ef'
      const osdRed = isBw ? osdWhite : '#ff3b30'

      if (options.isRecording) {
        drawRecDot(ctx, padX, padY, pxScale, osdRed)
        drawBitmapText(ctx, 'REC', padX + 7 * pxScale, padY, pxScale, osdRed)
        drawBitmapText(ctx, `${safeFps}P`, w - padX, padY, pxScale, osdWhite, { align: 'right' })
      } else {
        drawBitmapText(ctx, 'TC', padX, padY, pxScale, osdWhite)
        drawBitmapText(ctx, `${safeFps}P`, w - padX, padY, pxScale, osdWhite, { align: 'right' })
      }

      const botLineY = h - padY - BITMAP_GLYPH_ROWS * pxScale
      const maxW = w - padX * 2
      let rightLabel = options.isRecording ? `TC ${tcFramesStr}` : `${dateStr}  ${clockStr}`
      if (!options.isRecording && measureBitmapText(rightLabel, pxScale) > maxW) {
        rightLabel = `${dateStr}  ${clockStr.slice(0, 5)}`
      }
      drawBitmapText(ctx, rightLabel, w - padX, botLineY, pxScale, osdWhite, { align: 'right' })
      return true
    }

    if (options.mode === 'filmframe') {
      this.renderFilmFrame(ctx, w, h, dateStr, frameNo, stockCode, isBw, accent)
      return true
    }

    if (options.mode === 'cine') {
      // Dynamic 2.39:1 cinema scope matte on landscape only.
      // Portrait never invents a fake 0.72 letterbox or a burned-in LUT watermark.
      const aspect = w / Math.max(1, h)
      if (aspect < 1.15) {
        return true
      }

      let barH = 0
      if (aspect < 2.39) {
        const activeH = w / 2.39
        barH = Math.round((h - activeH) / 2)
      }

      if (barH > 0) {
        ctx.fillStyle = '#050506'
        ctx.fillRect(0, 0, w, barH)
        ctx.fillRect(0, h - barH, w, barH)

        const pxScale = Math.max(1, Math.round(barH * 0.03))
        const textY = h - barH + Math.round((barH - BITMAP_GLYPH_ROWS * pxScale) / 2)
        drawBitmapText(ctx, '2.39:1', padX, textY, pxScale, 'rgba(244, 243, 239, 0.68)')
        drawBitmapText(
          ctx,
          options.isRecording ? `REC ${tcFramesStr}` : dateStr,
          w - padX,
          textY,
          pxScale,
          'rgba(244, 243, 239, 0.68)',
          { align: 'right' }
        )
      } else {
        // Already ultrawide >= 2.39:1: quiet edge caption
        const pxScale = Math.max(2, Math.round(minDim * 0.004))
        const textY = h - padY - BITMAP_GLYPH_ROWS * pxScale
        drawBitmapText(ctx, '2.39:1', padX, textY, pxScale, 'rgba(244, 243, 239, 0.74)')
        drawBitmapText(
          ctx,
          options.isRecording ? `REC ${tcFramesStr}` : dateStr,
          w - padX,
          textY,
          pxScale,
          'rgba(244, 243, 239, 0.74)',
          { align: 'right' }
        )
      }
      return true
    }

    return true
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas
  }
}
