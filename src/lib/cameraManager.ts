import type {
  Facing,
  NumericCapability,
  ResolutionPreset,
  StreamStats,
  UvcCapabilities,
} from './types'

type RawCap = Record<string, unknown>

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
   */
  async enableAudio(): Promise<MediaStreamTrack | null> {
    if (this.audioStream && this.audioStream.getAudioTracks().some((t) => t.readyState === 'live')) {
      return this.getAudioTrack()
    }
    this.stopAudio()
    this.audioStream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    return this.getAudioTrack()
  }

  stopAudio() {
    if (!this.audioStream) return
    for (const track of this.audioStream.getTracks()) track.stop()
    this.audioStream = null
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
