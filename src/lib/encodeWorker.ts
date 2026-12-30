import {
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
  type AudioCodec,
  type VideoCodec,
} from 'mediabunny'

export type MuxVideoCodec = Extract<VideoCodec, 'avc' | 'hevc' | 'vp9' | 'vp8'>
export type MuxAudioCodec = Extract<AudioCodec, 'aac' | 'opus'>
export type MuxContainer = 'mp4' | 'webm'

export interface WorkerInitMessage {
  type: 'init'
  videoCodec: string
  muxCodec: MuxVideoCodec
  container: MuxContainer
  width: number
  height: number
  fps: number
  /** True when every PTS sits on the `fps` grid (film cadence / timelapse), so the muxer may snap */
  constantFrameRate: boolean
  bitrate: number
  maxQueueSize: number
  keyFrameIntervalFrames: number
  audioCodec?: MuxAudioCodec
  audioSampleRate?: number
  audioChannels?: number
  audioBitrate?: number
  audioReadable?: ReadableStream<AudioData>
}

export interface WorkerFrameMessage {
  type: 'frame'
  frame: VideoFrame
  timestampUs: number
  durationUs?: number
  forceKeyFrame?: boolean
  /** Sent with the first frame: wall-clock ms (timeOrigin + now) of PTS 0, shared with audio */
  startEpochMs?: number
}

export interface WorkerStopMessage {
  type: 'stop'
}

export interface WorkerCancelMessage {
  type: 'cancel'
}

export type WorkerInMessage =
  | WorkerInitMessage
  | WorkerFrameMessage
  | WorkerStopMessage
  | WorkerCancelMessage

export interface WorkerReadyMessage {
  type: 'ready'
  mimeType: string
  extension: MuxContainer
  hasAudio: boolean
}

/** Posted once per processed or dropped frame, so the main thread knows the true queue depth. */
export interface WorkerStatsMessage {
  type: 'stats'
  encodedFrames: number
  droppedFrames: number
  queueSize: number
  processedFrames: number
  avgEncodeMs: number
  hasAudio: boolean
  /** Audio blocks lost to encoder stalls (their time is filled with silence) */
  audioDroppedChunks: number
  /** Total silence inserted to keep audio on the video clock */
  audioSilenceMs: number
}

export interface WorkerDoneMessage {
  type: 'done'
  buffer: ArrayBuffer
  mimeType: string
  encodedFrames: number
  droppedFrames: number
  processedFrames: number
  avgEncodeMs: number
  audioDroppedChunks: number
  audioSilenceMs: number
}

export interface WorkerErrorMessage {
  type: 'error'
  message: string
  fatal: boolean
}

export type WorkerOutMessage =
  | WorkerReadyMessage
  | WorkerStatsMessage
  | WorkerDoneMessage
  | WorkerErrorMessage

interface WorkerScopeLike {
  postMessage(message: WorkerOutMessage, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent<WorkerInMessage>) => void) | null
}

const workerScope = self as unknown as WorkerScopeLike

/** How long to hold an audio block while the encoder catches up before giving it up */
const AUDIO_STALL_MS = 500
const AUDIO_MAX_QUEUE = 24
/** Audio kept from before the first video frame, so the clip never starts with a hole */
const AUDIO_PREROLL_US = 500_000
/** Drift smaller than this is capture jitter; larger drift is corrected once it persists */
const AUDIO_DRIFT_SEC = 0.04
const AUDIO_DRIFT_BLOCKS = 3
/** Capture timestamps never run backwards by this much unless the browser changed their origin */
const AUDIO_REBASE_US = 100_000
/** A jump this large is a real dropout and is corrected immediately */
const AUDIO_JUMP_SEC = 0.2

interface AudioBlock {
  tsUs: number
  sampleRate: number
  frames: number
  planes: Float32Array<ArrayBuffer>[]
}

/**
 * Maps AudioData timestamps (whose origin is browser-specific) onto the wall clock shared with
 * the main thread. A block can only arrive late, never early, so the smallest observed
 * "arrival - capture" gap is the true offset. Two rolling 1s windows let it follow clock drift.
 */
class AudioClock {
  private current = Infinity
  private previous = Infinity
  private windowStartMs = -Infinity
  private shiftUs = 0
  private lastEndUs = -Infinity

