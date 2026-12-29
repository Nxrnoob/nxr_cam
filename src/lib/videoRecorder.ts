export function pickVideoMime(): string {
  const options = [
    'video/webm;codecs=vp9,opus',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=h264,aac',
    'video/mp4',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ]
  for (const candidate of options) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate)) {
      return candidate
    }
  }
  return ''
}

function estimateVideoBitrate(width: number, height: number, fps: number): number {
  const pixels = Math.max(width * height, 640 * 480)
  const scale = fps >= 50 ? 1.35 : 1.0
  if (pixels >= 3840 * 2160) return Math.round(18_000_000 * scale)
  if (pixels >= 1920 * 1080) return Math.round(10_000_000 * scale)
  if (pixels >= 1280 * 720) return Math.round(6_000_000 * scale)
  return Math.round(3_500_000 * scale)
}

export interface VideoRecorderResult {
  blob: Blob
  mime: string
}

export class VideoRecorderController {
  private recorder: MediaRecorder | null = null
  private canvasStream: MediaStream | null = null
  private chunks: Blob[] = []
  private mimeType = ''
  private active = false

  isRecording(): boolean {
    return this.active
  }

  getMimeType(): string {
    return this.mimeType
  }

  start(options: {
    canvas: HTMLCanvasElement
    audioTrack?: MediaStreamTrack | null
    fps: number
    width: number
    height: number
    onStop: (result: VideoRecorderResult | null) => void
  }): boolean {
    if (this.active) return false

    const mime = pickVideoMime()
    if (!mime) return false
    this.mimeType = mime
    this.chunks = []

    const safeFps = Math.max(24, Math.min(60, Math.round(options.fps || 30)))
    const captured = options.canvas.captureStream(safeFps)
    this.canvasStream = captured

    const tracks: MediaStreamTrack[] = [...captured.getVideoTracks()]
    if (options.audioTrack && options.audioTrack.readyState === 'live') {
      tracks.push(options.audioTrack)
    }
    const combined = new MediaStream(tracks)

    const recorder = new MediaRecorder(combined, {
      mimeType: mime,
      videoBitsPerSecond: estimateVideoBitrate(options.width, options.height, safeFps),
    })

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.chunks.push(event.data)
    }

    recorder.onstop = () => {
      const wasActive = this.active
      this.active = false
      this.cleanupStream()

      if (!wasActive || this.chunks.length === 0) {
        this.chunks = []
        options.onStop(null)
        return
      }

      const finalMime = recorder.mimeType || this.mimeType || 'video/webm'
      const blob = new Blob(this.chunks, { type: finalMime })
      this.chunks = []
      this.recorder = null
      options.onStop({ blob, mime: finalMime })
    }

    this.recorder = recorder
    this.active = true
    recorder.start(250)
    return true
  }

  stop() {
    if (!this.recorder || !this.active) {
      this.cleanupStream()
      this.active = false
      return
    }
    if (this.recorder.state !== 'inactive') {
      this.recorder.stop()
    }
  }

  private cleanupStream() {
    if (!this.canvasStream) return
    for (const track of this.canvasStream.getTracks()) {
      track.stop()
    }
    this.canvasStream = null
  }

  destroy() {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.active = false
      this.recorder.stop()
    }
    this.cleanupStream()
    this.chunks = []
    this.recorder = null
  }
}
