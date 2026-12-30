export type AudioProfile = 'raw' | 'voice'

export interface AudioLevels {
  rms: number
  peak: number
  clipped: boolean
}

const FFT_SIZE = 1024
const HIGHPASS_HZ = 80
const HIGHPASS_Q = 0.707
const CLIP_THRESHOLD = 0.99

type WebkitWindow = Window & {
  webkitAudioContext?: typeof AudioContext
}

/**
 * Web Audio pipeline for cinema-grade microphone capture and live VU metering:
 *   MediaStreamSource -> [optional 80 Hz high-pass] -> AnalyserNode -> MediaStreamDestination
 *
 * Uses a pre-allocated Float32Array buffer for zero-alloc per-frame level reads.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null
  private rawStream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private highpass: BiquadFilterNode | null = null
  private analyser: AnalyserNode | null = null
  private destination: MediaStreamAudioDestinationNode | null = null
  private windCut = false
  private profile: AudioProfile = 'raw'

  // Pre-allocated analysis buffer reused on every getLevels() call
  private readonly timeDomain: Float32Array<ArrayBuffer> = new Float32Array(
    new ArrayBuffer(FFT_SIZE * 4),
  )

  private createAudioContext(): AudioContext {
    const AudioCtx = window.AudioContext ?? (window as WebkitWindow).webkitAudioContext
    if (!AudioCtx) {
      throw new Error('Web Audio API is not supported in this browser')
    }
    return new AudioCtx()
  }

  private buildConstraints(profile: AudioProfile): MediaTrackConstraints {
    const enableDsp = profile === 'voice'
    return {
      echoCancellation: enableDsp,
      noiseSuppression: enableDsp,
      autoGainControl: enableDsp,
    }
  }

  private wireGraph(): void {
    if (!this.source || !this.highpass || !this.analyser || !this.destination) return

    try {
      this.source.disconnect()
    } catch {
      // Ignore if not connected yet
    }
    try {
      this.highpass.disconnect()
    } catch {
      // Ignore if not connected yet
    }
    try {
      this.analyser.disconnect()
    } catch {
      // Ignore if not connected yet
    }

    if (this.windCut) {
      this.source.connect(this.highpass)
      this.highpass.connect(this.analyser)
    } else {
      // True bypass avoids phase shift / coloration in raw cinema capture
      this.source.connect(this.analyser)
    }
    this.analyser.connect(this.destination)
  }

  async start(profile: AudioProfile, windCut: boolean): Promise<MediaStreamTrack | null> {
    this.stop()
    this.profile = profile
    this.windCut = windCut

    const stream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: this.buildConstraints(profile),
    })

    try {
      const ctx = this.createAudioContext()
      if (ctx.state === 'suspended') {
        // Never block camera boot waiting for a user gesture on mobile Safari/Chrome;
        // AudioContext resumes automatically on first tap via resume().
        void ctx.resume().catch(() => {})
      }

      const source = ctx.createMediaStreamSource(stream)
      const highpass = ctx.createBiquadFilter()
      highpass.type = 'highpass'
      highpass.frequency.value = HIGHPASS_HZ
      highpass.Q.value = HIGHPASS_Q

      const analyser = ctx.createAnalyser()
      analyser.fftSize = FFT_SIZE
      analyser.smoothingTimeConstant = 0

      const destination = ctx.createMediaStreamDestination()

      this.ctx = ctx
      this.rawStream = stream
      this.source = source
      this.highpass = highpass
      this.analyser = analyser
      this.destination = destination

      this.wireGraph()
      return this.getProcessedTrack()
    } catch (err) {
      for (const track of stream.getTracks()) track.stop()
      this.stop()
      throw err
    }
  }

  /**
   * Call inside a user gesture handler if the browser kept AudioContext suspended.
   */
  async resume(): Promise<void> {
    if (this.ctx && this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume()
      } catch {
        // Ignore resume failure outside user gesture
      }
    }
  }

  setWindCut(enabled: boolean): void {
    if (this.windCut === enabled) return
    this.windCut = enabled
    this.wireGraph()
  }

  getProfile(): AudioProfile {
    return this.profile
  }

  isRunning(): boolean {
    const raw = this.getRawTrack()
    return this.ctx !== null && raw !== null && raw.readyState === 'live'
  }

  getLevels(): AudioLevels {
    if (!this.analyser) {
      return { rms: 0, peak: 0, clipped: false }
    }

    this.analyser.getFloatTimeDomainData(this.timeDomain)
    const buf = this.timeDomain
    let sumSq = 0
    let peak = 0
    for (let i = 0; i < buf.length; i++) {
      const s = buf[i]
      sumSq += s * s
      const abs = s < 0 ? -s : s
      if (abs > peak) peak = abs
    }

    const rms = Math.min(1, Math.sqrt(sumSq / buf.length))
    const clampedPeak = Math.min(1, peak)
    return {
      rms,
      peak: clampedPeak,
      clipped: clampedPeak >= CLIP_THRESHOLD,
    }
  }

  getProcessedTrack(): MediaStreamTrack | null {
    return this.destination?.stream.getAudioTracks()[0] ?? null
  }

  getRawTrack(): MediaStreamTrack | null {
    return this.rawStream?.getAudioTracks()[0] ?? null
  }

  stop(): void {
    try {
      this.source?.disconnect()
    } catch {
      // ignore
    }
    try {
      this.highpass?.disconnect()
    } catch {
      // ignore
    }
    try {
      this.analyser?.disconnect()
    } catch {
      // ignore
    }
    try {
      this.destination?.disconnect()
    } catch {
      // ignore
    }

    if (this.destination) {
      for (const track of this.destination.stream.getTracks()) track.stop()
    }
    if (this.rawStream) {
      for (const track of this.rawStream.getTracks()) track.stop()
    }

    if (this.ctx) {
      const ctx = this.ctx
      this.ctx = null
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {})
      }
    }

    this.rawStream = null
    this.source = null
    this.highpass = null
    this.analyser = null
    this.destination = null
    this.timeDomain.fill(0)
  }
}