  /** Updates the estimate and normalizes `block.tsUs` onto one continuous capture clock. */
  observe(block: AudioBlock) {
    const nowMs = performance.now()
    // Chromium switches a new track's timestamp origin after its first few blocks, moving
    // timestamps back by ~1s in continuous audio. Stitch across it, or the clock is off by that.
    const backwardsUs = this.lastEndUs - (block.tsUs + this.shiftUs)
    if (Number.isFinite(backwardsUs) && backwardsUs > AUDIO_REBASE_US) this.shiftUs += backwardsUs
    block.tsUs += this.shiftUs

    if (nowMs - this.windowStartMs > 1000) {
      this.previous = this.current
      this.current = Infinity
      this.windowStartMs = nowMs
    }
    const endUs = block.tsUs + (block.frames / block.sampleRate) * 1_000_000
    this.lastEndUs = endUs
    this.current = Math.min(this.current, (performance.timeOrigin + nowMs) * 1000 - endUs)
  }

  toEpochUs(tsUs: number): number {
    return tsUs + Math.min(this.current, this.previous)
  }
}

interface EncoderSession {
  output: Output<Mp4OutputFormat | WebMOutputFormat, BufferTarget>
  target: BufferTarget
  videoSource: EncodedVideoPacketSource
  audioSource: EncodedAudioPacketSource | null
  videoEncoder: VideoEncoder
  audioEncoder: AudioEncoder | null
  audioReader: ReadableStreamDefaultReader<AudioData> | null
  audioLoopDone: Promise<void> | null
  audioConfig: {
    codec: MuxAudioCodec
    sampleRate: number
    numberOfChannels: number
    bitrate: number
  } | null
  audioConfigured: boolean
  /** Wall-clock µs of PTS 0 for BOTH tracks; null until the first video frame arrives */
  startEpochUs: number | null
  audioClock: AudioClock
  audioPreRoll: AudioBlock[]
  /** Samples already on the audio timeline: the audio PTS is always this divided by the rate */
  audioFramesWritten: number
  /** Samples lost to a stall, to be written as silence before the next block */
  audioFramesOwed: number
  audioDriftBlocks: number
  audioDroppedChunks: number
  audioSilenceFrames: number
  lastAudioTsSec: number
  muxCodec: MuxVideoCodec
  container: MuxContainer
  mimeType: string
  maxQueueSize: number
  keyFrameIntervalFrames: number
  inputFrameCount: number
  encodedFrames: number
  droppedFrames: number
  processedFrames: number
  lastVideoTsUs: number
  encodeTimeSumMs: number
  encodeTimeCount: number
  frameStartTimes: Map<number, number>
  videoMuxChain: Promise<void>
  audioMuxChain: Promise<void>
  videoMetaSent: boolean
  audioMetaSent: boolean
  stopping: boolean
  canceled: boolean
  statsTimer: ReturnType<typeof setInterval> | null
  lastPostedProcessed: number
  lastPostedQueue: number
}

let session: EncoderSession | null = null

function post(msg: WorkerOutMessage, transfer?: Transferable[]) {
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(msg, transfer)
  } else {
    workerScope.postMessage(msg)
  }
}

function getAvgEncodeMs(s: EncoderSession): number {
  return s.encodeTimeCount > 0 ? s.encodeTimeSumMs / s.encodeTimeCount : 0
}

function audioCounters(s: EncoderSession) {
  return {
    audioDroppedChunks: s.audioDroppedChunks,
    audioSilenceMs: s.audioConfig
      ? Math.round((s.audioSilenceFrames / s.audioConfig.sampleRate) * 1000)
      : 0,
  }
}

function postStats(s: EncoderSession, force = false) {
  if (s.canceled) return
  const queueSize = s.videoEncoder.encodeQueueSize
  if (!force && s.processedFrames === s.lastPostedProcessed && queueSize === s.lastPostedQueue) {
    return
  }
  s.lastPostedProcessed = s.processedFrames
  s.lastPostedQueue = queueSize
  post({
    type: 'stats',
    encodedFrames: s.encodedFrames,
    droppedFrames: s.droppedFrames,
    queueSize,
    processedFrames: s.processedFrames,
    avgEncodeMs: getAvgEncodeMs(s),
    hasAudio: s.audioSource !== null,
    ...audioCounters(s),
  })
}

