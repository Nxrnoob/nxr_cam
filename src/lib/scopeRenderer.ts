export type ScopeMode = 'histogram' | 'waveform' | 'parade'

const SAMPLE_W = 128
const SAMPLE_H = 72
const WAVE_H = 72
const PARADE_BAND_W = 42 // 3 * 42 + 2 gaps = 128
const PARADE_GAP = 1
const BINS = 256

const BG_COLOR = '#080809'
const TICK_COLOR = 'rgba(255, 255, 255, 0.14)'
const GRATICULE_COLOR = 'rgba(255, 255, 255, 0.22)'
const LABEL_COLOR = 'rgba(235, 235, 240, 0.56)'
const MODE_LABEL_COLOR = 'rgba(235, 235, 240, 0.42)'
const MODE_FONT = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace'
const CLIP_COLOR = '#ff3b30'
const BORDER_BAND_Y = Math.max(1, Math.round(SAMPLE_H * 0.14))
const BORDER_BAND_X = Math.max(1, Math.round(SAMPLE_W * 0.14))
const DARK_REBATE_MAX = 14

/**
 * Lightweight Canvas2D exposure scope renderer designed for zero GPU stalls on mobile.
 * Draws the source into an internal 128x72 CPU-backed canvas (never calling full-res gl.readPixels)
 * and reuses pre-allocated typed arrays and ImageData buffers across frames.
 */
export class ScopeRenderer {
  private readonly sampleCanvas: HTMLCanvasElement
  private readonly sampleCtx: CanvasRenderingContext2D | null

  // Offscreen raster surface for density scopes (waveform & parade)
  private readonly plotCanvas: HTMLCanvasElement
  private readonly plotCtx: CanvasRenderingContext2D | null
  private readonly plotImageData: ImageData | null

  // Pre-allocated zero-GC histograms & waveform accumulation grids
  private readonly histL = new Uint32Array(BINS)
  private readonly histR = new Uint32Array(BINS)
  private readonly histG = new Uint32Array(BINS)
  private readonly histB = new Uint32Array(BINS)

  private readonly waveL = new Uint32Array(SAMPLE_W * WAVE_H)
  private readonly waveR = new Uint32Array(PARADE_BAND_W * WAVE_H)
  private readonly waveG = new Uint32Array(PARADE_BAND_W * WAVE_H)
  private readonly waveB = new Uint32Array(PARADE_BAND_W * WAVE_H)

  constructor() {
    this.sampleCanvas = document.createElement('canvas')
    this.sampleCanvas.width = SAMPLE_W
    this.sampleCanvas.height = SAMPLE_H
    this.sampleCtx = this.sampleCanvas.getContext('2d', { willReadFrequently: true })

    this.plotCanvas = document.createElement('canvas')
    this.plotCanvas.width = SAMPLE_W
    this.plotCanvas.height = WAVE_H
    this.plotCtx = this.plotCanvas.getContext('2d')
    this.plotImageData = this.plotCtx ? this.plotCtx.createImageData(SAMPLE_W, WAVE_H) : null
  }

  render(
    source: HTMLCanvasElement | HTMLVideoElement,
    target: HTMLCanvasElement,
    mode: ScopeMode,
  ): void {
    const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.width
    const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.height
    const dstW = target.width
    const dstH = target.height
    if (srcW === 0 || srcH === 0 || dstW === 0 || dstH === 0) return

    const sampleCtx = this.sampleCtx
    const ctx = target.getContext('2d')
    if (!sampleCtx || !ctx) return

    sampleCtx.drawImage(source, 0, 0, SAMPLE_W, SAMPLE_H)
    const pixels = sampleCtx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data

    ctx.save()
    ctx.fillStyle = BG_COLOR
    ctx.fillRect(0, 0, dstW, dstH)

    if (mode === 'histogram') {
      this.renderHistogram(ctx, pixels, dstW, dstH)
    } else if (mode === 'waveform') {
      this.renderWaveform(ctx, pixels, dstW, dstH)
    } else {
      this.renderParade(ctx, pixels, dstW, dstH)
    }

    ctx.restore()
  }

