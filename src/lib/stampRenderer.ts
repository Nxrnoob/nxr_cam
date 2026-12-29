import type { StampMode } from './types'

/**
 * Draws classic analog camera, camcorder, and cinema corner overlays onto a transparent
 * canvas uploaded to WebGL2 so timestamps and watermarks burn straight into live preview,
 * photos, burst stacks, and recorded videos without ever mirroring.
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

  private resize(width: number, height: number) {
    if (width <= 0 || height <= 0) return
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
      this.lastKey = ''
    }
  }

  private formatDate(d: Date): string {
    const yy = String(d.getFullYear()).slice(-2)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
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

  private formatTimecode(totalSec: number, fps = 30, includeFrames = false): string {
    const safeSec = Math.max(0, totalSec)
    const safeFps = Math.max(1, Math.round(fps || 30))
    const h = Math.floor(safeSec / 3600).toString().padStart(2, '0')
    const m = Math.floor((safeSec % 3600) / 60).toString().padStart(2, '0')
    const s = Math.floor(safeSec % 60).toString().padStart(2, '0')
    if (!includeFrames) return `${h}:${m}:${s}`
    const f = Math.floor(((safeSec % 1) * safeFps) % safeFps).toString().padStart(2, '0')
    return `${h}:${m}:${s}:${f}`
  }

  private drawQuartzText(
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    fontSize: number,
    isBw: boolean
  ) {
    ctx.font = `500 ${fontSize}px "IBM Plex Mono", monospace`
    ctx.textBaseline = 'bottom'
    ctx.textAlign = 'right'

    if (isBw) {
      // Exposed monochrome negative imprint: soft paper-white halo + crisp core
      ctx.shadowColor = 'rgba(255, 255, 255, 0.55)'
      ctx.shadowBlur = Math.max(2, Math.round(fontSize * 0.34))
      ctx.fillStyle = 'rgba(242, 240, 234, 0.90)'
      ctx.fillText(text, x, y)

      ctx.shadowBlur = Math.max(1, Math.round(fontSize * 0.08))
      ctx.shadowColor = 'rgba(255, 255, 255, 0.72)'
      ctx.fillStyle = '#faf8f3'
      ctx.fillText(text, x, y)
      return
    }

    // Authentic ~600nm quartz LED date-back imprint: deep red outer halo + amber-red core
    ctx.shadowColor = 'rgba(217, 38, 0, 0.88)'
    ctx.shadowBlur = Math.max(3, Math.round(fontSize * 0.42))
    ctx.fillStyle = '#d92600'
    ctx.fillText(text, x, y)

    ctx.shadowColor = 'rgba(255, 92, 24, 0.82)'
    ctx.shadowBlur = Math.max(2, Math.round(fontSize * 0.16))
    ctx.fillStyle = '#ff5c18'
    ctx.fillText(text, x, y)

    ctx.shadowBlur = 0
    ctx.fillStyle = 'rgba(255, 196, 138, 0.72)'
    ctx.fillText(text, x, y)
  }

  render(options: {
    mode: StampMode
    width: number
    height: number
    isRecording: boolean
    recordingSeconds: number
    frameCount?: number
    stockName?: string
    fps?: number
    isBw?: boolean
  }): boolean {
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

    const now = new Date()
    const safeFps = Math.max(1, Math.round(options.fps || 30))
    const isBw = Boolean(options.isBw)
    const dateStr = this.formatDate(now)
    const clockStr = this.formatClock(now)
    const tcStr = this.formatTimecode(options.recordingSeconds, safeFps, false)
    const tcFramesStr = this.formatTimecode(options.recordingSeconds, safeFps, true)
    const rawStock = (options.stockName || '').trim()
    const stock = (rawStock || 'DIGITAL RAW').toUpperCase()
    const frameNo = String((options.frameCount ?? 0) + 1).padStart(2, '0')
    const key = `${options.mode}|${options.isRecording ? 1 : 0}|${tcFramesStr}|${safeFps}|${isBw ? 1 : 0}|${dateStr}|${clockStr}|${stock}|${frameNo}|${targetW}x${targetH}`
    if (key === this.lastKey) return false
    this.lastKey = key

    const ctx = this.ctx
    if (!ctx) return false

    const w = this.canvas.width
    const h = this.canvas.height
    ctx.clearRect(0, 0, w, h)

    // Aspect-safe margins so portrait captures aren't lifted 13.5% across the subject
    const minDim = Math.min(w, h)
    const padX = Math.round(minDim * 0.056)
    const padY = Math.round(minDim * 0.050)
    const baseFont = Math.round(Math.max(14, minDim * 0.040))

    if (options.mode === 'date') {
      this.drawQuartzText(ctx, dateStr, w - padX, h - padY, baseFont, isBw)
      return true
    }

    if (options.mode === 'datetime') {
      const sz = Math.round(baseFont * 0.88)
      const txt = `${dateStr}  ${clockStr.slice(0, 5)}`
      this.drawQuartzText(ctx, txt, w - padX, h - padY, sz, isBw)
      return true
    }

    if (options.mode === 'timecode') {
      // Cinema viewfinder timecode stamp with :FF frame counter & fps tag
      const sz = Math.round(baseFont * 0.72)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.78)'
      ctx.shadowBlur = Math.max(4, Math.round(sz * 0.25))
      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'right'
      ctx.fillStyle = 'rgba(244, 243, 239, 0.92)'
      const rightLabel = options.isRecording
        ? `TC ${tcFramesStr}  ${safeFps}P`
        : `${dateStr}  ${clockStr}  ${safeFps}P`
      ctx.fillText(rightLabel, w - padX, h - padY)

      if (options.isRecording) {
        const dotR = Math.round(sz * 0.28)
        const recX = padX + dotR
        const recY = padY + sz * 0.55
        ctx.textBaseline = 'middle'
        ctx.textAlign = 'left'
        ctx.fillStyle = isBw ? '#f4f3ef' : '#e53935'
        ctx.beginPath()
        ctx.arc(recX, recY, dotR, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = 'rgba(244, 243, 239, 0.95)'
        ctx.fillText('REC', recX + dotR * 2.2, recY + 1)
      }
      return true
    }

    if (options.mode === 'camcorder') {
      // 90s MiniDV / Sony Handycam style corner stamp
      const sz = Math.round(baseFont * 0.78)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.85)'
      ctx.shadowBlur = Math.max(3, Math.round(sz * 0.2))

      ctx.textBaseline = 'top'
      ctx.textAlign = 'left'
      if (options.isRecording) {
        ctx.fillStyle = isBw ? '#f4f3ef' : '#ff3b30'
        ctx.beginPath()
        ctx.arc(padX + sz * 0.3, padY + sz * 0.45, sz * 0.28, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = 'rgba(245, 245, 240, 0.96)'
        ctx.fillText('REC', padX + sz * 0.85, padY)
      } else {
        ctx.fillStyle = 'rgba(245, 245, 240, 0.90)'
        ctx.fillText('STBY', padX, padY)
      }

      ctx.textAlign = 'right'
      ctx.fillStyle = 'rgba(245, 245, 240, 0.90)'
      ctx.fillText(options.isRecording ? tcStr : 'SP', w - padX, padY)

      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'left'
      ctx.fillStyle = 'rgba(245, 245, 240, 0.92)'
      ctx.fillText(dateStr, padX, h - padY)

      ctx.textAlign = 'right'
      ctx.fillText(clockStr, w - padX, h - padY)
      return true
    }

    if (options.mode === 'vhs') {
      // Classic 1989 VHS camcorder OSD (PLAY / REC, SP, PM 2:41, DEC 29 2026)
      const sz = Math.round(baseFont * 0.88)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.9)'
      ctx.shadowBlur = Math.max(2, Math.round(sz * 0.12))

      ctx.textBaseline = 'top'
      ctx.textAlign = 'left'
      ctx.fillStyle = options.isRecording && !isBw ? '#ff4d42' : '#f2f2ee'
      ctx.fillText(options.isRecording ? '● REC' : 'PLAY ▸', padX, padY)

      ctx.textAlign = 'right'
      ctx.fillStyle = '#f2f2ee'
      ctx.fillText('SP', w - padX, padY)

      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'left'
      ctx.fillText(this.formatVhsTime(now), padX, h - padY - sz * 1.15)
      ctx.fillText(this.formatVhsDate(now), padX, h - padY)

      ctx.textAlign = 'right'
      ctx.fillText(tcStr, w - padX, h - padY)
      return true
    }

    if (options.mode === 'filmframe') {
      // 35mm film rebate margin bars with subtle inner rounded gate corners and orange edge ticks
      const barH = Math.round(h * 0.082)
      const sidePad = Math.max(4, Math.round(w * 0.012))
      const innerR = Math.max(6, Math.round(minDim * 0.018))
      const rebateColor = '#09090a'

      // Draw full matte frame around a rounded inner exposure gate
      ctx.save()
      ctx.fillStyle = rebateColor
      ctx.beginPath()
      ctx.rect(0, 0, w, h)
      const gx = sidePad
      const gy = barH
      const gw = Math.max(1, w - sidePad * 2)
      const gh = Math.max(1, h - barH * 2)
      ctx.moveTo(gx + innerR, gy)
      ctx.lineTo(gx + gw - innerR, gy)
      ctx.quadraticCurveTo(gx + gw, gy, gx + gw, gy + innerR)
      ctx.lineTo(gx + gw, gy + gh - innerR)
      ctx.quadraticCurveTo(gx + gw, gy + gh, gx + gw - innerR, gy + gh)
      ctx.lineTo(gx + innerR, gy + gh)
      ctx.quadraticCurveTo(gx, gy + gh, gx, gy + gh - innerR)
      ctx.lineTo(gx, gy + innerR)
      ctx.quadraticCurveTo(gx, gy, gx + innerR, gy)
      ctx.closePath()
      ctx.fill('evenodd')
      ctx.restore()

      // Crisp Kodak-style orange edge ticks along top and bottom gate seams
      const tickColor = isBw ? 'rgba(232, 230, 224, 0.72)' : 'rgba(255, 138, 42, 0.80)'
      const tickStep = Math.max(16, Math.round(w * 0.032))
      const tickH = Math.max(3, Math.round(barH * 0.12))
      const tickW = Math.max(1, Math.round(w * 0.0014))
      ctx.fillStyle = tickColor
      for (let tx = padX; tx < w - padX; tx += tickStep) {
        ctx.fillRect(tx, barH - tickH - 1, tickW, tickH)
        ctx.fillRect(tx, h - barH + 1, tickW, tickH)
      }

      const sz = Math.max(11, Math.round(barH * 0.30))
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowBlur = 0
      ctx.fillStyle = isBw ? 'rgba(238, 236, 230, 0.88)' : 'rgba(255, 146, 52, 0.90)'
      ctx.textBaseline = 'middle'

      const stockLabel = rawStock ? stock.slice(0, 22) : 'DIGITAL RAW'
      ctx.textAlign = 'left'
      ctx.fillText(`▸ ${frameNo}A   ${stockLabel}`, padX, barH * 0.44)
      ctx.textAlign = 'right'
      ctx.fillText(`SAFETY FILM   ${dateStr}`, w - padX, barH * 0.44)

      ctx.textAlign = 'left'
      ctx.fillText(stockLabel, padX, h - barH * 0.44)
      ctx.textAlign = 'center'
      ctx.fillText(`▸ ${frameNo}`, w / 2, h - barH * 0.44)
      ctx.textAlign = 'right'
      ctx.fillText(clockStr.slice(0, 5), w - padX, h - barH * 0.44)
      return true
    }

    if (options.mode === 'cine') {
      // Dynamic 2.39:1 cinema scope matte (gracefully clamped on portrait so it never slits the frame)
      const aspect = w / Math.max(1, h)
      let barH = 0
      if (aspect >= 1.15) {
        if (aspect < 2.39) {
          const activeH = w / 2.39
          barH = Math.round((h - activeH) / 2)
        }
      } else {
        // Portrait fallback: gentle letterbox framing that keeps the subject open
        const targetRatio = Math.max(aspect * 1.18, 0.72)
        const activeH = w / targetRatio
        barH = Math.max(0, Math.round((h - activeH) / 2))
      }

      if (barH > 0) {
        ctx.fillStyle = '#050506'
        ctx.fillRect(0, 0, w, barH)
        ctx.fillRect(0, h - barH, w, barH)

        const sz = Math.max(10, Math.round(barH * 0.16))
        ctx.font = `400 ${sz}px "IBM Plex Mono", monospace`
        ctx.shadowBlur = 0
        ctx.fillStyle = 'rgba(244, 243, 239, 0.56)'
        ctx.textBaseline = 'middle'

        ctx.textAlign = 'left'
        ctx.fillText(rawStock ? stock.slice(0, 24) : '2.39:1', padX, h - barH * 0.5)
        ctx.textAlign = 'right'
        ctx.fillText(options.isRecording ? `REC  ${tcFramesStr}` : dateStr, w - padX, h - barH * 0.5)
      } else {
        // Already ultrawide >= 2.39:1: just render a quiet edge caption
        const sz = Math.round(baseFont * 0.52)
        ctx.font = `400 ${sz}px "IBM Plex Mono", monospace`
        ctx.shadowColor = 'rgba(0, 0, 0, 0.72)'
        ctx.shadowBlur = 4
        ctx.fillStyle = 'rgba(244, 243, 239, 0.72)'
        ctx.textBaseline = 'bottom'
        ctx.textAlign = 'left'
        ctx.fillText(rawStock ? stock.slice(0, 24) : '2.39:1', padX, h - padY)
        ctx.textAlign = 'right'
        ctx.fillText(options.isRecording ? `REC  ${tcFramesStr}` : dateStr, w - padX, h - padY)
      }
      return true
    }

    return true
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas
  }
}