/** Reports a fatal error exactly once per session and tears it down */
function failSession(s: EncoderSession, message: string) {
  if (s.canceled) return
  if (session === s) session = null
  void teardownSession(s, true)
  post({ type: 'error', message, fatal: true })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function buildAudioEncoderConfig(
  codec: MuxAudioCodec,
  sampleRate: number,
  numberOfChannels: number,
  bitrate: number
): AudioEncoderConfig {
  const safeChannels = numberOfChannels === 1 ? 1 : 2
  const safeSampleRate = sampleRate >= 8000 && sampleRate <= 96000 ? sampleRate : 48000
  const base: AudioEncoderConfig = {
    codec: codec === 'aac' ? 'mp4a.40.2' : 'opus',
    sampleRate: safeSampleRate,
    numberOfChannels: safeChannels,
    bitrate,
  }
  if (codec === 'aac') {
    return { ...base, aac: { format: 'aac' } }
  }
  return base
}

type VideoEncoderConfigWithHevc = VideoEncoderConfig & {
  hevc?: { format: 'hevc' | 'annexb' }
}

function buildVideoEncoderConfig(msg: WorkerInitMessage): VideoEncoderConfigWithHevc {
  const base: VideoEncoderConfigWithHevc = {
    codec: msg.videoCodec,
    width: msg.width,
    height: msg.height,
    bitrate: msg.bitrate,
    framerate: msg.fps,
    hardwareAcceleration: 'prefer-hardware',
    latencyMode: 'realtime',
  }

  // MP4 containers expect length-prefixed avc/hevc NALUs plus decoder description box
  if (msg.container === 'mp4' && msg.muxCodec === 'avc') {
    return { ...base, avc: { format: 'avc' } }
  }
  if (msg.container === 'mp4' && msg.muxCodec === 'hevc') {
    return { ...base, hevc: { format: 'hevc' } }
  }
  return base
}

function safeCloseEncoder(encoder: VideoEncoder | AudioEncoder | null) {
  if (!encoder) return
  try {
    if (encoder.state !== 'closed') encoder.close()
  } catch {
    // ignore teardown race
  }
}

async function teardownSession(s: EncoderSession | null, cancelOutput: boolean) {
  if (!s) return
  s.canceled = true
  if (s.statsTimer !== null) {
    clearInterval(s.statsTimer)
    s.statsTimer = null
  }
  s.frameStartTimes.clear()
  s.audioPreRoll = []

  if (s.audioReader) {
    try {
      await s.audioReader.cancel()
    } catch {
      // ignore
    }
    s.audioReader = null
  }

  safeCloseEncoder(s.videoEncoder)
  safeCloseEncoder(s.audioEncoder)

  if (cancelOutput) {
    try {
      await s.output.cancel()
    } catch {
      // ignore
    }
  }
}

function readAudioBlock(audioData: AudioData): AudioBlock {
  const frames = audioData.numberOfFrames
  const planes: Float32Array<ArrayBuffer>[] = []
  for (let c = 0; c < Math.min(2, audioData.numberOfChannels); c++) {
    const plane = new Float32Array(frames)
    audioData.copyTo(plane, { planeIndex: c, format: 'f32-planar' })
    planes.push(plane)
  }
  return { tsUs: audioData.timestamp, sampleRate: audioData.sampleRate, frames, planes }
}

/** Appends samples (or silence when `block` is null) at the exact end of the audio timeline */
function writeAudio(s: EncoderSession, block: AudioBlock | null, offset: number, frames: number) {
  if (!s.audioEncoder || !s.audioConfig || frames <= 0) return
  const { sampleRate, numberOfChannels } = s.audioConfig
  const data = new Float32Array(frames * numberOfChannels)
  if (block) {
    for (let c = 0; c < numberOfChannels; c++) {
      const plane = block.planes[Math.min(c, block.planes.length - 1)]
      data.set(plane.subarray(offset, offset + frames), c * frames)
    }
  }
  const audio = new AudioData({
    format: 'f32-planar',
    sampleRate,
    numberOfFrames: frames,
    numberOfChannels,
    timestamp: Math.round((s.audioFramesWritten / sampleRate) * 1_000_000),
    data,
  })
  try {
    s.audioEncoder.encode(audio)
    s.audioFramesWritten += frames
  } finally {
    audio.close()
  }
}

/** Waits briefly for a busy encoder. Returns false if it stayed stalled. */
async function waitForAudioEncoder(s: EncoderSession): Promise<boolean> {
  const deadline = performance.now() + AUDIO_STALL_MS
  while (s.audioEncoder?.state === 'configured' && !s.canceled) {
    if (s.audioEncoder.encodeQueueSize < AUDIO_MAX_QUEUE) return true
    if (performance.now() >= deadline) return false
    await sleep(5)
  }
  return false
}

async function writeSilence(s: EncoderSession, frames: number, sampleRate: number) {
  let left = frames
  while (left > 0 && (await waitForAudioEncoder(s))) {
    const count = Math.min(left, sampleRate)
    writeAudio(s, null, 0, count)
    s.audioSilenceFrames += count
    left -= count
  }
}

/**
 * Places a block on the shared A/V timeline. Contiguous blocks are appended sample for sample.
 * Holes become silence and overlaps are trimmed, so audio can neither slide nor compress.
 */
async function placeAudioBlock(s: EncoderSession, block: AudioBlock) {
  if (!s.audioEncoder || !s.audioConfig || s.startEpochUs === null) return

  // Match AudioEncoder sampleRate/channels to the actual incoming mic AudioData
  if (!s.audioConfigured) {
    const channels = block.planes.length === 1 ? 1 : 2
    if (
      block.sampleRate !== s.audioConfig.sampleRate ||
      channels !== s.audioConfig.numberOfChannels
    ) {
      s.audioConfig.sampleRate = block.sampleRate
      s.audioConfig.numberOfChannels = channels
      s.audioEncoder.configure(
        buildAudioEncoderConfig(
          s.audioConfig.codec,
          block.sampleRate,
          channels,
          s.audioConfig.bitrate
        )
      )
    }
    s.audioConfigured = true
  }

  const rate = s.audioConfig.sampleRate
  if (block.sampleRate !== rate) {
    // The encoder cannot switch rates mid-track. Its time is filled in by the next good block.
    s.audioDroppedChunks += 1
    return
  }

  const wantedStart = Math.round(
    ((s.audioClock.toEpochUs(block.tsUs) - s.startEpochUs) * rate) / 1_000_000
  )
  let skip = 0
  let gap = 0
  const isFirst = s.audioFramesWritten === 0 && s.audioFramesOwed === 0
  const drift = wantedStart - s.audioFramesWritten - s.audioFramesOwed
  if (isFirst) {
    if (wantedStart + block.frames <= 0) return // Entirely before the first video frame
    skip = Math.max(0, -wantedStart)
    gap = Math.max(0, wantedStart)
  } else {
    s.audioDriftBlocks = Math.abs(drift) > AUDIO_DRIFT_SEC * rate ? s.audioDriftBlocks + 1 : 0
    if (s.audioDriftBlocks >= AUDIO_DRIFT_BLOCKS || Math.abs(drift) > AUDIO_JUMP_SEC * rate) {
      skip = Math.max(0, -drift)
      gap = Math.max(0, drift)
      if (skip < block.frames) s.audioDriftBlocks = 0
    }
  }
  if (skip >= block.frames) return

  if (!(await waitForAudioEncoder(s))) {
    if (s.canceled || s.audioEncoder.state !== 'configured') return
    // Keep the lost time as a debt so everything after it stays in sync
    s.audioFramesOwed += gap + block.frames - skip
    s.audioDroppedChunks += 1
    if (s.audioDroppedChunks === 1) {
      post({
        type: 'error',
        message: 'Audio encoder stalled; the gap was filled with silence',
        fatal: false,
      })
    }
    return
  }
  const silence = s.audioFramesOwed + gap
  if (silence > 0) {
    s.audioFramesOwed = 0
    await writeSilence(s, silence, rate)
  }
  writeAudio(s, block, skip, block.frames - skip)
}

function startAudioLoop(s: EncoderSession, readable: ReadableStream<AudioData>) {
  const reader = readable.getReader()
  s.audioReader = reader

  s.audioLoopDone = (async () => {
    try {
      while (!s.stopping && !s.canceled) {
        const { value: audioData, done } = await reader.read()
        if (done) break
        if (!audioData) continue

        let block: AudioBlock
        try {
          block = readAudioBlock(audioData)
        } finally {
          audioData.close()
        }
        if (s.canceled || s.audioEncoder?.state !== 'configured') break
        s.audioClock.observe(block)
        s.audioPreRoll.push(block)

        // Without a first video frame there is no time zero yet: hold only the newest audio
        if (s.startEpochUs === null) {
          while (block.tsUs - s.audioPreRoll[0].tsUs > AUDIO_PREROLL_US) s.audioPreRoll.shift()
          continue
        }
        for (const pending of s.audioPreRoll.splice(0)) await placeAudioBlock(s, pending)
      }
    } catch (err) {
      if (!s.stopping && !s.canceled) {
        const message = err instanceof Error ? err.message : String(err)
        post({ type: 'error', message: `Audio capture loop stopped: ${message}`, fatal: false })
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
      if (s.audioReader === reader) s.audioReader = null
    }
  })()
}

async function handleInit(msg: WorkerInitMessage) {
  if (session) {
    await teardownSession(session, true)
    session = null
  }

  const target = new BufferTarget()
  const format =
    msg.container === 'mp4'
      ? new Mp4OutputFormat({ fastStart: 'in-memory' })
      : new WebMOutputFormat()

  const output = new Output({ format, target })
  const videoSource = new EncodedVideoPacketSource(msg.muxCodec)
  // `frameRate` snaps every PTS to its grid, which would collapse two jittery camera frames into
  // one timestamp. Only declare it when the timestamps are generated on that grid.
  output.addVideoTrack(videoSource, msg.constantFrameRate ? { frameRate: msg.fps } : {})

  const wantAudio = Boolean(msg.audioCodec && msg.audioReadable)
  let s!: EncoderSession
  let earlyError: Error | null = null

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (!s || s.canceled) return
      const startMs = s.frameStartTimes.get(chunk.timestamp)
      if (startMs !== undefined) {
        s.frameStartTimes.delete(chunk.timestamp)
        const elapsed = performance.now() - startMs
        if (elapsed >= 0 && elapsed < 10_000) {
          s.encodeTimeSumMs += elapsed
          s.encodeTimeCount += 1
        }
      }

      const packet = EncodedPacket.fromEncodedChunk(chunk)
      const sendMeta = !s.videoMetaSent || Boolean(meta?.decoderConfig)
      if (sendMeta && meta?.decoderConfig) {
        s.videoMetaSent = true
      }

      // Chain mux writes serially so packets stay strictly in decode order
      s.videoMuxChain = s.videoMuxChain
        .then(() => {
          if (s.canceled) return
          return s.videoSource.add(packet, sendMeta ? meta : undefined)
        })
        .catch((err) => {
          failSession(s, `Video mux error: ${err instanceof Error ? err.message : String(err)}`)
        })

      s.encodedFrames += 1
    },
    error: (err) => {
      if (s) failSession(s, `VideoEncoder error: ${err.message}`)
      else earlyError = err
    },
  })

  const videoConfig = buildVideoEncoderConfig(msg)
  videoEncoder.configure(videoConfig)
  // Report the queue draining too, so the main thread never throttles on a stale depth
  videoEncoder.ondequeue = () => {
    if (s) postStats(s)
  }

  // Configure audio encoder BEFORE adding audio track to output so a configure failure
  // never leaves an empty orphan audio track inside the MP4 container.
  let audioSource: EncodedAudioPacketSource | null = null
  let audioEncoder: AudioEncoder | null = null
  let audioConfig: EncoderSession['audioConfig'] = null
  const audioConfigured = false

  if (wantAudio && msg.audioCodec) {
    const sampleRate = msg.audioSampleRate ?? 48000
    const numberOfChannels = msg.audioChannels === 1 ? 1 : 2
    const bitrate = msg.audioBitrate ?? 128_000
    audioConfig = {
      codec: msg.audioCodec,
      sampleRate,
      numberOfChannels,
      bitrate,
    }

    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        if (!s || s.canceled || !s.audioSource) return
        let packet = EncodedPacket.fromEncodedChunk(chunk)
        // Input was already stamped on the shared A/V clock: only guard against encoder rounding
        const ts = Math.max(0, packet.timestamp, s.lastAudioTsSec + 0.0001)
        s.lastAudioTsSec = ts
        if (ts !== packet.timestamp) {
          packet = packet.clone({ timestamp: ts })
        }

        const sendMeta = !s.audioMetaSent || Boolean(meta?.decoderConfig)
        if (sendMeta && meta?.decoderConfig) {
          s.audioMetaSent = true
        }

        const targetAudioSource = s.audioSource
        s.audioMuxChain = s.audioMuxChain
          .then(() => {
            if (s.canceled) return
            return targetAudioSource.add(packet, sendMeta ? meta : undefined)
          })
          .catch((err) => {
            if (s.canceled) return
            const message = err instanceof Error ? err.message : String(err)
            post({ type: 'error', message: `Audio mux error: ${message}`, fatal: false })
          })
      },
      error: (err) => {
        if (!s || s.canceled) return
        post({ type: 'error', message: `AudioEncoder error: ${err.message}`, fatal: false })
      },
    })

    try {
      audioEncoder.configure(
        buildAudioEncoderConfig(msg.audioCodec, sampleRate, numberOfChannels, bitrate)
      )
      audioSource = new EncodedAudioPacketSource(msg.audioCodec)
      output.addAudioTrack(audioSource)
    } catch (err) {
      safeCloseEncoder(audioEncoder)
      audioEncoder = null
      audioSource = null
      audioConfig = null
      const message = err instanceof Error ? err.message : String(err)
      post({ type: 'error', message: `AudioEncoder configure failed: ${message}`, fatal: false })
    }
  }

  await output.start()
  if (earlyError || videoEncoder.state !== 'configured') {
    throw earlyError ?? new Error('Video encoder rejected its configuration')
  }

  const mimeType =
    msg.container === 'mp4'
      ? `video/mp4;codecs=${msg.videoCodec}${audioEncoder && msg.audioCodec === 'aac' ? ',mp4a.40.2' : ''}`
      : `video/webm;codecs=${msg.videoCodec}${audioEncoder && msg.audioCodec === 'opus' ? ',opus' : ''}`

  s = {
    output,
    target,
    videoSource,
    audioSource: audioEncoder ? audioSource : null,
    videoEncoder,
    audioEncoder,
    audioReader: null,
    audioLoopDone: null,
    audioConfig,
    audioConfigured,
    startEpochUs: null,
    audioClock: new AudioClock(),
    audioPreRoll: [],
    audioFramesWritten: 0,
    audioFramesOwed: 0,
    audioDriftBlocks: 0,
    audioDroppedChunks: 0,
    audioSilenceFrames: 0,
    lastAudioTsSec: -1,
    muxCodec: msg.muxCodec,
    container: msg.container,
    mimeType,
    maxQueueSize: Math.max(2, msg.maxQueueSize),
    keyFrameIntervalFrames: Math.max(15, msg.keyFrameIntervalFrames),
    inputFrameCount: 0,
    encodedFrames: 0,
    droppedFrames: 0,
    processedFrames: 0,
    lastVideoTsUs: -1,
    encodeTimeSumMs: 0,
    encodeTimeCount: 0,
    frameStartTimes: new Map(),
    videoMuxChain: Promise.resolve(),
    audioMuxChain: Promise.resolve(),
    videoMetaSent: false,
    audioMetaSent: false,
    stopping: false,
    canceled: false,
    statsTimer: null,
    lastPostedProcessed: 0,
    lastPostedQueue: 0,
  }

  session = s
  s.statsTimer = setInterval(() => postStats(s), 250)

  if (audioEncoder && msg.audioReadable) {
    startAudioLoop(s, msg.audioReadable)
  }

  post({
    type: 'ready',
    mimeType,
    extension: msg.container,
    hasAudio: Boolean(audioEncoder && msg.audioReadable),
  })
}

