import type {
  Facing,
  NumericCapability,
  ResolutionPreset,
  StreamStats,
  UvcCapabilities,
} from './types'

export interface VideoLens {
  deviceId: string
  label: string
  shortLabel: string
  facing: Facing | 'unknown'
  zoomHint: number | null
}

export interface AebStepResult {
  /** True only when the exposure step was applied AND verified via getSettings() */
  applied: boolean
  /** True when the step could not be applied or the driver ignored it */
  failed: boolean
  target: number | null
  actual: number | null
}

export interface AebBracketResult {
  steps: AebStepResult[]
  restore: AebStepResult | null
  failed: boolean
}

export interface TrackEndedInfo {
  deviceId: string
  label: string
}

type RawCap = Record<string, unknown>

// Non-lookbehind pattern (Safari < 16.4 lacks lookbehind support): a leading
// boundary character is consumed, and `match[1]` still yields the zoom value.
const ZOOM_MULTIPLIER_RE =
  /(?:^|[^a-z0-9])(0\.[4-9]|1(?:\.0)?|2(?:\.0)?|2\.5|3(?:\.0)?|4(?:\.0)?|5(?:\.0)?|10(?:\.0)?)\s*[x×](?![a-z0-9])/i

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

/**
 * Waits for the camera driver to settle after a constraint change.
 * Uses a plain timer and races an optional double-rAF against a hard cap so
 * the promise can NEVER hang when the tab is hidden/backgrounded (where rAF
 * is paused indefinitely).
 */
function waitSettle(ms = 140, rafCapMs = 220): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    let capTimer: ReturnType<typeof setTimeout> | null = null

    const done = () => {
      if (settled) return
      settled = true
      if (capTimer !== null) clearTimeout(capTimer)
      resolve()
    }

    const armRafRace = () => {
      if (settled) return
      const hidden =
        typeof document !== 'undefined' &&
        (document.hidden || document.visibilityState === 'hidden')
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
      if (!raf || hidden) {
        done()
        return
      }
      // Hard cap: even if rAF is throttled or paused right after this check,
      // the timer-backed cap still resolves the promise.
      capTimer = setTimeout(done, Math.max(16, rafCapMs))
      try {
        raf(() => {
          if (settled) return
          raf(done)
        })
      } catch {
        done()
      }
    }

    setTimeout(armRafRace, Math.max(0, ms))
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

function readSetting(track: MediaStreamTrack, key: string): unknown {
  try {
    const settings = track.getSettings?.() as Record<string, unknown> | undefined
    return settings?.[key]
  } catch {
    return undefined
  }
}

function stopStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // Ignore already-ended tracks
    }
  }
}

function resolutionMatchesSettings(settings: MediaTrackSettings, preset: ResolutionPreset): boolean {
  const w = settings.width
  const h = settings.height
  if (typeof w !== 'number' || typeof h !== 'number' || w <= 0 || h <= 0) return false

  // Allow small rounding tolerance and swapped orientation (portrait sensors).
  const dimOk = (aw: number, ah: number) => {
    const rw = aw / preset.width
    const rh = ah / preset.height
    return rw >= 0.96 && rw <= 1.04 && rh >= 0.96 && rh <= 1.04
  }
  if (!dimOk(w, h) && !dimOk(h, w)) return false

  const fps = settings.frameRate
  if (typeof fps === 'number' && fps > 0) {
    if (fps < preset.frameRate * 0.85) return false
  }
  return true
}

export class CameraManager {
  private videoStream: MediaStream | null = null
  private videoGeneration = 0
  private pendingVideoStart: Promise<MediaStream> | null = null
  private detachVideoEnded: (() => void) | null = null

  /**
   * Optional callback fired when the active video track ends unexpectedly
   * (camera unplugged, permission revoked, device taken by another app).
   */
  onTrackEnded: ((info: TrackEndedInfo) => void) | null = null

  /** Registers/clears the unexpected-track-ended handler. */
  setOnTrackEnded(handler: ((info: TrackEndedInfo) => void) | null): void {
    this.onTrackEnded = handler
  }

  getVideoStream(): MediaStream | null {
    return this.videoStream
  }

  getVideoTrack(): MediaStreamTrack | null {
    return this.videoStream?.getVideoTracks()[0] ?? null
  }

  private releaseVideoStream(stopTracks = true): void {
    try {
      this.detachVideoEnded?.()
    } catch {
      // ignore
    }
    this.detachVideoEnded = null
    const stream = this.videoStream
    this.videoStream = null
    if (stream && stopTracks) stopStreamTracks(stream)
  }

