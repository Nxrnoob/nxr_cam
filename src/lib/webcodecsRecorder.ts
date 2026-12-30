import type {
  MuxAudioCodec,
  MuxContainer,
  MuxVideoCodec,
  WorkerInMessage,
  WorkerOutMessage,
} from './encodeWorker'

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

export interface WebCodecsProbeResult {
  supported: boolean
  videoCodec?: string
  muxCodec?: MuxVideoCodec
  container?: MuxContainer
  audioCodec?: MuxAudioCodec
}

export interface RecorderTelemetry {
  encodedFrames: number
  droppedFrames: number
  submittedFrames: number
  queueSize: number
  avgEncodeMs: number
  elapsedSec: number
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
  onStats?: (stats: RecorderTelemetry) => void
  onError?: (err: Error) => void
}

export interface WebCodecsStartResult {
  mimeType: string
  extension: MuxContainer
  codec: string
  hasAudio: boolean
}

const STOP_TIMEOUT_MS = 12_000
const INIT_TIMEOUT_MS = 6_000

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

function getCandidateVideoCodecs(width: number, height: number): string[] {
  const pixels = width * height
  const is4k = pixels >= 3840 * 2160 || width >= 3000
  const is1080 = !is4k && (pixels >= 1920 * 1080 || width >= 1600)

  // Always prioritize universal H.264 (avc1) MP4 first so WhatsApp, Instagram,
  // Telegram, iOS Photos, and Android Gallery all accept the video natively.
  // HEVC (hvc1) is frequently rejected by WhatsApp; keep it only as last-resort MP4 fallback.
  if (is4k) {
    return [
      'avc1.4D0033', // H.264 Main L5.1 (4K, universal)
      'avc1.640033', // H.264 High L5.1 (4K)
      'avc1.4D0032', // H.264 Main L5.0
      'avc1.640032', // H.264 High L5.0
      'avc1.4D002A', // H.264 Main L4.2
      'avc1.64002A', // H.264 High L4.2
      'hvc1.1.6.L150.B0', // HEVC Main L5.0 (fallback only)
      'hvc1.1.6.L153.B0', // HEVC Main L5.1 (fallback only)
      'vp09.00.51.08', // VP9 Profile 0 L5.1 (last resort; WebM)
    ]
  }
  if (is1080) {
    return [
      'avc1.4D002A', // H.264 Main L4.2 (1080p60, universal)
      'avc1.4D0028', // H.264 Main L4.0 (1080p30, universal)
      'avc1.64002A', // H.264 High L4.2
      'avc1.640028', // H.264 High L4.0
      'avc1.42E01F', // H.264 Constrained Baseline L3.1
      'hvc1.1.6.L120.B0', // HEVC Main L4.0 (fallback only)
      'vp09.00.40.08', // VP9 Profile 0 L4.0 (last resort; WebM)
    ]
  }
  return [
    'avc1.4D001F', // H.264 Main L3.1 (720p30, universal)
    'avc1.42E01F', // H.264 Constrained Baseline L3.1 (maximum compatibility)
    'avc1.64001F', // H.264 High L3.1
    'vp09.00.31.08', // VP9 Profile 0 L3.1 (last resort; WebM)
  ]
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

async function probeSupportedCandidates(
  width = 1920,
  height = 1080,
  fps = 30,
  isMobile = detectMobile()
): Promise<Array<{ videoCodec: string; muxCodec: MuxVideoCodec; container: MuxContainer }>> {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof VideoEncoder.isConfigSupported !== 'function' ||
    typeof VideoFrame === 'undefined' ||
    typeof Worker === 'undefined'
  ) {
    return []
  }

  const safeW = alignEven(width)
  const safeH = alignEven(height)
  const safeFps = Math.max(1, Math.round(fps || 30))
  const candidates = getCandidateVideoCodecs(safeW, safeH)
  const supported: Array<{ videoCodec: string; muxCodec: MuxVideoCodec; container: MuxContainer }> = []

  for (const videoCodec of candidates) {
    const mapped = mapVideoCodec(videoCodec)
    if (!mapped) continue
    const config: VideoEncoderConfig & { hevc?: { format: 'hevc' | 'annexb' } } = {
      codec: videoCodec,
      width: safeW,
      height: safeH,
      bitrate: estimateBitrate(safeW, safeH, safeFps, mapped.muxCodec, isMobile),
      framerate: safeFps,
      hardwareAcceleration: 'prefer-hardware',
      latencyMode: 'realtime',
    }
    if (mapped.container === 'mp4' && mapped.muxCodec === 'avc') {
      config.avc = { format: 'avc' }
    } else if (mapped.container === 'mp4' && mapped.muxCodec === 'hevc') {
      config.hevc = { format: 'hevc' }
    }
    try {
      const res = await VideoEncoder.isConfigSupported(config)
      if (res.supported) {
        supported.push({ videoCodec, ...mapped })
      }
    } catch {
      // skip invalid codec string for this platform
    }
  }

  return supported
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
  }
}

