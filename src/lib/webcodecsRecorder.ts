import type {
  MuxAudioCodec,
  MuxContainer,
  MuxVideoCodec,
  WorkerInitMessage,
  WorkerInMessage,
  WorkerOutMessage,
} from './encodeWorker'
import type { RecorderState } from './types'
import { getCodecCandidates } from './videoRecorder'

// Safari/Firefox fallback is handled automatically by App.svelte calling the existing
// VideoRecorderController (MediaRecorder) when isWebCodecsRecordingSupported() returns
// { supported: false } or when WebCodecsRecorder.start() throws.

/** Minimal typing for MediaStreamTrackProcessor (Chrome + Safari 18+; not in default TS DOM lib). */
interface MediaStreamTrackProcessorLike<T = AudioData> {
  readonly readable: ReadableStream<T>
}

interface MediaStreamTrackProcessorCtor {
  new <T = AudioData>(init: { track: MediaStreamTrack }): MediaStreamTrackProcessorLike<T>
}

export interface VideoCandidate {
  videoCodec: string
  muxCodec: MuxVideoCodec
  container: MuxContainer
}

export interface WebCodecsProbeResult {
  supported: boolean
  videoCodec?: string
  muxCodec?: MuxVideoCodec
  container?: MuxContainer
  audioCodec?: MuxAudioCodec
  /** Every supported profile, best first. Pass the whole result to `start({ probe })` to reuse it. */
  candidates?: VideoCandidate[]
  /** Encoder settings the candidates were probed with */
  probedFor?: { width: number; height: number; fps: number }
}

export interface RecorderTelemetry {
  encodedFrames: number
  droppedFrames: number
  submittedFrames: number
  queueSize: number
  avgEncodeMs: number
  elapsedSec: number
  /** Audio blocks lost to encoder stalls (their time is filled with silence) */
  audioDroppedChunks: number
  /** Total silence inserted to keep audio locked to the video clock */
  audioSilenceMs: number
  mode: 'webcodecs'
}

export interface WebCodecsStartOptions {
  canvas: HTMLCanvasElement
  width: number
  height: number
  fps: number
  bitrate?: number
  audioTrack?: MediaStreamTrack | null
  /** Optional variable film-rate cadence (e.g. Super 8 16 / 18 / 24 fps) */
  cadenceFps?: number
  /** Optional intervalometer capture spacing in seconds (e.g. 0.5..60s). Disables audio. */
  intervalSec?: number
  isMobile?: boolean
  /** Result of `isWebCodecsRecordingSupported()` for the same size and fps; skips a second probe */
  probe?: WebCodecsProbeResult
  /** Throttled to about 5 calls per second, plus a final one when the file is done */
  onStats?: (stats: RecorderTelemetry) => void
  /**
   * The recording died and its worker is gone. Fires at most once, and only while recording:
   * failures inside `start()` or `stop()` reject those promises instead.
   */
  onError?: (err: Error) => void
  /** Something was lost (e.g. an audio stall) but the recording continues */
  onWarning?: (err: Error) => void
}

export interface WebCodecsStartResult {
  mimeType: string
  extension: MuxContainer
  codec: string
  hasAudio: boolean
}

const STOP_TIMEOUT_MS = 12_000
const INIT_TIMEOUT_MS = 6_000
const STATS_INTERVAL_MS = 200

function detectMobile(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
}

function alignEven(value: number): number {
  const rounded = Math.floor(value)
  return Math.max(2, rounded & ~1)
}

function mapVideoCodec(codec: string): { muxCodec: MuxVideoCodec; container: MuxContainer } | null {
  const lower = codec.toLowerCase()
  // Apple requires 'hvc1' (never 'hev1') for MP4 HEVC playback compatibility
  if (lower.startsWith('hvc1')) return { muxCodec: 'hevc', container: 'mp4' }
  if (lower.startsWith('avc1')) return { muxCodec: 'avc', container: 'mp4' }
  if (lower.startsWith('vp09')) return { muxCodec: 'vp9', container: 'webm' }
  if (lower.startsWith('vp8')) return { muxCodec: 'vp8', container: 'webm' }
  return null
}