  private attachVideoEndedWatcher(stream: MediaStream): void {
    const track = stream.getVideoTracks()[0]
    if (!track || typeof track.addEventListener !== 'function') return
    const onEnded = () => {
      if (this.videoStream !== stream) return
      this.releaseVideoStream(false)
      const info: TrackEndedInfo = {
        deviceId: typeof readSetting(track, 'deviceId') === 'string' ? (readSetting(track, 'deviceId') as string) : '',
        label: track.label || 'Camera',
      }
      try {
        this.onTrackEnded?.(info)
      } catch {
        // Never let consumer exceptions break cleanup
      }
    }
    track.addEventListener('ended', onEnded)
    this.detachVideoEnded = () => track.removeEventListener('ended', onEnded)
  }

  private async requestVideoStream(options: {
    deviceId?: string
    facing?: Facing
    preset: ResolutionPreset
  }): Promise<MediaStream> {
    const fallbackVideo: MediaTrackConstraints = {
      width: { ideal: options.preset.width },
      height: { ideal: options.preset.height },
      frameRate: { ideal: options.preset.frameRate },
    }
    const baseVideo = {
      ...fallbackVideo,
      // Ask browser not to digitally crop/rescale the sensor frame
      resizeMode: 'none',
    } as MediaTrackConstraints

    const firstVideo: MediaTrackConstraints = options.deviceId
      ? { ...baseVideo, deviceId: { exact: options.deviceId } }
      : { ...baseVideo, facingMode: { ideal: options.facing ?? 'user' } }

    try {
      return await navigator.mediaDevices.getUserMedia({ video: firstVideo, audio: false })
    } catch {
      // Retry without resizeMode on ANY first failure (constraint reject, transient
      // driver error, etc.). Keep exact deviceId when provided, then relax it.
      try {
        const retryVideo: MediaTrackConstraints = options.deviceId
          ? { ...fallbackVideo, deviceId: { exact: options.deviceId } }
          : { ...fallbackVideo, facingMode: { ideal: options.facing ?? 'user' } }
        return await navigator.mediaDevices.getUserMedia({ video: retryVideo, audio: false })
      } catch (retryErr) {
        if (options.deviceId) {
          return await navigator.mediaDevices.getUserMedia({
            video: { ...fallbackVideo, facingMode: { ideal: options.facing ?? 'user' } },
            audio: false,
          })
        }
        throw retryErr
      }
    }
  }

  async startVideo(options: {
    deviceId?: string
    facing?: Facing
    preset: ResolutionPreset
  }): Promise<MediaStream> {
    const gen = ++this.videoGeneration
    this.releaseVideoStream(true)

    const acquire = this.requestVideoStream(options)
    this.pendingVideoStart = acquire

    let stream: MediaStream
    try {
      stream = await acquire
    } catch (err) {
      if (gen !== this.videoGeneration) {
        const latest = this.pendingVideoStart
        if (latest && latest !== acquire) return latest
        if (this.videoStream) return this.videoStream
      }
      throw err
    } finally {
      if (this.pendingVideoStart === acquire) this.pendingVideoStart = null
    }

    if (gen !== this.videoGeneration) {
      // Superseded by a newer startVideo() or stopVideo(): NEVER leak this stream
      // (otherwise the camera LED can stay on with an orphaned track).
      stopStreamTracks(stream)
      const latest = this.pendingVideoStart
      if (latest && latest !== acquire) return latest
      if (this.videoStream) return this.videoStream
      throw new DOMException('Camera start superseded', 'AbortError')
    }

    this.videoStream = stream
    this.attachVideoEndedWatcher(stream)
    return stream
  }

  /** Legacy no-op retained for API compatibility; audio is owned by AudioEngine. */
  stopAudio(): void {
    // Audio is exclusively managed by AudioEngine.
  }

  stopVideo(): void {
    this.videoGeneration++
    this.releaseVideoStream(true)
  }