function getTrackProcessorCtor(): MediaStreamTrackProcessorCtor | null {
  if (typeof globalThis === 'undefined') return null
  const ctor = (globalThis as unknown as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor })
    .MediaStreamTrackProcessor
  return typeof ctor === 'function' ? ctor : null
}

/**
 * Tier 2 hardware-accelerated WebCodecs + mediabunny recorder running in a Dedicated Worker.
 *
 * Usage fallback: App.svelte should fall back to `VideoRecorderController` (MediaRecorder)
 * if `isWebCodecsRecordingSupported()` returns `supported: false`, if `start()` throws, or
 * if audio is required and the returned `hasAudio` is `false`.
 */
export class WebCodecsRecorder {
  private worker: Worker | null = null
  private active = false
  private stopping = false
  private is4k = false
  private maxQueueSize = 5
  private startPerfMs = 0
  private width = 1280
  private height = 720
  private fps = 30
  private cadenceFps: number | null = null
  private intervalSec: number | null = null
  private lastAcceptedPerfMs = -1
  private lastSubmittedTsUs = -1
  private intervalFrameIndex = 0
  private submittedFrames = 0
  private encodedFrames = 0
  private droppedFrames = 0
  private mainDroppedFrames = 0
  private workerProcessedFrames = 0
  private workerQueueSize = 0
  private avgEncodeMs = 0
  private onStats?: (stats: RecorderTelemetry) => void
  private onError?: (err: Error) => void

