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

  private formatTimecode(totalSec: number): string {
    const h = Math.floor(totalSec / 3600).toString().padStart(2, '0')
    const m = Math.floor((totalSec % 3600) / 60).toString().padStart(2, '0')
    const s = Math.floor(totalSec % 60).toString().padStart(2, '0')
    return `${h}:${m}:${s}`
  }

  render(options: {
    mode: StampMode
    width: number
    height: number
    isRecording: boolean
    recordingSeconds: number
    frameCount?: number
    stockName?: string
  }): boolean {
    if (options.mode === 'off') {
      if (this.lastKey === 'off') return false
      this.lastKey = 'off'
      this.ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height)
      return true
    }

    const targetW = Math.min(1280, Math.max(640, options.width || 1280))
    const targetH = Math.round(targetW * ((options.height || 720) / (options.width || 1280)))
    this.resize(targetW, targetH)

    const now = new Date()
    const dateStr = this.formatDate(now)
    const clockStr = this.formatClock(now)
    const tcStr = this.formatTimecode(options.recordingSeconds)
    const stock = (options.stockName || 'NXR 400').toUpperCase()
    const frameNo = String((options.frameCount ?? 0) + 1).padStart(2, '0')
    const key = `${options.mode}|${options.isRecording ? 1 : 0}|${options.recordingSeconds}|${dateStr}|${clockStr}|${stock}|${frameNo}|${targetW}x${targetH}`
    if (key === this.lastKey) return false
    this.lastKey = key

    const ctx = this.ctx
    if (!ctx) return false

    const w = this.canvas.width
    const h = this.canvas.height
    ctx.clearRect(0, 0, w, h)

    const padX = Math.round(w * 0.048)
    const padY = Math.round(h * 0.135)
    const baseFont = Math.round(Math.max(18, Math.min(34, h * 0.042)))

    if (options.mode === 'date') {
      // Classic 90s Contax T2 / Yashica quartz amber LED date imprint
      ctx.font = `500 ${baseFont}px "IBM Plex Mono", monospace`
      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'right'
      ctx.shadowColor = 'rgba(255, 100, 15, 0.85)'
      ctx.shadowBlur = Math.round(baseFont * 0.36)
      ctx.fillStyle = '#ff9c42'
      ctx.fillText(dateStr, w - padX, h - padY)

      ctx.shadowBlur = 2
      ctx.shadowColor = 'rgba(255, 224, 170, 0.7)'
      ctx.fillStyle = '#ffd29d'
      ctx.fillText(dateStr, w - padX, h - padY)
      return true
    }

    if (options.mode === 'datetime') {
      // Olympus Stylus / Konica Big Mini quartz date + HH:MM
      const sz = Math.round(baseFont * 0.88)
      const txt = `${dateStr}  ${clockStr.slice(0, 5)}`
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'right'
      ctx.shadowColor = 'rgba(255, 95, 10, 0.88)'
      ctx.shadowBlur = Math.round(sz * 0.34)
      ctx.fillStyle = '#ff9236'
      ctx.fillText(txt, w - padX, h - padY)

      ctx.shadowBlur = 2
      ctx.shadowColor = 'rgba(255, 224, 170, 0.65)'
      ctx.fillStyle = '#ffd098'
      ctx.fillText(txt, w - padX, h - padY)
      return true
    }

    if (options.mode === 'timecode') {
      // Cinema viewfinder timecode stamp
      const sz = Math.round(baseFont * 0.78)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.78)'
      ctx.shadowBlur = 6
      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'right'
      ctx.fillStyle = 'rgba(244, 243, 239, 0.92)'
      ctx.fillText(options.isRecording ? `TC ${tcStr}` : `${dateStr}  ${clockStr}`, w - padX, h - padY)

      if (options.isRecording) {
        const dotR = Math.round(sz * 0.28)
        const recX = padX + dotR
        const recY = padY + sz * 0.55
        ctx.textBaseline = 'middle'
        ctx.textAlign = 'left'
        ctx.fillStyle = '#e53935'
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
      const sz = Math.round(baseFont * 0.80)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.85)'
      ctx.shadowBlur = 5

      ctx.textBaseline = 'top'
      ctx.textAlign = 'left'
      if (options.isRecording) {
        ctx.fillStyle = '#ff3b30'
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
      const sz = Math.round(baseFont * 0.90)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.9)'
      ctx.shadowBlur = 3

      ctx.textBaseline = 'top'
      ctx.textAlign = 'left'
      ctx.fillStyle = options.isRecording ? '#ff4d42' : '#f2f2ee'
      ctx.fillText(options.isRecording ? '● REC' : 'PLAY ▸', padX, padY * 0.72)

      ctx.textAlign = 'right'
      ctx.fillStyle = '#f2f2ee'
      ctx.fillText('SP', w - padX, padY * 0.72)

      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'left'
      ctx.fillText(this.formatVhsTime(now), padX, h - padY * 0.98 - sz * 1.15)
      ctx.fillText(this.formatVhsDate(now), padX, h - padY * 0.98)

      ctx.textAlign = 'right'
      ctx.fillText(tcStr, w - padX, h - padY * 0.98)
      return true
    }

    if (options.mode === 'filmframe') {
      // 35mm film rebate margin bars with amber edge codes (like scanned Kodak negatives)
      const barH = Math.round(h * 0.08)
      ctx.fillStyle = '#09090a'
      ctx.fillRect(0, 0, w, barH)
      ctx.fillRect(0, h - barH, w, barH)

      const sz = Math.max(12, Math.round(barH * 0.34))
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowBlur = 0
      ctx.fillStyle = 'rgba(232, 164, 72, 0.88)'
      ctx.textBaseline = 'middle'

      ctx.textAlign = 'left'
      ctx.fillText(`▸ ${frameNo}A   ${stock.slice(0, 18)}`, padX, barH * 0.52)
      ctx.textAlign = 'right'
      ctx.fillText(`SAFETY FILM   ${dateStr}`, w - padX, barH * 0.52)

      ctx.textAlign = 'left'
      ctx.fillText(`NXR 400`, padX, h - barH * 0.48)
      ctx.textAlign = 'center'
      ctx.fillText(`▸ ${frameNo}`, w / 2, h - barH * 0.48)
      ctx.textAlign = 'right'
      ctx.fillText(clockStr.slice(0, 5), w - padX, h - barH * 0.48)
      return true
    }

    if (options.mode === 'cine') {
      // 2.39:1 cinema scope matte letterbox bars with quiet caption inside lower mat
      const barH = Math.round(h * 0.115)
      ctx.fillStyle = '#050506'
      ctx.fillRect(0, 0, w, barH)
      ctx.fillRect(0, h - barH, w, barH)

      const sz = Math.max(11, Math.round(barH * 0.22))
      ctx.font = `400 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowBlur = 0
      ctx.fillStyle = 'rgba(244, 243, 239, 0.62)'
      ctx.textBaseline = 'middle'

      ctx.textAlign = 'left'
      ctx.fillText(stock.slice(0, 22), padX, h - barH * 0.48)
      ctx.textAlign = 'right'
      ctx.fillText(options.isRecording ? `REC  ${tcStr}` : dateStr, w - padX, h - barH * 0.48)
      return true
    }

    return true
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas
  }
}
