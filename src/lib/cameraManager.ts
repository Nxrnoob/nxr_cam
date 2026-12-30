import type {
  Facing,
  NumericCapability,
  ResolutionPreset,
  StreamStats,
  UvcCapabilities,
} from './types'

export type CameraAudioProfile = 'raw' | 'voice'

export interface AudioEnableOptions {
  profile?: CameraAudioProfile
  windCut?: boolean
}

export interface VideoLens {
  deviceId: string
  label: string
  shortLabel: string
  facing: Facing | 'unknown'
  zoomHint: number | null
}

type RawCap = Record<string, unknown>

const ZOOM_MULTIPLIER_RE =
  /(?<![a-z0-9])(0\.[4-9]|1(?:\.0)?|2(?:\.0)?|2\.5|3(?:\.0)?|4(?:\.0)?|5(?:\.0)?|10(?:\.0)?)\s*[x×](?![a-z0-9])/i

function formatZoomLabel(zoom: number): string {
  return `${Number.isInteger(zoom) ? zoom : Number(zoom.toFixed(1))}×`
}

function parseVideoLens(
  device: MediaDeviceInfo,
  index: number,
  fallbackIndex: number,
): { lens: VideoLens; usedFallback: boolean } {
  const rawLabel = (device.label ?? '').trim()
  const lower = rawLabel.toLowerCase()

  let facing: Facing | 'unknown' = 'unknown'
  if (/\b(front|user|selfie|facetime|truedepth|ir camera)\b/i.test(lower)) {
    facing = 'user'
  } else if (
    /\b(back|rear|environment|world|main|wide|ultra[\s-]?wide|tele|telephoto|periscope|macro|triple|dual)\b/i.test(
      lower,
    )
  ) {
    facing = 'environment'
  }

  let shortLabel = ''
  let zoomHint: number | null = null
  let usedFallback = false

  if (lower.includes('macro')) {
    shortLabel = 'Macro'
    zoomHint = null
  } else if (/ultra[\s-]?wide|super[\s-]?wide|fisheye/.test(lower)) {
    const match = lower.match(/\b(0\.[4-9])\s*[x×]?/)
    const z = match ? parseFloat(match[1]) : 0.5
    zoomHint = Number.isFinite(z) ? z : 0.5
    shortLabel = formatZoomLabel(zoomHint)
  } else if (/telephoto|\btele\b|periscope/.test(lower)) {
    const match = lower.match(ZOOM_MULTIPLIER_RE)
    const z = match ? parseFloat(match[1]) : 2
    zoomHint = Number.isFinite(z) && z > 1 ? z : 2
    shortLabel = formatZoomLabel(zoomHint)
  } else {
    const match = lower.match(ZOOM_MULTIPLIER_RE)
    if (match) {
      const z = parseFloat(match[1])
      zoomHint = Number.isFinite(z) ? z : null
      shortLabel = zoomHint !== null ? formatZoomLabel(zoomHint) : ''
    }
  }

  if (!shortLabel) {
    if (facing === 'user') {
      shortLabel = 'Front'
    } else if (/\b(wide|main|standard|primary|triple|dual\s+wide)\b/i.test(lower)) {
      shortLabel = '1×'
      zoomHint = 1
    } else {
      usedFallback = true
      shortLabel = `Cam ${fallbackIndex}`
    }
  }

  return {
    lens: {
      deviceId: device.deviceId,
      label: rawLabel || (facing === 'user' ? 'Front Camera' : `Camera ${index + 1}`),
      shortLabel,
      facing,
      zoomHint,
    },
    usedFallback,
  }
}

function waitSettle(ms = 180): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      } else {
        resolve()
      }
    }, ms)
  })
}

function readNumericCap(caps: RawCap, settings: RawCap, key: string): NumericCapability | undefined {
  const c = caps[key]
  if (!c || typeof c !== 'object') return undefined
  const obj = c as { min?: unknown; max?: unknown; step?: unknown }
  if (typeof obj.min !== 'number' || typeof obj.max !== 'number') return undefined
  if (obj.max <= obj.min) return undefined
  const step = typeof obj.step === 'number' && obj.step > 0 ? obj.step : (obj.max - obj.min) / 100
  const current = typeof settings[key] === 'number' ? (settings[key] as number) : obj.min
  return { min: obj.min, max: obj.max, step, value: current }
}

function readModeCap(caps: RawCap, settings: RawCap, key: string) {
  const modes = caps[key]
  if (!Array.isArray(modes) || modes.length === 0) return undefined
  const strModes = modes.filter((m): m is string => typeof m === 'string')
  if (strModes.length === 0) return undefined
  const value = typeof settings[key] === 'string' ? (settings[key] as string) : strModes[0]
  return { modes: strModes, value }
}