function estimateBitrate(
  width: number,
  height: number,
  fps: number,
  muxCodec: MuxVideoCodec,
  isMobile: boolean
): number {
  const pixels = Math.max(width * height, 640 * 480)
  const fpsScale = fps >= 50 ? 1.35 : fps >= 45 ? 1.18 : fps <= 18 ? 0.8 : 1.0
  // HEVC delivers equivalent quality at ~22% lower bitrate than H.264
  const codecScale = muxCodec === 'hevc' ? 0.78 : muxCodec === 'vp9' ? 0.85 : 1.0

  let baseMbps: number
  if (isMobile) {
    if (pixels >= 7_000_000) baseMbps = 20_000_000 // 4K30
    else if (pixels >= 3_500_000) baseMbps = 13_000_000 // 1440p30
    else if (pixels >= 1_900_000) baseMbps = 9_000_000 // 1080p30
    else if (pixels >= 850_000) baseMbps = 4_500_000 // 720p30
    else baseMbps = 2_500_000
  } else {
    if (pixels >= 7_000_000) baseMbps = 28_000_000
    else if (pixels >= 3_500_000) baseMbps = 18_000_000
    else if (pixels >= 1_900_000) baseMbps = 12_000_000
    else if (pixels >= 850_000) baseMbps = 6_000_000
    else baseMbps = 3_200_000
  }

  return Math.round(baseMbps * fpsScale * codecScale)
}

async function probeAudioCodec(
  container: MuxContainer,
  preferredSampleRate = 48_000,
  preferredChannels = 2
): Promise<MuxAudioCodec | undefined> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioEncoder.isConfigSupported !== 'function') {
    return undefined
  }
  const muxCodec: MuxAudioCodec = container === 'mp4' ? 'aac' : 'opus'
  const codecStr = muxCodec === 'aac' ? 'mp4a.40.2' : 'opus'
  const channelAttempts = preferredChannels === 1 ? [1, 2] : [2, 1]

  for (const numberOfChannels of channelAttempts) {
    try {
      const support = await AudioEncoder.isConfigSupported({
        codec: codecStr,
        sampleRate: preferredSampleRate,
        numberOfChannels,
        bitrate: 128_000,
      })
      if (support.supported) return muxCodec
    } catch {
      // ignore unsupported profile error (e.g. iOS Safari 18–25 lacking AAC/AudioEncoder)
    }
  }
  return undefined
}

const probeCache = new Map<string, Promise<VideoCandidate[]>>()

function probeKey(width: number, height: number, fps: number, isMobile: boolean): string {
  return `${width}x${height}@${fps}${isMobile ? 'm' : ''}`
}

/**
 * Lists supported profiles, best first. Universal H.264 (avc1) MP4 always leads so WhatsApp,
 * Instagram, Telegram, iOS Photos, and Android Gallery accept the video natively; HEVC (often
 * rejected by WhatsApp) and VP9 WebM are fallbacks only. Results are cached per configuration,
 * so tapping Record right after a support check does not query the hardware encoders again.
 */
function probeSupportedCandidates(
  width: number,
  height: number,
  fps: number,
  isMobile = detectMobile()
): Promise<VideoCandidate[]> {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof VideoEncoder.isConfigSupported !== 'function' ||
    typeof VideoFrame === 'undefined' ||
    typeof Worker === 'undefined'
  ) {
    return Promise.resolve([])
  }

  const safeW = alignEven(width)
  const safeH = alignEven(height)
  const safeFps = Math.max(1, Math.round(fps || 30))
  const key = probeKey(safeW, safeH, safeFps, isMobile)
  let pending = probeCache.get(key)
  if (!pending) {
    pending = queryEncoders(safeW, safeH, safeFps, isMobile)
    probeCache.set(key, pending)
  }
  return pending
}

async function queryEncoders(
  width: number,
  height: number,
  fps: number,
  isMobile: boolean
): Promise<VideoCandidate[]> {
  const { avc, hevc, vp9 } = getCodecCandidates(width, height, fps)
  const results = await Promise.all(
    [...avc, hevc, vp9].map(async (videoCodec): Promise<VideoCandidate | null> => {
      const mapped = mapVideoCodec(videoCodec)
      if (!mapped) return null
      const config: VideoEncoderConfig & { hevc?: { format: 'hevc' | 'annexb' } } = {
        codec: videoCodec,
        width,
        height,
        bitrate: estimateBitrate(width, height, fps, mapped.muxCodec, isMobile),
        framerate: fps,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'realtime',
      }
      if (mapped.muxCodec === 'avc') config.avc = { format: 'avc' }
      else if (mapped.muxCodec === 'hevc') config.hevc = { format: 'hevc' }
      try {
        const res = await VideoEncoder.isConfigSupported(config)
        return res.supported ? { videoCodec, ...mapped } : null
      } catch {
        return null // invalid codec string for this platform
      }
    })
  )
  return results.filter((candidate) => candidate !== null)
}

