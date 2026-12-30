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

export interface WorkerStatsMessage {
  type: 'stats'
  encodedFrames: number
  droppedFrames: number
  queueSize: number
  processedFrames: number
  avgEncodeMs: number
  hasAudio: boolean
}

export interface WorkerDoneMessage {
  type: 'done'
  buffer: ArrayBuffer
  mimeType: string
  encodedFrames: number
  droppedFrames: number
  processedFrames: number
  avgEncodeMs: number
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
  audioBaseUs: number | null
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

function postStats(s: EncoderSession, force = false) {
  if (s.canceled) return
  if (!force && s.processedFrames === s.lastPostedProcessed && s.videoEncoder.encodeQueueSize === 0) {
    return
  }
  s.lastPostedProcessed = s.processedFrames
  post({
    type: 'stats',
    encodedFrames: s.encodedFrames,
    droppedFrames: s.droppedFrames,
    queueSize: s.videoEncoder.encodeQueueSize,
    processedFrames: s.processedFrames,
    avgEncodeMs: getAvgEncodeMs(s),
    hasAudio: s.audioSource !== null,
  })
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

function startAudioLoop(s: EncoderSession, readable: ReadableStream<AudioData>) {
  const reader = readable.getReader()
  s.audioReader = reader

  s.audioLoopDone = (async () => {
    try {
      while (!s.stopping && !s.canceled) {
        const { value: audioData, done } = await reader.read()
        if (done) break
        if (!audioData) continue

        if (s.stopping || s.canceled || !s.audioEncoder || !s.audioConfig) {
          audioData.close()
          break
        }

        try {
          // Match AudioEncoder sampleRate/channels to the actual incoming mic AudioData
          if (!s.audioConfigured) {
            const actualRate = audioData.sampleRate
            const actualChannels = audioData.numberOfChannels === 1 ? 1 : 2
            if (
              actualRate !== s.audioConfig.sampleRate ||
              actualChannels !== s.audioConfig.numberOfChannels
            ) {
              s.audioConfig.sampleRate = actualRate
              s.audioConfig.numberOfChannels = actualChannels
              s.audioEncoder.configure(
                buildAudioEncoderConfig(
                  s.audioConfig.codec,
                  actualRate,
                  actualChannels,
                  s.audioConfig.bitrate
                )
              )
            }
            s.audioConfigured = true
          }

          if (s.audioBaseUs === null) {
            s.audioBaseUs = audioData.timestamp
          }

          // Backpressure guard so audio never runs away if encoder stalls
          if (s.audioEncoder.state === 'configured' && s.audioEncoder.encodeQueueSize < 24) {
            s.audioEncoder.encode(audioData)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          post({ type: 'error', message: `Audio encode error: ${message}`, fatal: false })
        } finally {
          audioData.close()
        }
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
  output.addVideoTrack(videoSource, {
    frameRate: msg.fps,
  })

  const wantAudio = Boolean(msg.audioCodec && msg.audioReadable)
  let s!: EncoderSession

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
          if (s.canceled) return
          const message = err instanceof Error ? err.message : String(err)
          post({ type: 'error', message: `Video mux error: ${message}`, fatal: true })
        })

      s.encodedFrames += 1
    },
    error: (err) => {
      if (!s || s.canceled) return
      post({ type: 'error', message: `VideoEncoder error: ${err.message}`, fatal: true })
    },
  })

  const videoConfig = buildVideoEncoderConfig(msg)
  videoEncoder.configure(videoConfig)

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
        // Rebase audio clock to start at 0s so it aligns with video presentation timestamps
        const baseSec = (s.audioBaseUs ?? chunk.timestamp) / 1_000_000
        let rebasedTs = packet.timestamp - baseSec
        if (rebasedTs < 0) rebasedTs = 0
        if (rebasedTs <= s.lastAudioTsSec && s.audioMetaSent) {
          rebasedTs = s.lastAudioTsSec + 0.0001
        }
        s.lastAudioTsSec = rebasedTs
        if (rebasedTs !== packet.timestamp) {
          packet = packet.clone({ timestamp: rebasedTs })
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
    audioBaseUs: null,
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

  if (s.processedFrames % 10 === 0 || s.videoEncoder.encodeQueueSize >= s.maxQueueSize - 1) {
    postStats(s)
  }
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
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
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
    }

    await teardownSession(s, false)
    session = null

    post({ type: 'done', buffer, mimeType, ...doneStats }, [buffer])
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await teardownSession(s, true)
    session = null
    post({ type: 'error', message: `Finalize failed: ${message}`, fatal: true })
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