function handleFrame(msg: WorkerFrameMessage) {
  const s = session
  const frame = msg.frame
  if (!s || s.stopping || s.canceled) {
    frame.close()
    return
  }
  if (s.startEpochUs === null) {
    s.startEpochUs = (msg.startEpochMs ?? performance.timeOrigin + performance.now()) * 1000
  }

  // Always enforce strict queue backpressure inside the worker too
  if (s.videoEncoder.state !== 'configured' || s.videoEncoder.encodeQueueSize > s.maxQueueSize) {
    frame.close()
    s.droppedFrames += 1
    s.processedFrames += 1
    postStats(s, true)
    return
  }

  let tsUs = Math.max(0, Math.round(msg.timestampUs))
  if (s.lastVideoTsUs >= 0 && tsUs <= s.lastVideoTsUs) {
    tsUs = s.lastVideoTsUs + 1
  }
  s.lastVideoTsUs = tsUs

  // Rebuild VideoFrame only if caller timestamp differed from frame metadata
  let frameToEncode: VideoFrame = frame
  let ownsRebuilt = false
  if (frame.timestamp !== tsUs) {
    try {
      frameToEncode = new VideoFrame(frame, {
        timestamp: tsUs,
        duration: msg.durationUs !== undefined ? Math.round(msg.durationUs) : frame.duration ?? undefined,
      })
      ownsRebuilt = true
      frame.close()
    } catch {
      frameToEncode = frame
      ownsRebuilt = false
    }
  }

  const keyFrame =
    Boolean(msg.forceKeyFrame) ||
    s.inputFrameCount === 0 ||
    s.inputFrameCount % s.keyFrameIntervalFrames === 0

  s.inputFrameCount += 1
  s.frameStartTimes.set(frameToEncode.timestamp, performance.now())
  // Prevent unbounded growth if encoder drops a timestamp callback on error
  if (s.frameStartTimes.size > 64) {
    const oldest = s.frameStartTimes.keys().next().value
    if (oldest !== undefined) s.frameStartTimes.delete(oldest)
  }

  try {
    s.videoEncoder.encode(frameToEncode, { keyFrame })
  } catch (err) {
    s.frameStartTimes.delete(frameToEncode.timestamp)
    s.droppedFrames += 1
    const message = err instanceof Error ? err.message : String(err)
    post({ type: 'error', message: `Video encode failed: ${message}`, fatal: false })
  } finally {
    // Always close immediately after encode() hands the frame off to the hardware pipeline
    frameToEncode.close()
    if (!ownsRebuilt && frame !== frameToEncode) {
      try {
        frame.close()
      } catch {
        // already closed
      }
    }
    s.processedFrames += 1
  }

  postStats(s, true)
}