/**
 * Probes WebCodecs hardware-accelerated video/audio recording support using
 * universal share-ready profiles first (H.264 `avc1` Main/High/Baseline MP4 + AAC),
 * falling back to HEVC `hvc1` or VP9 WebM only if H.264 is unavailable.
 */
export async function isWebCodecsRecordingSupported(
  width = 1920,
  height = 1080,
  fps = 30
): Promise<WebCodecsProbeResult> {
  const candidates = await probeSupportedCandidates(width, height, fps)
  if (candidates.length === 0) return { supported: false }

  const best = candidates[0]
  const audioCodec = await probeAudioCodec(best.container)
  return {
    supported: true,
    videoCodec: best.videoCodec,
    muxCodec: best.muxCodec,
    container: best.container,
    audioCodec,
    candidates,
    probedFor: {
      width: alignEven(width),
      height: alignEven(height),
      fps: Math.max(1, Math.round(fps || 30)),
    },
  }
}

function getTrackProcessorCtor(): MediaStreamTrackProcessorCtor | null {
  if (typeof globalThis === 'undefined') return null
  const ctor = (globalThis as unknown as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor })
    .MediaStreamTrackProcessor
  return typeof ctor === 'function' ? ctor : null
}

type FrameSource = HTMLCanvasElement | HTMLVideoElement | ImageBitmap | VideoFrame

function isVideoFrame(source: FrameSource): source is VideoFrame {
  return typeof VideoFrame !== 'undefined' && source instanceof VideoFrame
}

function frameSourceSize(source: FrameSource): { width: number; height: number } {
  if (isVideoFrame(source)) return { width: source.displayWidth, height: source.displayHeight }
  if (source instanceof HTMLVideoElement) {
    return { width: source.videoWidth, height: source.videoHeight }
  }
  return { width: source.width, height: source.height }
}

interface FrameTiming {
  timestampUs: number
  durationUs: number
  /** Grid slot consumed by film cadence / timelapse frames */
  slot: number
}

interface WorkerReady {
  mimeType: string
  extension: MuxContainer
  hasAudio: boolean
}

interface Pending<T> {
  resolve: (value: T) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Tier 2 hardware-accelerated WebCodecs + mediabunny recorder running in a Dedicated Worker.
 *
 * Lifecycle: `idle -> starting -> recording -> stopping -> idle`, or `error` after a crash. Each
 * recording ends in exactly one way: `stop()` settles, `cancel()` runs, or `onError` fires.
 *
 * Usage fallback: App.svelte should fall back to `VideoRecorderController` (MediaRecorder)
 * if `isWebCodecsRecordingSupported()` returns `supported: false`, if `start()` throws, or
 * if audio is required and the returned `hasAudio` is `false`.
 */
export class WebCodecsRecorder {
  private worker: Worker | null = null
  private state: RecorderState = 'idle'
  /** Bumped by start() and cancel(), so a superseded start can tell it lost */
  private generation = 0
  private maxQueueSize = 5
  private width = 1280
  private height = 720
  private fps = 30
  private cadenceFps: number | null = null
  private intervalSec: number | null = null

  /** performance.now() of the first submitted frame: PTS 0 for video and audio alike */
  private epochPerfMs: number | null = null
  private endPerfMs: number | null = null
  private explicitBaseUs = 0
  private lastSlot = -1
  private nextDueMs = -Infinity
  private lastTimestampUs = -1

  private postedFrames = 0
  private mainDroppedFrames = 0
  private workerStats = {
    encodedFrames: 0,
    droppedFrames: 0,
    processedFrames: 0,
    queueSize: 0,
    avgEncodeMs: 0,
    audioDroppedChunks: 0,
    audioSilenceMs: 0,
  }
  private lastStatsAtMs = -Infinity
  private onStats?: (stats: RecorderTelemetry) => void
  private onError?: (err: Error) => void
  private onWarning?: (err: Error) => void

  private fitCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null
  private pendingReady: Pending<WorkerReady> | null = null
  private pendingStop: Pending<Blob> | null = null
  private stopPromise: Promise<Blob> | null = null

  getState(): RecorderState {
    return this.state
  }