  private renderHistogram(
    ctx: CanvasRenderingContext2D,
    pixels: Uint8ClampedArray,
    w: number,
    h: number,
  ): void {
    const histL = this.histL
    const histR = this.histR
    const histG = this.histG
    const histB = this.histB
    histL.fill(0)
    histR.fill(0)
    histG.fill(0)
    histB.fill(0)

    // Skip near-black pixels in the outer border/rebate band (35mm sprockets,
    // letterbox bars, sprocket holes) so they don't pile a huge spike into bin 0
    // and jam the interior histogram scaling.
    for (let y = 0; y < SAMPLE_H; y++) {
      const inYBand = y < BORDER_BAND_Y || y >= SAMPLE_H - BORDER_BAND_Y
      const rowOffset = y * SAMPLE_W * 4
      for (let x = 0; x < SAMPLE_W; x++) {
        const inXBand = x < BORDER_BAND_X || x >= SAMPLE_W - BORDER_BAND_X
        const i = rowOffset + x * 4
        const r = pixels[i]
        const g = pixels[i + 1]
        const b = pixels[i + 2]
        if (
          (inYBand || inXBand) &&
          r <= DARK_REBATE_MAX &&
          g <= DARK_REBATE_MAX &&
          b <= DARK_REBATE_MAX
        ) {
          continue
        }
        // Fast integer Rec.709 luminance (54 + 183 + 19 = 256)
        const yLuma = (54 * r + 183 * g + 19 * b) >> 8
        histR[r]++
        histG[g]++
        histB[b]++
        histL[yLuma]++
      }
    }

    // Normalize against interior bins (1..254) so tiny clipped speculars don't flatten midtones
    let maxVal = 1
    for (let i = 1; i < BINS - 1; i++) {
      if (histL[i] > maxVal) maxVal = histL[i]
      if (histR[i] > maxVal) maxVal = histR[i]
      if (histG[i] > maxVal) maxVal = histG[i]
      if (histB[i] > maxVal) maxVal = histB[i]
    }
    if (maxVal === 1) {
      maxVal = Math.max(1, histL[0], histL[255], histR[0], histR[255], histG[0], histG[255], histB[0], histB[255])
    }

    const padTop = 6
    const padBottom = 2
    const plotH = Math.max(1, h - padTop - padBottom)
    const baseY = h - padBottom

    // Hairline 25 / 50 / 75 / 100% IRE ticks
    ctx.strokeStyle = TICK_COLOR
    ctx.lineWidth = 1
    for (const ire of [0.25, 0.5, 0.75, 1.0]) {
      const x = Math.round(ire * (w - 1)) + 0.5
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, h)
      ctx.stroke()
    }

    // Subtle RGB overlay fills
    this.drawHistArea(ctx, histR, maxVal, w, baseY, plotH, 'rgba(255, 78, 78, 0.28)')
    this.drawHistArea(ctx, histG, maxVal, w, baseY, plotH, 'rgba(72, 224, 128, 0.24)')
    this.drawHistArea(ctx, histB, maxVal, w, baseY, plotH, 'rgba(84, 152, 255, 0.28)')

    // Crisp luma fill + hairline cap
    this.drawHistArea(ctx, histL, maxVal, w, baseY, plotH, 'rgba(235, 235, 240, 0.50)')
    this.drawHistStroke(ctx, histL, maxVal, w, baseY, plotH, 'rgba(248, 248, 252, 0.90)')

    // Red clip pip on bin 255
    const clipped = histL[255] > 0 || histR[255] > 0 || histG[255] > 0 || histB[255] > 0
    if (clipped) {
      const pipW = Math.max(2, Math.round(w / 80))
      const ratio = Math.min(1, Math.max(histL[255], histR[255], histG[255], histB[255]) / maxVal)
      const pipH = Math.max(4, Math.round(ratio * plotH))
      ctx.fillStyle = CLIP_COLOR
      ctx.fillRect(w - pipW, baseY - pipH, pipW, pipH)
      // Top indicator dot so even single-pixel clipping is unmissable
      ctx.fillRect(w - pipW - 1, 1, pipW + 1, 3)
    }

