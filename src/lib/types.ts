export type Mode = 'photo' | 'video'
export type Facing = 'user' | 'environment'
export type CaptureFormat = 'image/jpeg' | 'image/png' | 'image/webp'
export type AspectGuide = 'native' | '16:9' | '1.85:1' | '2.39:1' | '1.37:1' | '4:3' | '4:5' | '1:1' | '6x6'
export type GridMode = 'off' | 'thirds' | 'crosshair' | 'golden' | 'rangefinder'
export type StampMode = 'off' | 'date' | 'datetime' | 'timecode' | 'camcorder' | 'vhs' | 'filmframe' | 'cine'
export type AssistMode = 'off' | 'peaking' | 'zebras' | 'falsecolor'
export type ScopeMode = 'off' | 'histogram' | 'waveform' | 'parade'
export type CaptureMode = 'normal' | 'double' | 'nd-drag' | 'aeb'
export type DoubleBlend = 'screen' | 'add' | 'multiply'
export type FilmRateMode = 'preset' | '16' | '18' | '24' | 'timelapse'
export type AudioProfile = 'raw' | 'voice'
export type StampDateFormat = 'ymd' | 'dmy' | 'iso'
export type ViewfinderFit = 'fit' | 'cover'
export type RecorderState = 'idle' | 'starting' | 'recording' | 'stopping' | 'error'
export type StorageResult = { ok: true } | { ok: false; reason: string }

export const STAMP_LABELS: Record<StampMode, string> = {
  off: 'Off',
  date: 'Date',
  datetime: 'Date+',
  timecode: 'TC',
  camcorder: 'DV',
  vhs: 'VHS',
  filmframe: '35mm',
  cine: 'Cine',
}

export const GRADE_LABELS = {
  lutIntensity: 'Strength',
  exposure: 'Exposure',
  contrast: 'Contrast',
  shadows: 'Shadows',
  highlights: 'Highlights',
  saturation: 'Saturation',
  temperature: 'Warmth',
  tint: 'Tint',
  grain: 'Grain',
  grainSize: 'Grain size',
  halation: 'Halation',
  vignette: 'Vignette',
  gateWeave: 'Gate weave',
  vhsEffect: 'VHS FX',
} as const

export interface LutEntry {
  id: string
  name: string
  category: string
  size: number
  offset: number
  length: number
  /** True for monochrome/B&W film stocks so grain omits RGB chroma noise */
  isBw?: boolean
  /** Present only for user-imported .cube LUTs kept in memory */
  customRgb?: Uint8Array
}

export interface LutCatalogFile {
  version: number
  count: number
  luts: LutEntry[]
}

export interface GradeParams {
  lutId: string | null
  lutIntensity: number // 0..1.5 (1 = 100%)
  exposure: number // EV stops, -2..2
  contrast: number // -0.5..0.5
  shadows: number // -0.25..0.25
  highlights: number // -0.5..0.5
  saturation: number // -1..1
  temperature: number // -1..1 (warm positive, cool negative)
  tint: number // -1..1 (magenta positive, green negative)
  grain: number // 0..1
  grainSize: number // 0.5..3.0 (in px)
  halation: number // 0..1
  vignette: number // 0..1
  gateWeave?: number // 0..1 subtle analog film gate weave
  vhsEffect: boolean
}

export interface QualityParams {
  denoise: number // 0..1 temporal denoise strength
  sharpness: number // 0..1 CAS sharpness strength
  burstEnabled: boolean
  burstFrames: number // 4..12 frames for linear-light burst stacking
  captureFormat: CaptureFormat
  captureQuality: number // 0.5..1.0 (for jpeg/webp)
  mirrorPreview: boolean
  mirrorCapture: boolean
}

export interface ResolutionPreset {
  label: string
  width: number
  height: number
  frameRate: number
}

export interface NumericCapability {
  min: number
  max: number
  step: number
  value: number
}

export interface UvcCapabilities {
  zoom?: NumericCapability
  exposureCompensation?: NumericCapability
  exposureTime?: NumericCapability
  iso?: NumericCapability
  colorTemperature?: NumericCapability
  focusDistance?: NumericCapability
  brightness?: NumericCapability
  contrast?: NumericCapability
  saturation?: NumericCapability
  sharpness?: NumericCapability
  exposureMode?: { modes: string[]; value: string }
  whiteBalanceMode?: { modes: string[]; value: string }
  focusMode?: { modes: string[]; value: string }
  maxWidth?: number
  maxHeight?: number
  maxFrameRate?: number
}

export interface StreamStats {
  width: number
  height: number
  fps: number
  deviceLabel: string
  deviceId: string
}

export interface LensInfo {
  deviceId: string
  label: string
  shortLabel: string
  facing?: Facing
  zoomHint?: string
}

export interface RecipePayload {
  v: number
  name: string
  lutId: string | null
  grade: Partial<GradeParams>
  stampMode: StampMode
  stampDateFormat?: StampDateFormat
}

export interface FilmMeta {
  stock: string
  lutId: string | null
  ev: number
  /** Hardware/bracket exposure value at capture time, preserved across re-grades */
  captureEv?: number
  /** True when the saved original blob is a pre-LUT composite (double/ND/burst) */
  isComposite?: boolean
  stamp: StampMode
  width: number
  height: number
  capturedAt: string
  camera?: string
}

export const DEFAULT_GRADE: GradeParams = {
  lutId: null,
  lutIntensity: 1.0,
  exposure: 0,
  contrast: 0,
  shadows: 0,
  highlights: 0,
  saturation: 0,
  temperature: 0,
  tint: 0,
  grain: 0,
  grainSize: 1.25,
  halation: 0,
  vignette: 0,
  gateWeave: 0,
  vhsEffect: false,
}

export const DEFAULT_QUALITY: QualityParams = {
  denoise: 0.35,
  sharpness: 0.25,
  burstEnabled: false,
  burstFrames: 8,
  captureFormat: 'image/jpeg',
  captureQuality: 0.94,
  mirrorPreview: false,
  mirrorCapture: false,
}

export const RESOLUTION_PRESETS: ResolutionPreset[] = [
  { label: '4K · 30fps', width: 3840, height: 2160, frameRate: 30 },
  { label: '1080p · 60fps', width: 1920, height: 1080, frameRate: 60 },
  { label: '1080p · 30fps', width: 1920, height: 1080, frameRate: 30 },
  { label: '720p · 60fps', width: 1280, height: 720, frameRate: 60 },
  { label: '720p · 30fps', width: 1280, height: 720, frameRate: 30 },
]

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}