  /** True from a successful start until the file is finalized (includes `stopping`). */
  isRecording(): boolean {
    return this.state === 'recording' || this.state === 'stopping'
  }

  getTelemetry(): RecorderTelemetry {
    const end = this.endPerfMs ?? performance.now()
    return {
      encodedFrames: this.workerStats.encodedFrames,
      droppedFrames: this.workerStats.droppedFrames + this.mainDroppedFrames,
      submittedFrames: this.postedFrames + this.mainDroppedFrames,
      queueSize: this.queueDepth(),
      avgEncodeMs: this.workerStats.avgEncodeMs,
      elapsedSec: this.epochPerfMs === null ? 0 : Math.max(0, (end - this.epochPerfMs) / 1000),
      audioDroppedChunks: this.workerStats.audioDroppedChunks,
      audioSilenceMs: this.workerStats.audioSilenceMs,
      mode: 'webcodecs',
    }
  }

  /** Frames on their way to the worker plus frames waiting inside its encoder */
  private queueDepth(): number {
    return (
      Math.max(0, this.postedFrames - this.workerStats.processedFrames) + this.workerStats.queueSize
    )
  }

  async start(opts: WebCodecsStartOptions): Promise<WebCodecsStartResult> {
    if (this.state !== 'idle' && this.state !== 'error') {
      throw new Error(`WebCodecsRecorder is already ${this.state}`)
    }
    const generation = ++this.generation
    this.state = 'starting'
    try {
      const result = await this.open(opts, generation)
      this.state = 'recording'
      return result
    } catch (err) {
      if (generation === this.generation) {
        this.terminateWorker()
        this.state = 'idle'
      }
      throw err
    }
  }

  private assertCurrent(generation: number) {
    if (generation !== this.generation) throw new Error('WebCodecs recording canceled')
  }

  private async open(
    opts: WebCodecsStartOptions,
    generation: number
  ): Promise<WebCodecsStartResult> {
    const isMobile = opts.isMobile ?? detectMobile()
    const safeW = alignEven(opts.width || opts.canvas.width || 1280)
    const safeH = alignEven(opts.height || opts.canvas.height || 720)
    const safeFps = Math.max(1, Math.min(120, Math.round(opts.fps || 30)))

    const probed = opts.probe?.probedFor
    const reusable =
      probed?.width === safeW && probed.height === safeH && probed.fps === safeFps
        ? opts.probe?.candidates
        : undefined
    const candidates =
      reusable ?? (await probeSupportedCandidates(safeW, safeH, safeFps, isMobile))
    this.assertCurrent(generation)
    if (candidates.length === 0) {
      throw new Error('No hardware-supported WebCodecs video profile found for this resolution')
    }

    this.width = safeW
    this.height = safeH
    this.fps = safeFps
    this.maxQueueSize = safeW * safeH >= 3840 * 2160 || safeW >= 3000 ? 3 : 5
    this.intervalSec = opts.intervalSec && opts.intervalSec > 0 ? opts.intervalSec : null
    this.cadenceFps =
      !this.intervalSec && opts.cadenceFps && opts.cadenceFps > 0 ? opts.cadenceFps : null
    this.onStats = opts.onStats
    this.onError = opts.onError
    this.onWarning = opts.onWarning
    this.resetCounters()

    const playbackFps = this.cadenceFps ?? safeFps
    const liveAudioTrack =
      !this.intervalSec && opts.audioTrack && opts.audioTrack.readyState === 'live'
        ? opts.audioTrack
        : null

    let lastError: Error | null = null
    for (const candidate of candidates) {
      const bitrate =
        opts.bitrate && opts.bitrate > 0
          ? Math.round(opts.bitrate)
          : estimateBitrate(safeW, safeH, playbackFps, candidate.muxCodec, isMobile)
      try {
        const audio = await this.openAudio(candidate.container, liveAudioTrack)
        this.assertCurrent(generation)
        const ready = await this.initWorker({
          ...candidate,
          width: safeW,
          height: safeH,
          fps: playbackFps,
          constantFrameRate: this.cadenceFps !== null || this.intervalSec !== null,
          bitrate,
          maxQueueSize: this.maxQueueSize,
          keyFrameIntervalFrames: Math.max(15, Math.round(playbackFps * 2)),
          audioBitrate: 128_000,
          ...audio,
        })
        this.assertCurrent(generation)
        return { ...ready, codec: candidate.videoCodec }
      } catch (err) {
        // cancel() already tore everything down; trying the next codec would revive the recorder
        this.assertCurrent(generation)
        this.terminateWorker()
        lastError = err instanceof Error ? err : new Error(String(err))
      }
    }

    // The probe promised encoders that would not open, so ask the hardware again next time
    probeCache.delete(probeKey(safeW, safeH, safeFps, isMobile))
    throw lastError ?? new Error('Failed to initialize WebCodecs encoder worker')
  }

