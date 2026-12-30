import type { RecorderState } from './types'

function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
}

/** H.264 Annex A limits: [level_idc hex, max macroblocks per frame, max macroblocks per second] */
const AVC_LEVELS: ReadonlyArray<readonly [string, number, number]> = [
  ['1F', 3_600, 108_000], // L3.1: 720p30
  ['20', 5_120, 216_000], // L3.2: 720p60
  ['28', 8_192, 245_760], // L4.0: 1080p30
  ['2A', 8_704, 522_240], // L4.2: 1080p60
  ['32', 22_080, 589_824], // L5.0: 1440p30
  ['33', 36_864, 983_040], // L5.1: 4K30
  ['34', 36_864, 2_073_600], // L5.2: 4K60
]

/** HEVC Main tier limits: [general_level_idc, max luma samples per frame, per second] */
const HEVC_LEVELS: ReadonlyArray<readonly [string, number, number]> = [
  ['93', 983_040, 33_177_600],
  ['120', 2_228_224, 66_846_720],
  ['123', 2_228_224, 133_693_440],
  ['150', 8_912_896, 267_386_880],
  ['153', 8_912_896, 534_773_760],
]

/** VP9 limits: [level, max luma samples per frame, per second] */
const VP9_LEVELS: ReadonlyArray<readonly [string, number, number]> = [
  ['31', 983_040, 36_864_000],
  ['40', 2_228_224, 83_558_400],
  ['41', 2_228_224, 160_432_128],
  ['50', 8_912_896, 311_951_360],
  ['51', 8_912_896, 588_251_136],
]

function levelsFrom(
  table: ReadonlyArray<readonly [string, number, number]>,
  frameSize: number,
  rate: number
): string[] {
  const first = table.findIndex(([, maxFrame, maxRate]) => frameSize <= maxFrame && rate <= maxRate)
  return table.slice(first === -1 ? table.length - 1 : first).map(([level]) => level)
}

export interface CodecCandidates {
  avc: string[]
  hevc: string
  vp9: string
}

/**
 * Codec strings whose level really covers resolution x frame rate (720p60 needs L3.2, not L3.1).
 * H.264 runs from the lowest sufficient level up, since lower levels play on more devices, and
 * Main comes before High for the same reason.
 */
export function getCodecCandidates(width: number, height: number, fps: number): CodecCandidates {
  // Cameras overshoot their nominal rate and slow film cadences still play on normal decoders
  const rate = Math.max(30, Math.round(fps || 30))
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16)
  const avcLevels = levelsFrom(AVC_LEVELS, macroblocks, macroblocks * rate)
  const luma = width * height
  return {
    avc: [
      ...avcLevels.slice(0, 3).flatMap((level) => [`avc1.4D00${level}`, `avc1.6400${level}`]),
      `avc1.42E0${avcLevels[0]}`, // Constrained Baseline: last resort, maximum compatibility
    ],
    hevc: `hvc1.1.6.L${levelsFrom(HEVC_LEVELS, luma, luma * rate)[0]}.B0`,
    vp9: `vp09.00.${levelsFrom(VP9_LEVELS, luma, luma * rate)[0]}.08`,
  }
}