  stopAll(): void {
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
   * Applies and VERIFIES exposureCompensation via getSettings(); returns honest
   * `{ applied, failed }` info so callers can abort/notify instead of saving
   * three identical frames.
   */
  async captureAebStep(evBias: number): Promise<AebStepResult> {
    const track = this.getVideoTrack()
    if (!track || track.readyState !== 'live') {
      return { applied: false, failed: true, target: null, actual: null }
    }

    const ec = this.getCapabilities().exposureCompensation
    if (!ec) {
      const actualRaw = readSetting(track, 'exposureCompensation')
      return {
        applied: false,
        failed: true,
        target: null,
        actual: typeof actualRaw === 'number' && Number.isFinite(actualRaw) ? actualRaw : null,
      }
    }

    const clamped = Math.max(ec.min, Math.min(ec.max, evBias))
    // Align to the capability grid anchored at ec.min (not 0) to avoid off-grid values.
    const step = ec.step > 0 ? ec.step : 0
    const aligned =
      step > 0 ? ec.min + Math.round((clamped - ec.min) / step) * step : clamped
    const target = Number(Math.max(ec.min, Math.min(ec.max, aligned)).toFixed(4))

    const appliedOk = await this.applyUvcControl('exposureCompensation', target)
    if (!appliedOk) {
      const actualRaw = readSetting(track, 'exposureCompensation')
      return {
        applied: false,
        failed: true,
        target,
        actual: typeof actualRaw === 'number' && Number.isFinite(actualRaw) ? actualRaw : null,
      }
    }

    await waitSettle(140)

    if (track.readyState !== 'live') {
      return { applied: false, failed: true, target, actual: null }
    }

    const actualRaw = readSetting(track, 'exposureCompensation')
    const actual =
      typeof actualRaw === 'number' && Number.isFinite(actualRaw) ? actualRaw : null
    const tolerance = Math.max(step > 0 ? step * 1.05 : 0, Math.abs(target) * 0.015, 1e-3)
    const verified = actual !== null && Math.abs(actual - target) <= tolerance
    return {
      applied: verified,
      failed: !verified,
      target,
      actual,
    }
  }

  /**
   * Runs a full AEB bracket, restoring the original exposure in `finally`
   * regardless of capture errors, and reports honest per-step results.
   */
  async captureAebBracket(
    evSteps: number[],
    capture: (ev: number, index: number) => Promise<void> | void,
  ): Promise<AebBracketResult> {
    const track = this.getVideoTrack()
    const ec = this.getCapabilities().exposureCompensation
    if (!track || track.readyState !== 'live' || !ec) {
      return { steps: [], restore: null, failed: true }
    }

    const originalEv = ec.value
    const steps: AebStepResult[] = []
    let restore: AebStepResult | null = null
    let thrown: unknown = null
    try {
      for (let i = 0; i < evSteps.length; i++) {
        const res = await this.captureAebStep(evSteps[i])
        steps.push(res)
        if (res.applied) {
          await capture(evSteps[i], i)
        }
      }
    } catch (err) {
      thrown = err
    } finally {
      restore = await this.captureAebStep(originalEv)
    }

    if (thrown) throw thrown
    const failed = steps.some((s) => s.failed) || Boolean(restore && restore.failed)
    return { steps, restore, failed }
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

  /**
   * Applies a UVC constrainable property and verifies via track.getSettings().
   * Advanced constraints are best-effort per spec and applyConstraints() can
   * resolve even when the driver ignored the value, so a read-back comparison
   * within tolerance is required; returns false when unverified/ignored.
   */
  async applyUvcControl(key: string, value: number | string): Promise<boolean> {
    const track = this.getVideoTrack()
    if (!track || track.readyState !== 'live') return false
    try {
      await track.applyConstraints({
        advanced: [{ [key]: value } as MediaTrackConstraintSet],
      })
    } catch {
      return false
    }

    const actual = readSetting(track, key)
    if (typeof value === 'number') {
      if (typeof actual !== 'number' || !Number.isFinite(actual)) return false
      let step = 0
      try {
        const caps = track.getCapabilities?.() as RawCap | undefined
        const cap = caps?.[key] as { step?: unknown } | undefined
        if (typeof cap?.step === 'number' && cap.step > 0) step = cap.step
      } catch {
        // Capabilities unavailable; fall back to relative tolerance
      }
      const tolerance = Math.max(step > 0 ? step * 1.05 : 0, Math.abs(value) * 0.015, 1e-3)
      return Math.abs(actual - value) <= tolerance
    }
    if (typeof value === 'string') {
      return typeof actual === 'string' && actual === value
    }
    return false
  }

  /**
   * Re-applies resolution on the live track and verifies the actual
   * track.getSettings() dimensions/frame rate match the requested preset.
   */
  async applyResolution(preset: ResolutionPreset): Promise<boolean> {
    const track = this.getVideoTrack()
    if (!track || track.readyState !== 'live') return false
    try {
      await track.applyConstraints({
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        frameRate: { ideal: preset.frameRate },
      })
    } catch {
      return false
    }
    try {
      const settings = track.getSettings()
      return resolutionMatchesSettings(settings, preset)
    } catch {
      return false
    }
  }
}