  /**
   * Opens the mic stream for the worker. Returns nothing when MediaStreamTrackProcessor or the
   * audio codec is unavailable (Firefox, older Safari): the recording is then video-only and the
   * caller sees `hasAudio: false`.
   */
  private async openAudio(container: MuxContainer, track: MediaStreamTrack | null) {
    const ProcessorCtor = track ? getTrackProcessorCtor() : null
    if (!track || !ProcessorCtor) return {}
    const settings = track.getSettings()
    const audioSampleRate = settings.sampleRate || 48_000
    const audioChannels = settings.channelCount === 1 ? 1 : 2
    const audioCodec = await probeAudioCodec(container, audioSampleRate, audioChannels)
    if (!audioCodec) return {}
    try {
      const audioReadable = new ProcessorCtor({ track }).readable
      return { audioCodec, audioSampleRate, audioChannels, audioReadable }
    } catch {
      return {}
    }
  }

  private initWorker(initMsg: Omit<WorkerInitMessage, 'type'>): Promise<WorkerReady> {
    this.terminateWorker()
    const worker = new Worker(new URL('./encodeWorker.ts', import.meta.url), {
      type: 'module',
    })
    this.worker = worker
    worker.onmessage = (event: MessageEvent<WorkerOutMessage>) => this.handleWorkerMessage(event.data)
    worker.onerror = (event) => {
      this.handleFatalError(new Error(event.message || 'Encode worker crashed'))
    }

    return new Promise<WorkerReady>((resolve, reject) => {
      const timer = setTimeout(
        () => this.handleFatalError(new Error('WebCodecs worker initialization timed out')),
        INIT_TIMEOUT_MS
      )
      this.pendingReady = { resolve, reject, timer }
      const transfer: Transferable[] = initMsg.audioReadable
        ? [initMsg.audioReadable as unknown as Transferable]
        : []
      worker.postMessage({ type: 'init', ...initMsg } satisfies WorkerInMessage, transfer)
    })
  }

  private handleWorkerMessage(msg: WorkerOutMessage) {
    switch (msg.type) {
      case 'ready': {
        const pending = this.takePendingReady()
        pending?.resolve({
          mimeType: msg.mimeType,
          extension: msg.extension,
          hasAudio: msg.hasAudio,
        })
        break
      }
      case 'stats': {
        this.workerStats = msg
        this.emitStats()
        break
      }
      case 'done': {
        this.workerStats = { ...msg, queueSize: 0 }
        this.terminateWorker()
        this.state = 'idle'
        this.emitStats(true)
        // Strip `;codecs=...` parameters so Android/iOS share sheets & WhatsApp
        // receive a clean `video/mp4` or `video/webm` MIME type.
        const type = msg.mimeType.toLowerCase().includes('webm') ? 'video/webm' : 'video/mp4'
        this.takePendingStop()?.resolve(new Blob([msg.buffer], { type }))
        break
      }
      case 'error': {
        const err = new Error(msg.message)
        if (msg.fatal) this.handleFatalError(err)
        else this.onWarning?.(err)
        break
      }
    }
  }

  /** Acks arrive per frame; UI callbacks stay at a readable rate */
  private emitStats(force = false) {
    const now = performance.now()
    if (!this.onStats || (!force && now - this.lastStatsAtMs < STATS_INTERVAL_MS)) return
    this.lastStatsAtMs = now
    this.onStats(this.getTelemetry())
  }

  /** Tears down once and reports through a single channel: start(), stop(), or onError */
  private handleFatalError(err: Error) {
    if (!this.worker) return
    this.terminateWorker()

    const ready = this.takePendingReady()
    if (ready) {
      ready.reject(err)
      return
    }
    this.endPerfMs ??= performance.now()
    this.state = 'error'
    const stop = this.takePendingStop()
    if (stop) stop.reject(err)
    else this.onError?.(err)
  }

  private takePendingReady(): Pending<WorkerReady> | null {
    const pending = this.pendingReady
    this.pendingReady = null
    if (pending) clearTimeout(pending.timer)
    return pending
  }