export class CameraManager {
  private videoStream: MediaStream | null = null
  private audioStream: MediaStream | null = null
  private audioProfile: CameraAudioProfile | null = null

  getVideoStream(): MediaStream | null {
    return this.videoStream
  }

  getVideoTrack(): MediaStreamTrack | null {
    return this.videoStream?.getVideoTracks()[0] ?? null
  }

  getAudioTrack(): MediaStreamTrack | null {
    return this.audioStream?.getAudioTracks()[0] ?? null
  }

  async startVideo(options: {
    deviceId?: string
    facing?: Facing
    preset: ResolutionPreset
  }): Promise<MediaStream> {
    this.stopVideo()

    const baseVideo = {
      width: { ideal: options.preset.width },
      height: { ideal: options.preset.height },
      frameRate: { ideal: options.preset.frameRate },
      // Ask browser not to digitally crop/rescale the sensor frame
      resizeMode: 'none',
    } as MediaTrackConstraints

    let constraints: MediaStreamConstraints = {
      video: options.deviceId
        ? { ...baseVideo, deviceId: { exact: options.deviceId } }
        : { ...baseVideo, facingMode: { ideal: options.facing ?? 'user' } },
      audio: false,
    }

    try {
      this.videoStream = await navigator.mediaDevices.getUserMedia(constraints)
    } catch (err) {
      // Retry without resizeMode or exact deviceId if driver rejects it
      const fallbackVideo: MediaTrackConstraints = {
        width: { ideal: options.preset.width },
        height: { ideal: options.preset.height },
        frameRate: { ideal: options.preset.frameRate },
      }
      if (options.deviceId) {
        try {
          this.videoStream = await navigator.mediaDevices.getUserMedia({
            video: { ...fallbackVideo, deviceId: { exact: options.deviceId } },
            audio: false,
          })
        } catch {
          constraints = {
            video: { ...fallbackVideo, facingMode: { ideal: options.facing ?? 'user' } },
            audio: false,
          }
          this.videoStream = await navigator.mediaDevices.getUserMedia(constraints)
        }
      } else if ((err as { name?: string })?.name === 'OverconstrainedError') {
        this.videoStream = await navigator.mediaDevices.getUserMedia({
          video: { ...fallbackVideo, facingMode: { ideal: options.facing ?? 'user' } },
          audio: false,
        })
      } else {
        throw err
      }
    }

    return this.videoStream
  }

