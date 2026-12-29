function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
}

/**
 * Picks a hardware-accelerated codec first.
 * VP9 is intentionally deprioritized on mobile because most Android phones fall back
 * to software CPU VP9 encoding, turning recordings into a choppy slideshow.
 */
export function pickVideoMime(hasAudio: boolean): string {
  const mobile = isMobileDevice()
  const options = hasAudio
    ? mobile
      ? [
          'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
          'video/mp4;codecs=h264,aac',
          'video/webm;codecs=h264,opus',
          'video/webm;codecs=vp8,opus',
          'video/mp4',
          'video/webm;codecs=vp9,opus',
          'video/webm',
        ]
      : [
          'video/webm;codecs=vp9,opus',
          'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
          'video/webm;codecs=vp8,opus',
          'video/mp4',
          'video/webm',
        ]
    : mobile
      ? [
          'video/mp4;codecs=avc1.42E01E',
          'video/mp4;codecs=h264',
          'video/webm;codecs=h264',
          'video/webm;codecs=vp8',
          'video/mp4',
          'video/webm;codecs=vp9',
          'video/webm',
        ]
      : [
          'video/webm;codecs=vp9',
          'video/mp4;codecs=avc1.42E01E',
          'video/webm;codecs=vp8',
          'video/mp4',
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
  if (isMobileDevice()) {
    // Keep mobile hardware encoders well below thermal/queue throttle ceilings
    if (pixels >= 1920 * 1080) return 2_800_000
    if (pixels >= 1280 * 720) return 1_800_000
    return 1_200_000
  }
  const scale = fps >= 50 ? 1.35 : 1.0
  if (pixels >= 3840 * 2160) return Math.round(14_000_000 * scale)
  if (pixels >= 1920 * 1080) return Math.round(8_000_000 * scale)
  if (pixels >= 1280 * 720) return Math.round(5_000_000 * scale)
  return Math.round(3_000_000 * scale)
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
  private finalized = false
  private stopWatchdog: number | undefined
  private onStopCallback: ((result: VideoRecorderResult | null) => void) | null = null

  isRecording(): boolean {
    return this.active
  }

  getMimeType(): string {
    return this.mimeType
  }

  private finalize() {
    if (this.finalized) return
    this.finalized = true
    window.clearTimeout(this.stopWatchdog)
    this.stopWatchdog = undefined

    const cb = this.onStopCallback
    this.onStopCallback = null

    const recordedMime = this.recorder?.mimeType || this.mimeType || 'video/webm'
    const collected = this.chunks
    this.chunks = []
    this.active = false
    this.recorder = null
    this.cleanupStream()

    if (collected.length === 0) {
      cb?.(null)
      return
    }

    const blob = new Blob(collected, { type: recordedMime })
    cb?.({ blob, mime: recordedMime })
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

    const liveAudio =
      options.audioTrack && options.audioTrack.readyState === 'live' ? options.audioTrack : null
    const mime = pickVideoMime(Boolean(liveAudio))
    if (!mime) return false

    this.mimeType = mime
    this.chunks = []
    this.finalized = false
    this.onStopCallback = options.onStop

    const maxFps = isMobileDevice() ? 30 : 60
    const safeFps = Math.max(24, Math.min(maxFps, Math.round(options.fps || 30)))
    const captured = options.canvas.captureStream(safeFps)
    this.canvasStream = captured

    const tracks: MediaStreamTrack[] = [...captured.getVideoTracks()]
    if (liveAudio) tracks.push(liveAudio)
    const combined = new MediaStream(tracks)

    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(combined, {
        mimeType: mime,
        videoBitsPerSecond: estimateVideoBitrate(options.width, options.height, safeFps),
      })
    } catch {
      try {
        recorder = new MediaRecorder(combined)
        this.mimeType = recorder.mimeType || mime
      } catch {
        this.cleanupStream()
        this.onStopCallback = null
        return false
      }
    }

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) this.chunks.push(event.data)
    }

    recorder.onerror = () => {
      this.finalize()
    }

    recorder.onstop = () => {
      this.finalize()
    }

    this.recorder = recorder
    this.active = true
    try {
      // 1s chunks reduce GC & encoder queue overhead significantly vs 250ms on phones
      recorder.start(1000)
    } catch {
      this.finalize()
      return false
    }
    return true
  }

  stop() {
    if (!this.active && !this.recorder) return

    const rec = this.recorder
    if (!rec || rec.state === 'inactive') {
      this.finalize()
      return
    }

    window.clearTimeout(this.stopWatchdog)
    this.stopWatchdog = window.setTimeout(() => {
      this.finalize()
    }, 1500)

    try {
      rec.requestData()
    } catch {
      // ignore if unsupported in current state
    }

    try {
      rec.stop()
    } catch {
      this.finalize()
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
    this.onStopCallback = null
    window.clearTimeout(this.stopWatchdog)
    this.stopWatchdog = undefined
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop()
      } catch {
        // ignore
      }
    }
    this.active = false
    this.finalized = true
    this.cleanupStream()
    this.chunks = []
    this.recorder = null
  }
}