  private pendingReady: {
    resolve: (res: { mimeType: string; extension: MuxContainer; hasAudio: boolean }) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  private pendingStop: {
    resolve: (blob: Blob) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  isRecording(): boolean {
    return this.active
  }

  getTelemetry(): RecorderTelemetry {
    const elapsedSec = this.startPerfMs > 0 ? Math.max(0, (performance.now() - this.startPerfMs) / 1000) : 0
    const inFlight = Math.max(0, this.submittedFrames - this.mainDroppedFrames - this.workerProcessedFrames)
    return {
      encodedFrames: this.encodedFrames,
      droppedFrames: this.droppedFrames + this.mainDroppedFrames,
      submittedFrames: this.submittedFrames,
      queueSize: Math.max(this.workerQueueSize, inFlight),
      avgEncodeMs: this.avgEncodeMs,
      elapsedSec,
      mode: 'webcodecs',
    }
  }

  async start(opts: WebCodecsStartOptions): Promise<WebCodecsStartResult> {
    if (this.active) {
      throw new Error('WebCodecsRecorder is already recording')
    }

    const isMobile = opts.isMobile ?? detectMobile()
    const safeW = alignEven(opts.width || opts.canvas.width || 1280)
    const safeH = alignEven(opts.height || opts.canvas.height || 720)
    const safeFps = Math.max(1, Math.min(120, Math.round(opts.fps || 30)))

    const candidates = await probeSupportedCandidates(safeW, safeH, safeFps, isMobile)
    if (candidates.length === 0) {
      throw new Error('No hardware-supported WebCodecs video profile found for this resolution')
    }

    this.width = safeW
    this.height = safeH
    this.fps = safeFps
    this.is4k = safeW * safeH >= 3840 * 2160 || safeW >= 3000
    this.maxQueueSize = this.is4k ? 3 : 5
    this.cadenceFps = opts.cadenceFps && opts.cadenceFps > 0 ? opts.cadenceFps : null
    this.intervalSec = opts.intervalSec && opts.intervalSec > 0 ? opts.intervalSec : null
    this.onStats = opts.onStats
    this.onError = opts.onError

    const liveAudioTrack =
      !this.intervalSec && opts.audioTrack && opts.audioTrack.readyState === 'live'
        ? opts.audioTrack
        : null

    let lastError: Error | null = null

    for (const candidate of candidates) {
      const bitrate =
        opts.bitrate && opts.bitrate > 0
          ? Math.round(opts.bitrate)
          : estimateBitrate(safeW, safeH, this.cadenceFps ?? safeFps, candidate.muxCodec, isMobile)

      // Prepare optional audio stream before spawning worker so we only fall back cleanly
      let audioCodec: MuxAudioCodec | undefined
      let audioReadable: ReadableStream<AudioData> | undefined
      let audioSampleRate: number | undefined
      let audioChannels: number | undefined

      if (liveAudioTrack) {
        const settings = liveAudioTrack.getSettings()
        audioSampleRate = settings.sampleRate || 48_000
        audioChannels = settings.channelCount === 1 ? 1 : 2
        audioCodec = await probeAudioCodec(candidate.container, audioSampleRate, audioChannels)
        const ProcessorCtor = audioCodec ? getTrackProcessorCtor() : null
        if (audioCodec && ProcessorCtor) {
          try {
            const processor = new ProcessorCtor({ track: liveAudioTrack })
            audioReadable = processor.readable
          } catch {
            audioCodec = undefined
            audioReadable = undefined
          }
        } else {
          // MediaStreamTrackProcessor unavailable on main thread (e.g. Firefox/older Safari):
          // proceed video-only; App.svelte can inspect result.hasAudio and fall back to MediaRecorder if needed.
          audioCodec = undefined
        }
      }

      try {
        const ready = await this.initWorkerWithCandidate({
          videoCodec: candidate.videoCodec,
          muxCodec: candidate.muxCodec,
          container: candidate.container,
          width: safeW,
          height: safeH,
          fps: this.cadenceFps ? Math.max(1, Math.round(this.cadenceFps)) : safeFps,
          bitrate,
          maxQueueSize: this.maxQueueSize,
          keyFrameIntervalFrames: Math.max(15, Math.round((this.cadenceFps ?? safeFps) * 2)),
          audioCodec,
          audioSampleRate,
          audioChannels,
          audioBitrate: 128_000,
          audioReadable,
        })

        this.active = true
        this.stopping = false
        this.startPerfMs = performance.now()
        this.lastAcceptedPerfMs = -1
        this.lastSubmittedTsUs = -1
        this.intervalFrameIndex = 0
        this.submittedFrames = 0
        this.encodedFrames = 0
        this.droppedFrames = 0
        this.mainDroppedFrames = 0
        this.workerProcessedFrames = 0
        this.workerQueueSize = 0
        this.avgEncodeMs = 0

        return {
          mimeType: ready.mimeType,
          extension: ready.extension,
          codec: candidate.videoCodec,
          hasAudio: ready.hasAudio,
        }
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        this.terminateWorker()
        // If audio stream was already transferred/consumed by a failed attempt, stop retrying audio
        if (audioReadable) {
          // Next candidate loop will recreate processor only if track is still live
        }
      }
    }

    throw lastError ?? new Error('Failed to initialize WebCodecs encoder worker')
  }

  private initWorkerWithCandidate(initMsg: Omit<WorkerInMessage & { type: 'init' }, 'type'>) {
    this.terminateWorker()
    const worker = new Worker(new URL('./encodeWorker.ts', import.meta.url), {
      type: 'module',
    })
    this.worker = worker

    worker.onmessage = (event: MessageEvent<WorkerOutMessage>) => this.handleWorkerMessage(event.data)
    worker.onerror = (event) => {
      const err = new Error(event.message || 'Encode worker crashed')
      this.handleFatalError(err)
    }

    return new Promise<{ mimeType: string; extension: MuxContainer; hasAudio: boolean }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pendingReady) {
            this.pendingReady = null
            reject(new Error('WebCodecs worker initialization timed out'))
          }
        }, INIT_TIMEOUT_MS)