  /**
   * Independent microphone stream so toggling audio NEVER restarts the video camera.
   * Calling with no arguments keeps default voice DSP enabled for backward compatibility;
   * pass `{ profile: 'raw' }` to disable phone-call echo cancellation / AGC / noise suppression.
   */
  async enableAudio(opts?: AudioEnableOptions): Promise<MediaStreamTrack | null> {
    const profile: CameraAudioProfile = opts?.profile ?? 'voice'
    const enableDsp = profile === 'voice'

    if (
      this.audioProfile === profile &&
      this.audioStream &&
      this.audioStream.getAudioTracks().some((t) => t.readyState === 'live')
    ) {
      return this.getAudioTrack()
    }
    this.stopAudio()
    this.audioStream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        echoCancellation: enableDsp,
        noiseSuppression: enableDsp,
        autoGainControl: enableDsp,
      },
    })
    this.audioProfile = profile
    return this.getAudioTrack()
  }

  stopAudio() {
    if (!this.audioStream) {
      this.audioProfile = null
      return
    }
    for (const track of this.audioStream.getTracks()) track.stop()
    this.audioStream = null
    this.audioProfile = null
  }

  stopVideo() {
    if (!this.videoStream) return
    for (const track of this.videoStream.getTracks()) track.stop()
    this.videoStream = null
  }

  stopAll() {
    this.stopVideo()
    this.stopAudio()
  }

  async listVideoDevices(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.filter((d) => d.kind === 'videoinput')
  }

  /**
   * Parses enumerateDevices() video inputs into clean lens descriptors for quick lens switching.
   * Falls back to `Cam 1`, `Cam 2`, `Front` when the browser hides or omits descriptive labels.
   */
  async listVideoLenses(): Promise<VideoLens[]> {
    const devices = await this.listVideoDevices()
    let fallbackIndex = 1
    const lenses: VideoLens[] = []

    for (let i = 0; i < devices.length; i++) {
      const { lens, usedFallback } = parseVideoLens(devices[i], i, fallbackIndex)
      if (usedFallback) fallbackIndex++
      lenses.push(lens)
    }

    // Disambiguate duplicate short labels (e.g. multiple generic Front or 1× entries)
    const counts = new Map<string, number>()
    for (const lens of lenses) {
      counts.set(lens.shortLabel, (counts.get(lens.shortLabel) ?? 0) + 1)
    }
    const seen = new Map<string, number>()
    for (const lens of lenses) {
      if ((counts.get(lens.shortLabel) ?? 0) > 1) {
        const next = (seen.get(lens.shortLabel) ?? 0) + 1
        seen.set(lens.shortLabel, next)
        lens.shortLabel = `${lens.shortLabel} ${next}`
      }
    }

    const facingRank = (f: Facing | 'unknown') =>
      f === 'environment' ? 0 : f === 'unknown' ? 1 : 2

    return lenses.sort((a, b) => {
      const fr = facingRank(a.facing) - facingRank(b.facing)
      if (fr !== 0) return fr
      if (a.zoomHint !== null && b.zoomHint !== null) return a.zoomHint - b.zoomHint
      if (a.zoomHint !== null) return -1
      if (b.zoomHint !== null) return 1
      return 0
    })
  }

  /**
   * Capability-gated exposure bracketing step for AEB capture.
   * Returns false immediately when the active camera does not expose exposureCompensation.
   */
  async captureAebStep(evBias: number): Promise<boolean> {
    const track = this.getVideoTrack()
    if (!track || track.readyState !== 'live') return false

    const ec = this.getCapabilities().exposureCompensation
    if (!ec) return false

    const clamped = Math.max(ec.min, Math.min(ec.max, evBias))
    const stepped = ec.step > 0 ? Math.round(clamped / ec.step) * ec.step : clamped
    const target = Number(Math.max(ec.min, Math.min(ec.max, stepped)).toFixed(4))

    const applied = await this.applyUvcControl('exposureCompensation', target)
    if (!applied) return false

    await waitSettle(180)
    return track.readyState === 'live'
  }

  getStreamStats(): StreamStats {
    const track = this.getVideoTrack()
    const settings = track?.getSettings()
    return {
      width: settings?.width ?? 0,
      height: settings?.height ?? 0,
      fps: Math.round(settings?.frameRate ?? 0),
      deviceLabel: track?.label || 'Camera',
      deviceId: settings?.deviceId ?? '',
    }
  }

  getCapabilities(): UvcCapabilities {
    const track = this.getVideoTrack()
    if (!track || typeof track.getCapabilities !== 'function') return {}
    const caps = (track.getCapabilities() ?? {}) as RawCap
    const settings = (track.getSettings?.() ?? {}) as RawCap

    const widthCap = caps.width as { max?: number } | undefined
    const heightCap = caps.height as { max?: number } | undefined
    const fpsCap = caps.frameRate as { max?: number } | undefined

    return {
      zoom: readNumericCap(caps, settings, 'zoom'),
      exposureCompensation: readNumericCap(caps, settings, 'exposureCompensation'),
      exposureTime: readNumericCap(caps, settings, 'exposureTime'),
      iso: readNumericCap(caps, settings, 'iso'),
      colorTemperature: readNumericCap(caps, settings, 'colorTemperature'),
      focusDistance: readNumericCap(caps, settings, 'focusDistance'),
      brightness: readNumericCap(caps, settings, 'brightness'),
      contrast: readNumericCap(caps, settings, 'contrast'),
      saturation: readNumericCap(caps, settings, 'saturation'),
      sharpness: readNumericCap(caps, settings, 'sharpness'),
      exposureMode: readModeCap(caps, settings, 'exposureMode'),
      whiteBalanceMode: readModeCap(caps, settings, 'whiteBalanceMode'),
      focusMode: readModeCap(caps, settings, 'focusMode'),
      maxWidth: typeof widthCap?.max === 'number' ? widthCap.max : undefined,
      maxHeight: typeof heightCap?.max === 'number' ? heightCap.max : undefined,
      maxFrameRate: typeof fpsCap?.max === 'number' ? fpsCap.max : undefined,
    }
  }

  async applyUvcControl(key: string, value: number | string): Promise<boolean> {
    const track = this.getVideoTrack()
    if (!track) return false
    try {
      await track.applyConstraints({
        advanced: [{ [key]: value } as MediaTrackConstraintSet],
      })
      return true
    } catch {
      return false
    }
  }

  async applyResolution(preset: ResolutionPreset): Promise<boolean> {
    const track = this.getVideoTrack()
    if (!track) return false
    try {
      await track.applyConstraints({
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        frameRate: { ideal: preset.frameRate },
      })
      return true
    } catch {
      return false
    }
  }
}