function buildCodecCandidates(
  hasAudio: boolean,
  width: number,
  height: number,
  fps: number
): string[] {
  const mobile = isMobileDevice()
  const { avc, hevc } = getCodecCandidates(width, height, fps)

  // Always prioritize universal H.264 (avc1) MP4 + AAC-LC for WhatsApp/Instagram/Telegram
  // compatibility (never lead with HEVC hvc1, which WhatsApp rejects!).
  const hwProfiles = [...avc, hevc]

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
 * Picks a hardware-accelerated codec whose level covers the resolution and frame rate.
 * VP9 is deprioritized on mobile because many Android phones fall back to CPU VP9 encoding.
 */
export function pickVideoMime(hasAudio: boolean, width = 1280, height = 720, fps = 30): string {
  if (typeof MediaRecorder === 'undefined') return ''
  const options = buildCodecCandidates(hasAudio, width, height, fps)
  return options.find((candidate) => MediaRecorder.isTypeSupported(candidate)) ?? ''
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

/** Long enough for a phone to flush its last 4K chunk, short enough to never look hung */
const STOP_WATCHDOG_MS = 3_000

/**
 * MediaRecorder fallback. `onStop` fires exactly once per successful `start()`, with null when
 * nothing was recorded. A failed `start()` only returns false. Tracks passed in by the caller are
 * never stopped here.
 */
export class VideoRecorderController {
  private recorder: MediaRecorder | null = null
  /** Our own captureStream (the only tracks this class may stop) */
  private canvasStream: MediaStream | null = null
  private chunks: Blob[] = []
  private mimeType = ''
  private stopping = false
  private stopWatchdog: number | undefined
  private onStopCallback: ((result: VideoRecorderResult | null) => void) | null = null

  isRecording(): boolean {
    return this.recorder !== null
  }

  getState(): RecorderState {
    if (!this.recorder) return 'idle'
    return this.stopping ? 'stopping' : 'recording'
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
    /** Optional raw camera video track to bypass canvas captureStream when pipeline is neutral */
    directVideoTrack?: MediaStreamTrack | null
    /** Optional quality tier (0.5..1.0) to scale bitrate cleanly */
    quality?: number
  }): boolean {
    if (this.recorder) return false

    const maxFps = isMobileDevice() ? 30 : 60
    const safeFps = Math.max(24, Math.min(maxFps, Math.round(options.fps || 30)))

    const liveAudio =
      options.audioTrack && options.audioTrack.readyState === 'live' ? options.audioTrack : null
    const mime = pickVideoMime(Boolean(liveAudio), options.width, options.height, safeFps)
    if (!mime) return false

    const liveDirect =
      options.directVideoTrack && options.directVideoTrack.readyState === 'live'
        ? options.directVideoTrack
        : null

    let recorder: MediaRecorder | null = null
    try {
      let videoTracks: MediaStreamTrack[]
      if (liveDirect) {
        videoTracks = [liveDirect]
      } else {
        this.canvasStream = options.canvas.captureStream(safeFps)
        videoTracks = this.canvasStream.getVideoTracks()
      }
      if (videoTracks.length === 0) throw new Error('No video track to record')

      const combined = new MediaStream(liveAudio ? [...videoTracks, liveAudio] : videoTracks)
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
        recorder = new MediaRecorder(combined)
      }

      const chunks: Blob[] = []
      this.chunks = chunks
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data)
      }
      recorder.onerror = () => this.abortAndFinalize()
      recorder.onstop = () => this.finalize()

      // 1s chunks reduce GC & encoder queue overhead significantly vs 250ms on phones
      recorder.start(1000)
    } catch {
      this.release(recorder)
      return false
    }

    this.recorder = recorder
    this.mimeType = recorder.mimeType || mime
    this.stopping = false
    this.onStopCallback = options.onStop
    return true
  }

  /** Safe to call repeatedly: only the first call stops, and `onstop` delivers the last chunk. */
  stop() {
    const rec = this.recorder
    if (!rec || this.stopping) return
    this.stopping = true

    // If the recorder already went inactive on its own (its tracks ended), its final
    // dataavailable + stop events are still queued. Wait for them like any other stop.
    this.stopWatchdog = window.setTimeout(() => this.abortAndFinalize(), STOP_WATCHDOG_MS)
    if (rec.state === 'inactive') return
    try {
      rec.stop()
    } catch {
      this.abortAndFinalize()
    }
  }

  destroy() {
    const rec = this.recorder
    this.recorder = null
    this.onStopCallback = null
    this.release(rec)
  }

  /** Watchdog / error path: shut the encoder down for real, then deliver whatever was collected */
  private abortAndFinalize() {
    if (this.recorder) this.detachAndStop(this.recorder)
    this.finalize()
  }

  private finalize() {
    if (!this.recorder) return
    const rawMime = this.recorder.mimeType || this.mimeType || 'video/webm'
    const collected = this.chunks
    const cb = this.onStopCallback
    this.recorder = null
    this.onStopCallback = null
    this.release(null)

    if (collected.length === 0) {
      cb?.(null)
      return
    }
    // Normalize MIME without `;codecs=...` so WhatsApp & share sheets recognize MP4 cleanly
    const cleanMime = rawMime.toLowerCase().includes('mp4') ? 'video/mp4' : 'video/webm'
    cb?.({ blob: new Blob(collected, { type: cleanMime }), mime: cleanMime })
  }

  private detachAndStop(rec: MediaRecorder) {
    rec.ondataavailable = null
    rec.onerror = null
    rec.onstop = null
    if (rec.state === 'inactive') return
    try {
      rec.stop()
    } catch {
      // already shutting down
    }
  }

  /** Clears timers, buffers, and our own stream; stops `rec` when one is still attached */
  private release(rec: MediaRecorder | null) {
    window.clearTimeout(this.stopWatchdog)
    this.stopWatchdog = undefined
    if (rec) this.detachAndStop(rec)
    for (const track of this.canvasStream?.getTracks() ?? []) track.stop()
    this.canvasStream = null
    this.chunks = []
    this.stopping = false
  }
}
