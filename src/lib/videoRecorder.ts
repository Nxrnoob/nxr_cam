function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
}

function buildCodecCandidates(hasAudio: boolean, width = 1280, height = 720): string[] {
  const mobile = isMobileDevice()
  const pixels = Math.max(width * height, 640 * 480)
  const is4k = pixels >= 3840 * 2160 || width >= 3000
  const is1080 = !is4k && (pixels >= 1920 * 1080 || width >= 1600)

  // Always prioritize universal H.264 (avc1) MP4 + AAC-LC for WhatsApp/Instagram/Telegram
  // compatibility (never lead with L3.0 avc1.42E01E or HEVC hvc1 which WhatsApp rejects!).
  const hwProfiles = is4k
    ? [
        'avc1.4D0033', // H.264 Main L5.1 (4K, universal)
        'avc1.640033', // H.264 High L5.1 (4K)
        'avc1.4D0032', // H.264 Main L5.0
        'avc1.640032', // H.264 High L5.0
        'avc1.4D002A', // H.264 Main L4.2
        'avc1.64002A', // H.264 High L4.2
        'avc1.4D0028', // H.264 Main L4.0
        'avc1.640028', // H.264 High L4.0
        'avc1.42E01F', // H.264 Constrained Baseline L3.1
        'hvc1.1.6.L150.B0', // HEVC fallback only
      ]
    : is1080
      ? [
          'avc1.4D002A', // H.264 Main L4.2 (1080p60, universal)
          'avc1.4D0028', // H.264 Main L4.0 (1080p30, universal)
          'avc1.64002A', // H.264 High L4.2
          'avc1.640028', // H.264 High L4.0
          'avc1.42E01F', // H.264 Constrained Baseline L3.1
          'hvc1.1.6.L120.B0', // HEVC fallback only
        ]
      : [
          'avc1.4D001F', // H.264 Main L3.1 (720p30, universal)
          'avc1.42E01F', // H.264 Constrained Baseline L3.1
          'avc1.64001F', // H.264 High L3.1
        ]

  if (hasAudio) {
    const mp4Hw = hwProfiles.map((c) => `video/mp4;codecs=${c},mp4a.40.2`)
    return mobile
      ? [
          ...mp4Hw,
          'video/mp4;codecs=h264,aac',
          'video/webm;codecs=h264,opus',
          'video/mp4',
          'video/webm;codecs=vp8,opus',
          'video/webm;codecs=vp9,opus',
          'video/webm',
        ]
      : [
          ...mp4Hw,
          'video/webm;codecs=vp9,opus',
          'video/webm;codecs=h264,opus',
          'video/webm;codecs=vp8,opus',
          'video/mp4',
          'video/webm',
        ]
  }

  const mp4Hw = hwProfiles.map((c) => `video/mp4;codecs=${c}`)
  return mobile
    ? [
        ...mp4Hw,
        'video/mp4;codecs=h264',
        'video/webm;codecs=h264',
        'video/mp4',
        'video/webm;codecs=vp8',
        'video/webm;codecs=vp9',
        'video/webm',
      ]
    : [
        ...mp4Hw,
        'video/webm;codecs=vp9',
        'video/webm;codecs=h264',
        'video/webm;codecs=vp8',
        'video/mp4',
        'video/webm',
      ]
}

/**
 * Picks a resolution-appropriate hardware-accelerated codec first.
 * VP9 is deprioritized on mobile because many Android phones fall back to CPU VP9 encoding.
 */
export function pickVideoMime(hasAudio: boolean, width = 1280, height = 720): string {
  const options = buildCodecCandidates(hasAudio, width, height)
  for (const candidate of options) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate)) {
      return candidate
    }
  }
  return ''
}

function estimateVideoBitrate(
  width: number,
  height: number,
  fps: number,
  quality = 0.94
): number {
  const pixels = Math.max(width * height, 640 * 480)
  const fpsScale = fps >= 50 ? 1.4 : fps >= 45 ? 1.2 : 1.0
  // Gentle quality-tier factor (0.5 -> ~0.78x, 0.94 -> ~1.0x, 1.0 -> ~1.05x)
  const qScale = Math.max(0.7, Math.min(1.1, 0.52 + quality * 0.52))

  let baseMbps: number
  if (isMobileDevice()) {
    if (pixels >= 7_000_000) baseMbps = 19_000_000      // 4K30 ~16–22 Mbps
    else if (pixels >= 3_500_000) baseMbps = 13_000_000 // 1440p30
    else if (pixels >= 1_900_000) baseMbps = 9_000_000  // 1080p30 ~8–10 Mbps
    else if (pixels >= 850_000) baseMbps = 4_500_000    // 720p30 ~4–5 Mbps
    else baseMbps = 2_400_000
  } else {
    if (pixels >= 7_000_000) baseMbps = 22_000_000
    else if (pixels >= 3_500_000) baseMbps = 15_000_000
    else if (pixels >= 1_900_000) baseMbps = 10_000_000
    else if (pixels >= 850_000) baseMbps = 5_500_000
    else baseMbps = 3_000_000
  }

  return Math.round(baseMbps * fpsScale * qScale)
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

    const rawMime = this.recorder?.mimeType || this.mimeType || 'video/webm'
    // Normalize MIME without `;codecs=...` so WhatsApp & share sheets recognize MP4 cleanly
    const cleanMime = rawMime.toLowerCase().includes('mp4') ? 'video/mp4' : 'video/webm'
    const collected = this.chunks
    this.chunks = []
    this.active = false
    this.recorder = null
    this.cleanupStream()

    if (collected.length === 0) {
      cb?.(null)
      return
    }

    const blob = new Blob(collected, { type: cleanMime })
    cb?.({ blob, mime: cleanMime })
  }

  start(options: {
    canvas: HTMLCanvasElement
    audioTrack?: MediaStreamTrack | null
    fps: number
    width: number
    height: number
    onStop: (result: VideoRecorderResult | null) => void
    /** Optional raw camera video track to bypass canvas captureStream when pipeline is neutral */
    directVideoTrack?: MediaStreamTrack | null
    /** Optional quality tier (0.5..1.0) to scale bitrate cleanly */
    quality?: number
  }): boolean {
    if (this.active) return false

    const liveAudio =
      options.audioTrack && options.audioTrack.readyState === 'live' ? options.audioTrack : null
    const mime = pickVideoMime(Boolean(liveAudio), options.width, options.height)
    if (!mime) return false

    this.mimeType = mime
    this.chunks = []
    this.finalized = false
    this.onStopCallback = options.onStop

    const maxFps = isMobileDevice() ? 30 : 60
    const safeFps = Math.max(24, Math.min(maxFps, Math.round(options.fps || 30)))

    const liveDirect =
      options.directVideoTrack && options.directVideoTrack.readyState === 'live'
        ? options.directVideoTrack
        : null

    let videoTracks: MediaStreamTrack[]
    if (liveDirect) {
      // Do NOT store in canvasStream so stopping recording never kills the live camera track
      this.canvasStream = null
      videoTracks = [liveDirect]
    } else {
      const captured = options.canvas.captureStream(safeFps)
      this.canvasStream = captured
      videoTracks = captured.getVideoTracks()
    }

    const tracks: MediaStreamTrack[] = [...videoTracks]
    if (liveAudio) tracks.push(liveAudio)
    const combined = new MediaStream(tracks)

    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(combined, {
        mimeType: mime,
        videoBitsPerSecond: estimateVideoBitrate(
          options.width,
          options.height,
          safeFps,
          options.quality
        ),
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