  private takePendingStop(): Pending<Blob> | null {
    const pending = this.pendingStop
    this.pendingStop = null
    this.stopPromise = null
    if (pending) clearTimeout(pending.timer)
    return pending
  }

  /**
   * Submits a rendered frame to the worker encoder with strict backpressure.
   *
   * - If `source` is a `VideoFrame`, ownership transfers zero-copy to the worker (do NOT close it).
   * - If `source` is a canvas/video/ImageBitmap, a `VideoFrame` is created and transferred zero-copy.
   * - Film cadence (`cadenceFps`) resamples onto an exact frame grid (24 stays 24 on a 30fps camera).
   * - Intervalometer (`intervalSec`) captures spaced frames with exact synthesized playback timestamps.
   * - Otherwise frames are capped at `fps`, so a 60Hz rAF loop cannot double-submit a 30fps camera.
   * - An explicit `timestampUs` bypasses rate gating and is rebased to start at 0.
   */
  submitFrame(source: FrameSource, timestampUs?: number): void {
    const direct = isVideoFrame(source) ? source : null
    const nowMs = performance.now()
    const timing =
      this.state === 'recording' && this.worker ? this.scheduleFrame(nowMs, timestampUs) : null
    if (!timing || !this.worker) {
      direct?.close()
      return
    }

    // Strict backpressure BEFORE allocating/copying a new VideoFrame
    if (this.queueDepth() > this.maxQueueSize) {
      direct?.close()
      this.mainDroppedFrames += 1
      this.emitStats()
      return
    }

    let frame: VideoFrame | null = null
    try {
      frame = this.toEncoderFrame(source, timing)
      const message: WorkerInMessage = {
        type: 'frame',
        frame,
        timestampUs: timing.timestampUs,
        durationUs: timing.durationUs,
      }
      if (this.epochPerfMs === null) message.startEpochMs = performance.timeOrigin + nowMs
      this.worker.postMessage(message, [frame])
    } catch {
      // Ownership stayed on the main thread
      frame?.close()
      direct?.close()
      this.mainDroppedFrames += 1
      return
    }

    // Commit timing only for frames that really left, so a drop never consumes its slot
    if (this.epochPerfMs === null) {
      this.epochPerfMs = nowMs
      this.explicitBaseUs = timestampUs ?? 0
    }
    this.lastSlot = timing.slot
    this.lastTimestampUs = timing.timestampUs
    this.nextDueMs = Math.max(this.nextDueMs, nowMs) + this.presetPeriodMs()
    this.postedFrames += 1
  }

  /**
   * rVFC only fires for real camera frames, so allow the ~1% by which cameras overshoot their
   * nominal rate. Without rVFC the caller polls with rAF and duplicates must be held to `fps`.
   */
  private presetPeriodMs(): number {
    const hasRvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype
    return (1000 / this.fps) * (hasRvfc ? 0.97 : 1)
  }

  /** Decides whether a frame arriving now is due, and its place on the timeline. Null = skip. */
  private scheduleFrame(nowMs: number, explicitUs?: number): FrameTiming | null {
    const elapsedMs = this.epochPerfMs === null ? 0 : nowMs - this.epochPerfMs
    const gridFps = this.cadenceFps ?? this.fps
    const frameUs = 1_000_000 / gridFps
    let timestampUs: number
    let slot = this.lastSlot + 1

    if (explicitUs !== undefined) {
      timestampUs = this.epochPerfMs === null ? 0 : Math.round(explicitUs - this.explicitBaseUs)
    } else if (this.intervalSec || this.cadenceFps) {
      // Phase accumulator: slot N is due at epoch + N * period. Measuring from the epoch rather
      // than the last accepted frame is what stops 24fps aliasing to 15 on a 30fps sensor.
      const periodMs = this.intervalSec ? this.intervalSec * 1000 : 1000 / gridFps
      const toleranceMs = Math.min(8, periodMs * 0.25)
      slot = Math.floor((elapsedMs + toleranceMs) / periodMs)
      if (slot <= this.lastSlot) return null
      // Timelapse plays its frames back to back; film cadence keeps real time on the grid
      timestampUs = Math.round((this.intervalSec ? this.postedFrames : slot) * frameUs)
    } else {
      // Rate cap with 60% slack: absorbs display-refresh jitter, but the average cannot exceed fps
      if (nowMs < this.nextDueMs - 600 / this.fps) return null
      timestampUs = Math.round(elapsedMs * 1000)
    }

    return {
      timestampUs: Math.max(timestampUs, this.lastTimestampUs + 1),
      durationUs: Math.round(frameUs),
      slot,
    }
  }