async function handleStop() {
  const s = session
  if (!s) {
    post({ type: 'error', message: 'No active encoding session to stop', fatal: true })
    return
  }
  if (s.stopping) return
  s.stopping = true

  if (s.statsTimer !== null) {
    clearInterval(s.statsTimer)
    s.statsTimer = null
  }

  try {
    if (s.audioReader) {
      try {
        await s.audioReader.cancel()
      } catch {
        // ignore
      }
      s.audioReader = null
    }
    if (s.audioLoopDone) {
      await Promise.race([
        s.audioLoopDone,
        sleep(1000),
      ])
    }

    if (s.videoEncoder.state === 'configured') {
      await s.videoEncoder.flush()
    }
    if (s.audioEncoder && s.audioEncoder.state === 'configured') {
      await s.audioEncoder.flush()
    }

    await Promise.all([s.videoMuxChain, s.audioMuxChain])

    s.videoSource.close()
    s.audioSource?.close()

    if (s.encodedFrames === 0) {
      throw new Error('No video frames were encoded')
    }

    await s.output.finalize()

    const mimeType = (await s.output.getMimeType().catch(() => s.mimeType)) || s.mimeType
    const buffer = s.target.buffer
    if (!buffer || buffer.byteLength === 0) {
      throw new Error('Finalized media buffer is empty')
    }

    const doneStats = {
      encodedFrames: s.encodedFrames,
      droppedFrames: s.droppedFrames,
      processedFrames: s.processedFrames,
      avgEncodeMs: getAvgEncodeMs(s),
      ...audioCounters(s),
    }

    await teardownSession(s, false)
    session = null

    post({ type: 'done', buffer, mimeType, ...doneStats }, [buffer])
  } catch (err) {
    failSession(s, `Finalize failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

workerScope.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data
  switch (msg.type) {
    case 'init':
      void handleInit(msg).catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err)
        if (session) {
          await teardownSession(session, true)
          session = null
        }
        post({ type: 'error', message: `Worker init failed: ${message}`, fatal: true })
      })
      break
    case 'frame':
      handleFrame(msg)
      break
    case 'stop':
      void handleStop()
      break
    case 'cancel': {
      const current = session
      session = null
      void teardownSession(current, true)
      break
    }
  }
}