        this.pendingReady = { resolve, reject, timer }
        const message: WorkerInMessage = { type: 'init', ...initMsg }
        const transfer: Transferable[] = initMsg.audioReadable
          ? [initMsg.audioReadable as unknown as Transferable]
          : []
        worker.postMessage(message, transfer)
      }
    )
  }

  private handleWorkerMessage(msg: WorkerOutMessage) {
    switch (msg.type) {
      case 'ready': {
        if (this.pendingReady) {
          clearTimeout(this.pendingReady.timer)
          const { resolve } = this.pendingReady
          this.pendingReady = null
          resolve({
            mimeType: msg.mimeType,
            extension: msg.extension,
            hasAudio: msg.hasAudio,
          })
        }
        break
      }
      case 'stats': {
        this.encodedFrames = msg.encodedFrames
        this.droppedFrames = msg.droppedFrames
        this.workerProcessedFrames = msg.processedFrames
        this.workerQueueSize = msg.queueSize
        this.avgEncodeMs = msg.avgEncodeMs
        this.onStats?.(this.getTelemetry())
        break
      }
      case 'done': {
        this.encodedFrames = msg.encodedFrames
        this.droppedFrames = msg.droppedFrames
        this.workerProcessedFrames = msg.processedFrames
        this.avgEncodeMs = msg.avgEncodeMs
        this.workerQueueSize = 0
        this.active = false
        this.stopping = false
        this.onStats?.(this.getTelemetry())

        // Strip `;codecs=...` parameters so Android/iOS share sheets & WhatsApp
        // receive a clean `video/mp4` or `video/webm` MIME type.
        const cleanMime = (msg.mimeType || '').toLowerCase().includes('webm')
          ? 'video/webm'
          : 'video/mp4'
        const blob = new Blob([msg.buffer], { type: cleanMime })
        if (this.pendingStop) {
          clearTimeout(this.pendingStop.timer)
          const { resolve } = this.pendingStop
          this.pendingStop = null
          resolve(blob)
        }
        this.terminateWorker()
        break
      }
      case 'error': {
        const err = new Error(msg.message)
        if (msg.fatal) {
          this.handleFatalError(err)
        } else {
          this.onError?.(err)
        }
        break
      }
    }
  }

  private handleFatalError(err: Error) {
    if (this.pendingReady) {
      clearTimeout(this.pendingReady.timer)
      const { reject } = this.pendingReady
      this.pendingReady = null
      reject(err)
      this.terminateWorker()
      return
    }
    if (this.pendingStop) {
      clearTimeout(this.pendingStop.timer)
      const { reject } = this.pendingStop
      this.pendingStop = null
      reject(err)
    }
    this.active = false
    this.stopping = false
    this.terminateWorker()
    this.onError?.(err)
  }

  /**
   * Submits a rendered frame to the worker encoder with strict backpressure.
   *
   * - If `source` is a `VideoFrame`, ownership transfers zero-copy to the worker (do NOT close it).
   * - If `source` is a canvas/video/ImageBitmap, a `VideoFrame` is created and transferred zero-copy.
   * - Variable film-rate (`cadenceFps`) gates frame rate with jitter tolerance.
   * - Intervalometer (`intervalSec`) captures spaced frames with exact synthesized playback timestamps.
   */
  submitFrame(
    source: HTMLCanvasElement | HTMLVideoElement | ImageBitmap | VideoFrame,
    timestampUs?: number
  ): void {
    if (!this.active || this.stopping || !this.worker) return

    const nowMs = performance.now()
    const isDirectFrame = typeof VideoFrame !== 'undefined' && source instanceof VideoFrame

    // Rate-gate for intervalometer / timelapse mode
    if (this.intervalSec && timestampUs === undefined) {
      const intervalMs = this.intervalSec * 1000
      if (this.lastAcceptedPerfMs >= 0 && nowMs - this.lastAcceptedPerfMs < intervalMs * 0.96) {
        if (isDirectFrame) source.close()
        return
      }
    } else if (this.cadenceFps && timestampUs === undefined) {
      // Rate-gate for Super 8 / variable cinema cadence (16 / 18 / 24 fps)
      const periodMs = 1000 / this.cadenceFps
      if (this.lastAcceptedPerfMs >= 0 && nowMs - this.lastAcceptedPerfMs < periodMs * 0.85) {
        if (isDirectFrame) source.close()
        return
      }
    }

    this.submittedFrames += 1

    // Strict backpressure BEFORE allocating/copying a new VideoFrame
    const inFlight = Math.max(0, this.submittedFrames - 1 - this.mainDroppedFrames - this.workerProcessedFrames)
    const effectiveQueue = Math.max(this.workerQueueSize, inFlight)
    if (effectiveQueue > this.maxQueueSize) {
      if (isDirectFrame) source.close()
      this.mainDroppedFrames += 1
      this.onStats?.(this.getTelemetry())
      return
    }

    let resolvedTsUs: number
    let durationUs: number
    if (timestampUs !== undefined) {
      resolvedTsUs = Math.max(0, Math.round(timestampUs))
      const effectiveFps = this.intervalSec ? this.fps : this.cadenceFps ?? this.fps
      durationUs = Math.round(1_000_000 / Math.max(1, effectiveFps))
    } else if (this.intervalSec) {
      // Exact synthesized playback timestamp for smooth 24/30fps timelapse playback
      durationUs = Math.round(1_000_000 / Math.max(1, this.fps))
      resolvedTsUs = this.intervalFrameIndex * durationUs
      this.intervalFrameIndex += 1
    } else {
      const effectiveFps = this.cadenceFps ?? this.fps
      durationUs = Math.round(1_000_000 / Math.max(1, effectiveFps))
      resolvedTsUs = Math.max(0, Math.round((nowMs - this.startPerfMs) * 1000))
    }

    if (this.lastSubmittedTsUs >= 0 && resolvedTsUs <= this.lastSubmittedTsUs) {
      resolvedTsUs = this.lastSubmittedTsUs + 1
    }

    let frame: VideoFrame
    try {
      if (isDirectFrame) {
        frame = source
      } else {
        frame = new VideoFrame(source, {
          timestamp: resolvedTsUs,
          duration: durationUs,
        })
      }
    } catch {
      this.mainDroppedFrames += 1
      return
    }

    this.lastAcceptedPerfMs = nowMs
    this.lastSubmittedTsUs = resolvedTsUs

    try {
      this.worker.postMessage(
        {
          type: 'frame',
          frame,
          timestampUs: resolvedTsUs,
          durationUs,
        } satisfies WorkerInMessage,
        [frame]
      )
    } catch {
      // Ownership stayed on main thread if postMessage threw
      try {
        frame.close()
      } catch {
        // ignore
      }
      this.mainDroppedFrames += 1
    }
  }

  /**
   * Flushes encoders, finalizes the MP4/WebM container in the worker, and returns the final Blob.
   * Protected by a watchdog timeout so stop() can never hang indefinitely.
   */
  async stop(): Promise<Blob> {
    if (!this.worker || (!this.active && !this.pendingStop)) {
      throw new Error('WebCodecsRecorder is not recording')
    }
    if (this.pendingStop) {
      return new Promise<Blob>((resolve, reject) => {
        const existing = this.pendingStop!
        const origResolve = existing.resolve
        const origReject = existing.reject
        existing.resolve = (blob) => {
          origResolve(blob)
          resolve(blob)
        }
        existing.reject = (err) => {
          origReject(err)
          reject(err)
        }
      })
    }

    this.stopping = true
    const worker = this.worker

    return new Promise<Blob>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingStop) {
          this.pendingStop = null
          this.active = false
          this.stopping = false
          this.terminateWorker()
          reject(new Error(`WebCodecs stop timed out after ${STOP_TIMEOUT_MS}ms`))
        }
      }, STOP_TIMEOUT_MS)

      this.pendingStop = { resolve, reject, timer }
      worker.postMessage({ type: 'stop' } satisfies WorkerInMessage)
    })
  }

  /** Immediately tears down the worker and resets state without finalizing. */
  async cancel(): Promise<void> {
    if (this.pendingReady) {
      clearTimeout(this.pendingReady.timer)
      this.pendingReady.reject(new Error('WebCodecs recording canceled'))
      this.pendingReady = null
    }
    if (this.pendingStop) {
      clearTimeout(this.pendingStop.timer)
      this.pendingStop.reject(new Error('WebCodecs recording canceled'))
      this.pendingStop = null
    }
    const worker = this.worker
    this.active = false
    this.stopping = false
    if (worker) {
      try {
        worker.postMessage({ type: 'cancel' } satisfies WorkerInMessage)
      } catch {
        // ignore
      }
      this.terminateWorker()
    }
  }

  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height }
  }

  private terminateWorker() {
    if (this.worker) {
      this.worker.onmessage = null
      this.worker.onerror = null
      this.worker.terminate()
      this.worker = null
    }
  }
}