  /**
   * Wraps the source as a frame of exactly the configured (even) size. Encoders reject odd or
   * mismatched frames, so an odd camera mode loses its last row/column and a mid-recording size
   * change (e.g. rotation) is letterboxed.
   */
  private toEncoderFrame(source: FrameSource, timing: FrameTiming): VideoFrame {
    const init = { timestamp: timing.timestampUs, duration: timing.durationUs }
    const { width, height } = frameSourceSize(source)
    if (width === this.width && height === this.height) {
      return isVideoFrame(source) ? source : new VideoFrame(source, init)
    }
    if (!width || !height) throw new Error('Frame source has no pixels')

    const ctx = this.getFitContext()
    const oddCrop =
      width - this.width >= 0 &&
      width - this.width <= 1 &&
      height - this.height >= 0 &&
      height - this.height <= 1
    const scale = oddCrop ? 1 : Math.min(this.width / width, this.height / height)
    const w = width * scale
    const h = height * scale
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, this.width, this.height)
    ctx.drawImage(
      source,
      oddCrop ? 0 : (this.width - w) / 2,
      oddCrop ? 0 : (this.height - h) / 2,
      w,
      h
    )
    const frame = new VideoFrame(ctx.canvas, init)
    if (isVideoFrame(source)) source.close()
    return frame
  }

  private getFitContext(): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D {
    const current = this.fitCtx
    if (current?.canvas.width === this.width && current.canvas.height === this.height) {
      return current
    }
    let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null
    if (typeof OffscreenCanvas !== 'undefined') {
      ctx = new OffscreenCanvas(this.width, this.height).getContext('2d', { alpha: false })
    } else {
      const canvas = document.createElement('canvas')
      canvas.width = this.width
      canvas.height = this.height
      ctx = canvas.getContext('2d', { alpha: false })
    }
    if (!ctx) throw new Error('2D canvas unavailable')
    this.fitCtx = ctx
    return ctx
  }

  /**
   * Flushes encoders, finalizes the MP4/WebM container in the worker, and returns the final Blob.
   * Protected by a watchdog timeout so stop() can never hang. Repeated calls share one result.
   */
  stop(): Promise<Blob> {
    if (this.stopPromise) return this.stopPromise
    const worker = this.worker
    if (this.state !== 'recording' || !worker) {
      return Promise.reject(new Error('WebCodecsRecorder is not recording'))
    }

    this.state = 'stopping'
    this.endPerfMs = performance.now()
    this.stopPromise = new Promise<Blob>((resolve, reject) => {
      const timer = setTimeout(
        () => this.handleFatalError(new Error(`WebCodecs stop timed out after ${STOP_TIMEOUT_MS}ms`)),
        STOP_TIMEOUT_MS
      )
      this.pendingStop = { resolve, reject, timer }
    })
    worker.postMessage({ type: 'stop' } satisfies WorkerInMessage)
    return this.stopPromise
  }

  /** Immediately tears down the worker and resets state without finalizing. Safe in any state. */
  async cancel(): Promise<void> {
    this.generation += 1
    this.endPerfMs ??= performance.now()
    this.terminateWorker()
    this.state = 'idle'
    const err = new Error('WebCodecs recording canceled')
    this.takePendingReady()?.reject(err)
    this.takePendingStop()?.reject(err)
  }

  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height }
  }

  private resetCounters() {
    this.epochPerfMs = null
    this.endPerfMs = null
    this.explicitBaseUs = 0
    this.lastSlot = -1
    this.nextDueMs = -Infinity
    this.lastTimestampUs = -1
    this.postedFrames = 0
    this.mainDroppedFrames = 0
    this.lastStatsAtMs = -Infinity
    this.workerStats = {
      encodedFrames: 0,
      droppedFrames: 0,
      processedFrames: 0,
      queueSize: 0,
      avgEncodeMs: 0,
      audioDroppedChunks: 0,
      audioSilenceMs: 0,
    }
  }

  private terminateWorker() {
    this.fitCtx = null
    if (!this.worker) return
    this.worker.onmessage = null
    this.worker.onerror = null
    this.worker.terminate()
    this.worker = null
  }
}
