import type { StampMode } from './types'

/**
 * Draws classic analog camera / camcorder corner overlays onto a transparent canvas
 * uploaded once per second to WebGL2 so timestamps and watermarks burn straight into
 * live preview, photos, burst stacks, and recorded videos without ever mirroring.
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

  /**
   * Redraws only when visible content changes. Returns true if WebGL texture should re-upload.
   */
  render(options: {
    mode: StampMode
    width: number
    height: number
    isRecording: boolean
    recordingSeconds: number
    stockName?: string
  }): boolean {
    if (options.mode === 'off') {
      if (this.lastKey === 'off') return false
      this.lastKey = 'off'
      this.ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height)
      return true
    }

    // Clamp internal stamp canvas resolution for lightweight GPU uploads
    const targetW = Math.min(1280, Math.max(640, options.width || 1280))
    const targetH = Math.round(targetW * ((options.height || 720) / (options.width || 1280)))
    this.resize(targetW, targetH)

    const now = new Date()
    const dateStr = this.formatDate(now)
    const clockStr = this.formatClock(now)
    const tcStr = this.formatTimecode(options.recordingSeconds)
    const key = `${options.mode}|${options.isRecording ? 1 : 0}|${options.recordingSeconds}|${dateStr}|${clockStr}|${targetW}x${targetH}`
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

    ctx.textBaseline = 'bottom'

    if (options.mode === 'date') {
      // Classic 90s Contax T2 / Yashica quartz amber LED date imprint
      ctx.font = `500 ${baseFont}px "IBM Plex Mono", monospace`
      ctx.textAlign = 'right'
      ctx.shadowColor = 'rgba(255, 100, 15, 0.85)'
      ctx.shadowBlur = Math.round(baseFont * 0.36)
      ctx.fillStyle = '#ff9c42'
      ctx.fillText(dateStr, w - padX, h - padY)

      // Subtle hot core pass for realistic exposed-film LED glow
      ctx.shadowBlur = 2
      ctx.shadowColor = 'rgba(255, 224, 170, 0.7)'
      ctx.fillStyle = '#ffd29d'
      ctx.fillText(dateStr, w - padX, h - padY)
      return true
    }

    if (options.mode === 'timecode') {
      // Classic cinema viewfinder timecode stamp
      const sz = Math.round(baseFont * 0.78)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.75)'
      ctx.shadowBlur = 6

      // Bottom-right timecode
      ctx.textAlign = 'right'
      ctx.fillStyle = 'rgba(244, 243, 239, 0.92)'
      const label = options.isRecording ? `TC ${tcStr}` : `${dateStr}  ${clockStr}`
      ctx.fillText(label, w - padX, h - padY)

      // Small red REC indicator while recording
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
      const sz = Math.round(baseFont * 0.82)
      ctx.font = `500 ${sz}px "IBM Plex Mono", monospace`
      ctx.shadowColor = 'rgba(0, 0, 0, 0.82)'
      ctx.shadowBlur = 5

      // Top-left status: REC / STBY + SP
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
        ctx.fillStyle = 'rgba(245, 245, 240, 0.88)'
        ctx.fillText('STBY', padX, padY)
      }

      // Top-right format mode
      ctx.textAlign = 'right'
      ctx.fillStyle = 'rgba(245, 245, 240, 0.88)'
      ctx.fillText(options.isRecording ? tcStr : 'SP', w - padX, padY)

      // Bottom-left date
      ctx.textBaseline = 'bottom'
      ctx.textAlign = 'left'
      ctx.fillStyle = 'rgba(245, 245, 240, 0.92)'
      ctx.fillText(`${dateStr}`, padX, h - padY)

      // Bottom-right clock
      ctx.textAlign = 'right'
      ctx.fillText(clockStr, w - padX, h - padY)
      return true
    }

    return true
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas
  }
}