    this.drawModeLabel(ctx, w, h, 'HIST')
  }

  private drawHistArea(
    ctx: CanvasRenderingContext2D,
    bins: Uint32Array,
    maxVal: number,
    w: number,
    baseY: number,
    plotH: number,
    fill: string,
  ): void {
    const stepX = w / (BINS - 1)
    ctx.fillStyle = fill
    ctx.beginPath()
    ctx.moveTo(0, baseY)
    for (let i = 0; i < BINS; i++) {
      const norm = Math.min(1, bins[i] / maxVal)
      ctx.lineTo(i * stepX, baseY - norm * plotH)
    }
    ctx.lineTo(w, baseY)
    ctx.closePath()
    ctx.fill()
  }

  private drawHistStroke(
    ctx: CanvasRenderingContext2D,
    bins: Uint32Array,
    maxVal: number,
    w: number,
    baseY: number,
    plotH: number,
    stroke: string,
  ): void {
    const stepX = w / (BINS - 1)
    ctx.strokeStyle = stroke
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let i = 0; i < BINS; i++) {
      const norm = Math.min(1, bins[i] / maxVal)
      const x = i * stepX
      const y = baseY - norm * plotH
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
  }

  private renderWaveform(
    ctx: CanvasRenderingContext2D,
    pixels: Uint8ClampedArray,
    w: number,
    h: number,
  ): void {
    const plotCtx = this.plotCtx
    const img = this.plotImageData
    if (!plotCtx || !img) return

    const wave = this.waveL
    wave.fill(0)

    const maxRow = WAVE_H - 1
    let maxDensity = 1
    for (let y = 0; y < SAMPLE_H; y++) {
      const rowOffset = y * SAMPLE_W * 4
      for (let x = 0; x < SAMPLE_W; x++) {
        const idx = rowOffset + x * 4
        const luma = (54 * pixels[idx] + 183 * pixels[idx + 1] + 19 * pixels[idx + 2]) >> 8
        // 255 must land on row 0 (top), 0 on row maxRow (bottom)
        const plotY = maxRow - Math.round((luma * maxRow) / 255)
        const cell = plotY * SAMPLE_W + x
        const count = ++wave[cell]
        if (count > maxDensity) maxDensity = count
      }
    }

    const data = img.data
    const logMax = Math.log1p(maxDensity)
    for (let i = 0; i < wave.length; i++) {
      const o = i * 4
      const v = wave[i]
      if (v === 0) {
        data[o] = 8
        data[o + 1] = 8
        data[o + 2] = 9
        data[o + 3] = 255
        continue
      }
      // Logarithmic phosphor response brings out dim highlights and dense midtones
      const t = Math.min(1, Math.pow(Math.log1p(v) / logMax, 0.72) * 1.15)
      data[o] = Math.round(8 + t * 186)
      data[o + 1] = Math.round(8 + t * 244)
      data[o + 2] = Math.round(9 + t * 206)
      data[o + 3] = 255
    }

    plotCtx.putImageData(img, 0, 0)
    ctx.imageSmoothingEnabled = true
    ctx.drawImage(this.plotCanvas, 0, 0, w, h)

    this.drawIreGraticules(ctx, w, h)
    this.drawModeLabel(ctx, w, h, 'WAVE')
  }

  private renderParade(
    ctx: CanvasRenderingContext2D,
    pixels: Uint8ClampedArray,
    w: number,
    h: number,
  ): void {
    const plotCtx = this.plotCtx
    const img = this.plotImageData
    if (!plotCtx || !img) return

    const waveR = this.waveR
    const waveG = this.waveG
    const waveB = this.waveB
    waveR.fill(0)
    waveG.fill(0)
    waveB.fill(0)

    const maxRow = WAVE_H - 1
    let maxDensity = 1

    for (let y = 0; y < SAMPLE_H; y++) {
      const rowOffset = y * SAMPLE_W * 4
      for (let x = 0; x < SAMPLE_W; x++) {
        const idx = rowOffset + x * 4
        const bx = Math.min(PARADE_BAND_W - 1, Math.floor((x * PARADE_BAND_W) / SAMPLE_W))

        const rY = maxRow - Math.round((pixels[idx] * maxRow) / 255)
        const gY = maxRow - Math.round((pixels[idx + 1] * maxRow) / 255)
        const bY = maxRow - Math.round((pixels[idx + 2] * maxRow) / 255)

        const cR = ++waveR[rY * PARADE_BAND_W + bx]
        const cG = ++waveG[gY * PARADE_BAND_W + bx]
        const cB = ++waveB[bY * PARADE_BAND_W + bx]
        if (cR > maxDensity) maxDensity = cR
        if (cG > maxDensity) maxDensity = cG
        if (cB > maxDensity) maxDensity = cB
      }
    }

    const data = img.data
    // Clear full buffer (including 1px matte gaps between bands)
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 8
      data[i + 1] = 8
      data[i + 2] = 9
      data[i + 3] = 255
    }

    const logMax = Math.log1p(maxDensity)
    const bandOffsets = [0, PARADE_BAND_W + PARADE_GAP, (PARADE_BAND_W + PARADE_GAP) * 2]

    for (let py = 0; py < WAVE_H; py++) {
      const dstRow = py * SAMPLE_W
      const srcRow = py * PARADE_BAND_W
      for (let bx = 0; bx < PARADE_BAND_W; bx++) {
        const src = srcRow + bx

        const vr = waveR[src]
        if (vr > 0) {
          const t = Math.min(1, Math.pow(Math.log1p(vr) / logMax, 0.72) * 1.18)
          const o = (dstRow + bandOffsets[0] + bx) * 4
          data[o] = Math.round(8 + t * 247)
          data[o + 1] = Math.round(8 + t * 72)
          data[o + 2] = Math.round(9 + t * 62)
        }

        const vg = waveG[src]
        if (vg > 0) {
          const t = Math.min(1, Math.pow(Math.log1p(vg) / logMax, 0.72) * 1.18)
          const o = (dstRow + bandOffsets[1] + bx) * 4
          data[o] = Math.round(8 + t * 64)
          data[o + 1] = Math.round(8 + t * 238)
          data[o + 2] = Math.round(9 + t * 116)
        }

        const vb = waveB[src]
        if (vb > 0) {
          const t = Math.min(1, Math.pow(Math.log1p(vb) / logMax, 0.72) * 1.18)
          const o = (dstRow + bandOffsets[2] + bx) * 4
          data[o] = Math.round(8 + t * 76)
          data[o + 1] = Math.round(8 + t * 144)
          data[o + 2] = Math.round(9 + t * 246)
        }
      }
    }

    plotCtx.putImageData(img, 0, 0)
    ctx.imageSmoothingEnabled = true
    ctx.drawImage(this.plotCanvas, 0, 0, w, h)

    // Subtle divider lines between R / G / B parades
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)'
    ctx.fillRect(Math.round(w / 3), 0, 1, h)
    ctx.fillRect(Math.round((w * 2) / 3), 0, 1, h)

    this.drawIreGraticules(ctx, w, h)

    // Crisp channel tags
    ctx.font = MODE_FONT
    ctx.textBaseline = 'top'
    ctx.textAlign = 'left'
    ctx.fillStyle = 'rgba(255, 110, 100, 0.82)'
    ctx.fillText('R', 4, 2)
    ctx.fillStyle = 'rgba(100, 236, 148, 0.82)'
    ctx.fillText('G', Math.round(w / 3) + 5, 2)
    ctx.fillStyle = 'rgba(116, 174, 255, 0.82)'
    ctx.fillText('B', Math.round((w * 2) / 3) + 5, 2)

    this.drawModeLabel(ctx, w, h, 'PARADE')
  }

  private drawModeLabel(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    label: string,
  ): void {
    ctx.save()
    ctx.font = MODE_FONT
    ctx.textAlign = 'left'
    ctx.textBaseline = 'bottom'
    ctx.fillStyle = MODE_LABEL_COLOR
    ctx.fillText(label, 4, h - 3)
    ctx.restore()
  }

  private drawIreGraticules(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.strokeStyle = GRATICULE_COLOR
    ctx.lineWidth = 1
    ctx.setLineDash([2, 3])
    ctx.font = MODE_FONT
    ctx.fillStyle = LABEL_COLOR
    ctx.textAlign = 'right'

    for (const ire of [0, 50, 70, 100]) {
      const rawY = Math.round(((100 - ire) / 100) * (h - 2)) + 1
      const y = rawY + 0.5
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(w, y)
      ctx.stroke()

      ctx.textBaseline = ire === 100 ? 'top' : ire === 0 ? 'bottom' : 'middle'
      ctx.fillText(String(ire), w - 3, ire === 100 ? 2 : ire === 0 ? h - 2 : rawY)
    }
    ctx.setLineDash([])
  }

  dispose(): void {
    this.sampleCanvas.width = 0
    this.sampleCanvas.height = 0
    this.plotCanvas.width = 0
    this.plotCanvas.height = 0
  }
}
