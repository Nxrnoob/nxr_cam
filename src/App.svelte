<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte'
  import { AudioEngine } from './lib/audioEngine'
  import { CameraManager, type VideoLens } from './lib/cameraManager'
  import { injectJpegExif } from './lib/exifWriter'
  import {
    clearSaveFolder,
    isFolderSaveSupported,
    normalizeMediaMime,
    pickSaveFolder,
    saveBlobToActiveFolder,
    saveBlobToDisk,
    shareMediaFile,
  } from './lib/fileSave'
  import FilterSelector from './lib/FilterSelector.svelte'
  import GalleryView from './lib/GalleryView.svelte'
  import RangeSlider from './lib/RangeSlider.svelte'
  import {
    addGalleryItem,
    ensureRawUrl,
    galleryState,
    hydrateGallery,
    removeGalleryItem,
    type GalleryItem,
  } from './lib/gallery.svelte'
  import { haptic, playShutter, unlockAudio } from './lib/hapticsAudio'
  import {
    CATEGORY_LABELS,
    dedupeLutEntries,
    getCuratedMatches,
    getCustomLutEntries,
    isBwLut,
    loadLutCatalog,
    parseCubeLut,
    registerCustomLut,
  } from './lib/lutCatalog'
  import { scheduleThumbnailBatch } from './lib/lutThumbnails'
  import {
    buildRecipePayload,
    decodeRecipeHash,
    encodeRecipeHash,
    exportRecipeJson,
    parseRecipeJson,
    sanitizeGradeParams,
    sanitizeQualityParams,
  } from './lib/recipe'
  import { ScopeRenderer } from './lib/scopeRenderer'
  import { isEmissiveMode, StampRenderer } from './lib/stampRenderer'
  import { loadCustomLuts, requestPersistentStorage, saveCustomLut } from './lib/storage'
  import {
    DEFAULT_GRADE,
    DEFAULT_QUALITY,
    GRADE_LABELS,
    RESOLUTION_PRESETS,
    STAMP_LABELS,
    type AspectGuide,
    type AssistMode,
    type AudioProfile,
    type CaptureFormat,
    type CaptureMode,
    type DoubleBlend,
    type Facing,
    type FilmRateMode,
    type GradeParams,
    type GridMode,
    type LutEntry,
    type Mode,
    type RecorderState,
    type ResolutionPreset,
    type ScopeMode,
    type StampDateFormat,
    type StampMode,
    type StreamStats,
    type UvcCapabilities,
  } from './lib/types'
  import { VideoRecorderController } from './lib/videoRecorder'
  import {
    isWebCodecsRecordingSupported,
    WebCodecsRecorder,
    type RecorderTelemetry,
  } from './lib/webcodecsRecorder'
  import { OffscreenGradePipeline, WebGLPipeline } from './lib/webglPipeline'

  type BootState = 'loading' | 'ready' | 'blocked' | 'nocam' | 'error'
  type ToolsTab = 'film' | 'quality'
  type FlashMode = 'off' | 'white' | 'warm'
  type RecEngine = 'WC' | 'MR' | ''

  const SETTINGS_KEY = 'nxr-cam-settings-v3'
  const VIDEO_LIMITS = [15, 30, 60]
  const BURST_OPTIONS = [4, 6, 8, 12]
  const DIAL_TICKS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5]
  const STAMP_OPTIONS: Array<[StampMode, string]> = [
    ['off', STAMP_LABELS.off],
    ['date', STAMP_LABELS.date],
    ['datetime', STAMP_LABELS.datetime],
    ['timecode', STAMP_LABELS.timecode],
    ['camcorder', STAMP_LABELS.camcorder],
    ['vhs', STAMP_LABELS.vhs],
    ['filmframe', STAMP_LABELS.filmframe],
    ['cine', STAMP_LABELS.cine],
  ]
  const DATE_FORMAT_OPTIONS: Array<[StampDateFormat, string]> = [
    ['ymd', "'YY MM DD"],
    ['dmy', "DD MM 'YY"],
    ['iso', 'YYYY.MM.DD'],
  ]
  const ASPECT_OPTIONS: Array<[AspectGuide, string]> = [
    ['native', 'Native'],
    ['16:9', '16:9'],
    ['1.85:1', '1.85'],
    ['2.39:1', '2.39'],
    ['1.37:1', '1.37'],
    ['4:3', '4:3'],
    ['4:5', '4:5'],
    ['1:1', '1:1'],
    ['6x6', '6×6'],
  ]
  const ASPECT_RATIOS: Record<AspectGuide, number | null> = {
    native: null,
    '16:9': 16 / 9,
    '1.85:1': 1.85,
    '2.39:1': 2.39,
    '1.37:1': 1.37,
    '4:3': 4 / 3,
    '4:5': 4 / 5,
    '1:1': 1,
    '6x6': 1,
  }
  const GRID_OPTIONS: Array<[GridMode, string]> = [
    ['off', 'Off'],
    ['thirds', '3×3'],
    ['crosshair', 'Cross'],
    ['rangefinder', 'RF'],
  ]
  const ASSIST_OPTIONS: Array<[AssistMode, string]> = [
    ['off', 'Off'],
    ['peaking', 'Peak'],
    ['zebras', 'Zebra'],
    ['falsecolor', 'False'],
  ]
  const SCOPE_OPTIONS: Array<[ScopeMode, string]> = [
    ['off', 'Off'],
    ['histogram', 'Hist'],
    ['waveform', 'Wave'],
    ['parade', 'Parade'],
  ]
  const CAPTURE_MODE_OPTIONS: Array<[CaptureMode, string]> = [
    ['normal', 'Norm'],
    ['double', '2×Exp'],
    ['nd-drag', 'ND'],
    ['aeb', 'AEB'],
  ]
  const DOUBLE_BLEND_OPTIONS: Array<[DoubleBlend, string]> = [
    ['screen', 'Screen'],
    ['add', 'Add'],
    ['multiply', 'Mult'],
  ]
  const ND_DURATIONS = [0.5, 1, 2, 4, 8]
  const FILM_RATE_OPTIONS: Array<[FilmRateMode, string]> = [
    ['preset', 'Auto'],
    ['16', '16'],
    ['18', '18'],
    ['24', '24'],
    ['timelapse', 'TL'],
  ]
  const TIMELAPSE_INTERVALS = [0.5, 1, 2, 5, 10, 30, 60]

  const isMobile =
    typeof navigator !== 'undefined' &&
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)

  let mode: Mode = $state('photo')
  let facing: Facing = $state('user')
  let audioEnabled = $state(false)
  let audioProfile: AudioProfile = $state('raw')
  let windCut = $state(false)
  let audioLevel = $state(0)
  let audioPeak = $state(0)
  let audioClipped = $state(false)
  let audioRunning = $state(false)

  let soundEnabled = $state(false)
  let hapticsEnabled = $state(true)
  let maxVideoSeconds = $state(30)
  let selectedPresetIndex = $state(isMobile ? 4 : 2) // 720p@30 mobile, 1080p@30 desktop
  let currentDeviceId = $state('')
  let flashMode: FlashMode = $state('off')
  let flashScreenActive = $state(false)

  let grade: GradeParams = $state({ ...DEFAULT_GRADE })
  let quality = $state({
    ...DEFAULT_QUALITY,
    denoise: isMobile ? 0 : DEFAULT_QUALITY.denoise,
    sharpness: isMobile ? 0 : DEFAULT_QUALITY.sharpness,
  })
  let fitFrame = $state(true)
  let gridMode: GridMode = $state('off')
  let aspectGuide: AspectGuide = $state('native')
  let stampMode: StampMode = $state('off')
  let stampDateFormat: StampDateFormat = $state('ymd')
  let assistMode: AssistMode = $state('off')
  let scopeMode: ScopeMode = $state('off')
  let saveOriginal = $state(true)
  let autoReview = $state(false)
  let showTelemetry = $state(false)
  let filmAdvOpen = $state(false)
  let qualityProOpen = $state(false)

  // Film-rate & timelapse recording
  let filmRateMode: FilmRateMode = $state('preset')
  let timelapseIntervalSec = $state(2)

  // Creative capture modes
  let captureMode: CaptureMode = $state('normal')
  let doubleBlend: DoubleBlend = $state('screen')
  let doubleMix = $state(0.5)
  let doubleActive = $state(false)
  let ndDurationSec = $state(2)
  let ndActive = $state(false)
  let ndElapsed = $state(0)
  let isCapturingAeb = $state(false)

  // Horizon gyro level
  let horizonEnabled = $state(false)
  let horizonRoll = $state(0)

  let splitCompare = $state(false)
  let splitPos = $state(0.5)
  let draggingSplit = $state(false)
  let cubeDragActive = $state(false)
  let cubeDragDepth = 0

  // Unified zoom (hardware zoom on phones incl. 0.5x ultrawide when supported, digital fallback >= 1x)
  let zoomValue = $state(1)
  let pinchStartDist = 0
  let pinchStartZoom = 1

  // Both drawers CLOSED by default for a pure unobstructed viewfinder
  let toolsOpen = $state(false)
  let stocksOpen = $state(false)
  let toolsTab: ToolsTab = $state('film')

  let allLuts: LutEntry[] = $state([])
  let lutCategories: string[] = $state([])
  let selectedCategory = $state('Curated')
  let lutSearch = $state('')
  let favorites: string[] = $state([])
  let thumbUrls: Record<string, string> = $state({})

  let bootState: BootState = $state('loading')
  let message = $state('Starting camera')
  let note = $state('')
  let noteTimeout: number | undefined
  let srAnnouncement = $state('')
  let hasBootedCamera = false
  let saveFolderName: string | null = $state(null)
  const folderSaveAvailable = isFolderSaveSupported()
  let settingsSaveTimer: number | undefined
  let pendingSettingsJson: string | null = null
  let barrelLoud = $state(false)
  let barrelTimeout: number | undefined

  let reviewOpen = $state(false)
  let reviewItem: GalleryItem | null = $state(null)
  let reviewOverlayEl: HTMLDivElement | null = $state(null)
  let reviewRetakeBtn: HTMLButtonElement | null = $state(null)
  let reviewPrevFocus: HTMLElement | null = null
  let wasReviewOpen = false
  let galleryOpen = $state(false)
  let shutterFlash = $state(false)
  let isCapturingBurst = $state(false)
  let isCapturingPhoto = $state(false)
  let isFinishingNd = $state(false)

  // Recording state machine + live telemetry
  let recState: RecorderState = $state('idle')
  let isRecording = $state(false)
  let recordingSeconds = $state(0)
  let recordingStartedAtMs = 0
  let activeRecEngine: RecEngine = $state('')
  let recCodecLabel = $state('')
  let recDropped = $state(0)
  let recEncodedFps = $state(0)
  let webglSupported = $state(true)
  let liveFps = $state(0)
  let cameraEpoch = 0
  let lastPinchFeedbackMs = 0
  let offscreenRegrader: OffscreenGradePipeline | null = null
  const regradeStamper = new StampRenderer()

  let videoInputs: MediaDeviceInfo[] = $state([])
  let videoLenses: VideoLens[] = $state([])
  let streamStats: StreamStats = $state({
    width: 0,
    height: 0,
    fps: 0,
    deviceLabel: 'Camera',
    deviceId: '',
  })
  let uvcCaps: UvcCapabilities = $state({})
  let fullscreenActive = $state(false)

  let shellW = $state(0)
  let shellH = $state(0)

  const camera = new CameraManager()
  const audioEngine = new AudioEngine()
  const recorder = new VideoRecorderController()
  const scopeRenderer = new ScopeRenderer()
  const stamper = new StampRenderer()
  let webcodecsRec: WebCodecsRecorder | null = null
  let wcFrameLoopActive = false
  let wcRvfcId: number | null = null
  let wcRafId: number | null = null
  let wcVideoEl: (HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: () => void) => number
    cancelVideoFrameCallback?: (id: number) => void
  }) | null = null

  let stampTimer: number | undefined
  let scopeRafId: number | null = null
  let lastScopeDrawMs = 0
  let vuTimer: number | undefined
  let ndTimer: number | undefined
  let ndAutoStop: number | undefined
  let ndStartedAt = 0

  // $state.raw so Svelte 5 effects always re-run when WebGL pipeline mounts/unmounts
  let pipeline: WebGLPipeline | null = $state.raw(null)
  let videoEl: HTMLVideoElement | null = $state(null)
  let canvasEl: HTMLCanvasElement | null = $state(null)
  let scopeCanvasEl: HTMLCanvasElement | null = $state(null)
  let shellEl: HTMLDivElement | null = $state(null)
  let fileInputEl: HTMLInputElement | null = $state(null)
  let recipeInputEl: HTMLInputElement | null = $state(null)
  let searchEl: HTMLInputElement | null = $state(null)
  let recordingInterval: number | undefined
  let autoStopTimeout: number | undefined
  let cancelThumbs: (() => void) | null = null
  let wheelCooldown = 0
  let wakeLock: WakeLockSentinel | null = null
  let pendingRecipePayload: ReturnType<typeof decodeRecipeHash> = null

  const galleryCount = $derived(galleryState.items.length)
  const latestCapture = $derived(galleryState.items[0] ?? null)

  const activeLutEntry = $derived(
    grade.lutId ? allLuts.find((l) => l.id === grade.lutId) ?? null : null
  )

  const visibleLuts = $derived.by(() => {
    const q = lutSearch.trim().toLowerCase()
    let pool: LutEntry[]
    if (selectedCategory === 'Curated') {
      pool = q ? allLuts : getCuratedMatches(allLuts)
    } else if (selectedCategory === 'Favorites') {
      pool = allLuts.filter((l) => favorites.includes(l.id))
    } else if (selectedCategory === 'All') {
      pool = allLuts
    } else {
      pool = allLuts.filter((l) => l.category === selectedCategory)
    }
    if (!q) return pool
    return pool.filter(
      (l) => l.name.toLowerCase().includes(q) || l.category.toLowerCase().includes(q)
    )
  })

  const categoryTabs = $derived([
    'Curated',
    'Favorites',
    ...lutCategories.filter((c) => c !== 'Custom'),
    ...(allLuts.some((l) => l.category === 'Custom') ? ['Custom'] : []),
    'All',
  ])

  const aspectFrameRect = $derived.by(() => {
    const target = ASPECT_RATIOS[aspectGuide]
    if (!target || shellW <= 0 || shellH <= 0) return null
    const vp = shellW / shellH
    let w = shellW
    let h = shellH
    if (vp > target) {
      w = Math.round(shellH * target)
      h = shellH
    } else {
      w = shellW
      h = Math.round(shellW / target)
    }
    return { w, h }
  })

  const isHorizonLevel = $derived(Math.abs(horizonRoll) < 0.5)
  const aebSupported = $derived(Boolean(uvcCaps.exposureCompensation))
  const shutterBusy = $derived.by(() => {
    const rs: RecorderState = recState
    return (
      isCapturingBurst ||
      isCapturingAeb ||
      isCapturingPhoto ||
      isFinishingNd ||
      rs === 'starting' ||
      rs === 'stopping'
    )
  })
  const recBusy = $derived.by(() => {
    const rs: RecorderState = recState
    return isRecording || rs === 'starting' || rs === 'stopping'
  })
  const transientCaptureArmed = $derived(doubleActive || ndActive || isCapturingAeb || isCapturingBurst)
  const modeKanji = $derived.by(() => {
    const m: Mode = mode
    return isRecording ? '録画' : m === 'video' ? '動画' : '静止'
  })
  const modeAriaLabel = $derived.by(() => {
    const m: Mode = mode
    return isRecording ? 'Recording video' : m === 'video' ? 'Video standby' : 'Still photo mode'
  })

  function activePreset(): ResolutionPreset {
    return RESOLUTION_PRESETS[selectedPresetIndex] ?? RESOLUTION_PRESETS[2]
  }

  function announce(text: string) {
    srAnnouncement = ''
    requestAnimationFrame(() => {
      srAnnouncement = text
    })
  }

  function setNote(text: string, timeout = 1800) {
    note = text
    window.clearTimeout(noteTimeout)
    noteTimeout = window.setTimeout(() => {
      note = ''
    }, timeout)
  }

  function pingBarrel() {
    barrelLoud = true
    window.clearTimeout(barrelTimeout)
    barrelTimeout = window.setTimeout(() => {
      barrelLoud = false
    }, 1500)
  }

  function applyRecipe(payload: NonNullable<ReturnType<typeof decodeRecipeHash>>) {
    const g = payload.grade
    const nextLutId = payload.lutId ?? g.lutId ?? null
    const lutExists = !nextLutId || allLuts.some((l) => l.id === nextLutId)
    grade = sanitizeGradeParams({
      ...DEFAULT_GRADE,
      ...g,
      lutId: lutExists ? nextLutId : null,
    })
    stampMode = payload.stampMode
    if (payload.stampDateFormat) stampDateFormat = payload.stampDateFormat
    if (!lutExists) {
      setNote(`Loaded "${payload.name}" (missing custom LUT)`, 3000)
      announce(`Loaded recipe ${payload.name}, custom LUT missing`)
    } else {
      setNote(`Loaded recipe: ${payload.name}`, 2400)
      announce(`Loaded recipe ${payload.name}`)
    }
    pingBarrel()
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY)
      if (!raw) return
      const p = JSON.parse(raw)
      if (p.mode === 'photo' || p.mode === 'video') mode = p.mode
      if (p.facing === 'user' || p.facing === 'environment') facing = p.facing
      if (typeof p.audioEnabled === 'boolean') audioEnabled = p.audioEnabled
      if (p.audioProfile === 'raw' || p.audioProfile === 'voice') audioProfile = p.audioProfile
      if (typeof p.windCut === 'boolean') windCut = p.windCut
      if (typeof p.soundEnabled === 'boolean') soundEnabled = p.soundEnabled
      if (typeof p.hapticsEnabled === 'boolean') hapticsEnabled = p.hapticsEnabled
      if (typeof p.fitFrame === 'boolean') fitFrame = p.fitFrame
      if (typeof p.saveOriginal === 'boolean') saveOriginal = p.saveOriginal
      else if (typeof p.saveNegative === 'boolean') saveOriginal = p.saveNegative
      if (typeof p.autoReview === 'boolean') autoReview = p.autoReview
      if (typeof p.showTelemetry === 'boolean') showTelemetry = p.showTelemetry
      if (STAMP_OPTIONS.some(([v]) => v === p.stampMode)) {
        stampMode = p.stampMode as StampMode
      }
      if (DATE_FORMAT_OPTIONS.some(([v]) => v === p.stampDateFormat)) {
        stampDateFormat = p.stampDateFormat as StampDateFormat
      }
      if (ASPECT_OPTIONS.some(([v]) => v === p.aspectGuide)) {
        aspectGuide = p.aspectGuide as AspectGuide
      }
      if (GRID_OPTIONS.some(([v]) => v === p.gridMode)) {
        gridMode = p.gridMode as GridMode
      }
      if (ASSIST_OPTIONS.some(([v]) => v === p.assistMode)) {
        assistMode = p.assistMode as AssistMode
      }
      if (SCOPE_OPTIONS.some(([v]) => v === p.scopeMode)) {
        scopeMode = p.scopeMode as ScopeMode
      }
      if (FILM_RATE_OPTIONS.some(([v]) => v === p.filmRateMode)) {
        filmRateMode = p.filmRateMode as FilmRateMode
      }
      if (TIMELAPSE_INTERVALS.includes(p.timelapseIntervalSec)) {
        timelapseIntervalSec = p.timelapseIntervalSec
      }
      if (CAPTURE_MODE_OPTIONS.some(([v]) => v === p.captureMode)) {
        captureMode = p.captureMode as CaptureMode
      }
      if (DOUBLE_BLEND_OPTIONS.some(([v]) => v === p.doubleBlend)) {
        doubleBlend = p.doubleBlend as DoubleBlend
      }
      if (typeof p.doubleMix === 'number' && Number.isFinite(p.doubleMix)) {
        doubleMix = Math.max(0, Math.min(1, p.doubleMix))
      }
      if (ND_DURATIONS.includes(p.ndDurationSec)) {
        ndDurationSec = p.ndDurationSec
      }
      if (p.flashMode === 'off' || p.flashMode === 'white' || p.flashMode === 'warm') {
        flashMode = p.flashMode
      }
      if (VIDEO_LIMITS.includes(p.maxVideoSeconds)) maxVideoSeconds = p.maxVideoSeconds
      if (
        typeof p.selectedPresetIndex === 'number' &&
        RESOLUTION_PRESETS[p.selectedPresetIndex]
      ) {
        selectedPresetIndex = p.selectedPresetIndex
      }
      if (typeof p.currentDeviceId === 'string') currentDeviceId = p.currentDeviceId
      if (Array.isArray(p.favorites)) {
        favorites = p.favorites.filter((x: unknown): x is string => typeof x === 'string')
      }
      if (p.quality && typeof p.quality === 'object') {
        quality = sanitizeQualityParams(p.quality)
      }
      if (p.grade && typeof p.grade === 'object') {
        grade = sanitizeGradeParams(p.grade)
      }
    } catch {
      // ignore corrupted storage
    }
  }

  function flushSettingsSave() {
    if (pendingSettingsJson === null) return
    try {
      localStorage.setItem(SETTINGS_KEY, pendingSettingsJson)
    } catch {
      // ignore
    }
    pendingSettingsJson = null
  }

  $effect(() => {
    const serialized = JSON.stringify({
      mode,
      facing,
      audioEnabled,
      audioProfile,
      windCut,
      soundEnabled,
      hapticsEnabled,
      fitFrame,
      saveOriginal,
      autoReview,
      showTelemetry,
      stampMode,
      stampDateFormat,
      aspectGuide,
      gridMode,
      assistMode,
      scopeMode,
      filmRateMode,
      timelapseIntervalSec,
      captureMode,
      doubleBlend,
      doubleMix,
      ndDurationSec,
      flashMode,
      maxVideoSeconds,
      selectedPresetIndex,
      currentDeviceId,
      favorites,
      quality: $state.snapshot(quality),
      grade: $state.snapshot(grade),
    })
    pendingSettingsJson = serialized
    window.clearTimeout(settingsSaveTimer)
    settingsSaveTimer = window.setTimeout(() => {
      flushSettingsSave()
      settingsSaveTimer = undefined
    }, 250)
  })

  // Read ALL reactive deps BEFORE the null guard so Svelte 5 always tracks them
  $effect(() => {
    const snapGrade = $state.snapshot(grade)
    const snapQuality = $state.snapshot(quality)
    const cmp = splitCompare
    const pos = splitPos
    const p = pipeline
    if (!p) return
    p.setState(snapGrade, snapQuality, { enabled: cmp, pos })
  })

  $effect(() => {
    const lut = activeLutEntry
    const p = pipeline
    if (!p) return
    p.setLut(lut)
  })

  $effect(() => {
    const m = assistMode
    const p = pipeline
    if (!p) return
    p.setAssistMode(m)
  })

  $effect(() => {
    const b = doubleBlend
    const mix = doubleMix
    const p = pipeline
    if (!p) return
    p.setDoubleBlend(b, mix)
  })

  // Reset transient capture states when switching away from double / nd-drag OR switching photo/video mode
  $effect(() => {
    if ((captureMode !== 'double' || mode !== 'photo') && doubleActive) {
      pipeline?.clearDoubleRef()
      doubleActive = false
    }
    if ((captureMode !== 'nd-drag' || mode !== 'photo') && ndActive) {
      cancelNdDragUi()
    }
  })

  const zoomMin = $derived(uvcCaps.zoom ? uvcCaps.zoom.min : 1)
  const zoomMax = $derived(uvcCaps.zoom ? uvcCaps.zoom.max : 4)
  const zoomPresets = $derived.by(() => {
    const list: number[] = []
    if (zoomMin < 0.95) list.push(Number(Math.max(0.5, zoomMin).toFixed(1)))
    list.push(1)
    if (zoomMax >= 2) list.push(2)
    return list
  })

  let zoomInFlight = false
  let pendingHardwareZoom: number | null = null

  async function flushHardwareZoom() {
    if (zoomInFlight || pendingHardwareZoom === null) return
    zoomInFlight = true
    try {
      while (pendingHardwareZoom !== null) {
        const target = pendingHardwareZoom
        pendingHardwareZoom = null
        await camera.applyUvcControl('zoom', target)
      }
    } finally {
      zoomInFlight = false
    }
  }

  async function setZoom(nextRaw: number) {
    const clamped = Math.max(zoomMin, Math.min(zoomMax, Number(nextRaw.toFixed(2))))
    zoomValue = clamped
    if (uvcCaps.zoom) {
      pendingHardwareZoom = clamped
      pipeline?.setDigitalZoom(1)
      void flushHardwareZoom()
    } else {
      pipeline?.setDigitalZoom(Math.max(1, clamped))
    }
    const now = performance.now()
    if (now - lastPinchFeedbackMs >= 160) {
      lastPinchFeedbackMs = now
      haptic('tick', hapticsEnabled)
      announce(`Zoom ${clamped === Math.round(clamped) ? clamped : clamped.toFixed(1)}x`)
    }
  }

  function touchDist(a: Touch, b: Touch): number {
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
  }

  function handleTouchStart(e: TouchEvent) {
    if (e.touches.length !== 2) return
    e.preventDefault()
    pinchStartDist = touchDist(e.touches[0], e.touches[1])
    pinchStartZoom = zoomValue
  }

  function handleTouchMove(e: TouchEvent) {
    if (e.touches.length !== 2 || pinchStartDist <= 0) return
    e.preventDefault()
    const scale = touchDist(e.touches[0], e.touches[1]) / pinchStartDist
    void setZoom(pinchStartZoom * scale)
  }

  function handleTouchEnd(e: TouchEvent) {
    if (e.touches.length < 2) pinchStartDist = 0
  }

  function syncStamp(overrideNow?: Date) {
    const p = pipeline
    if (!p) return
    const recSec = isRecording && recordingStartedAtMs > 0
      ? Math.max(0, (performance.now() - recordingStartedAtMs) / 1000)
      : recordingSeconds
    const changed = stamper.render({
      mode: stampMode,
      width: streamStats.width || 1280,
      height: streamStats.height || 720,
      isRecording,
      recordingSeconds: recSec,
      frameCount: galleryCount,
      stockName: activeLutEntry?.name,
      fps: streamStats.fps || activePreset().frameRate,
      isBw: isBwLut(activeLutEntry),
      dateFormat: stampDateFormat,
      now: overrideNow ?? new Date(),
    })
    if (changed) {
      p.uploadStamp(stamper.getCanvas(), stampMode !== 'off', isEmissiveMode(stampMode))
    }
  }

  $effect(() => {
    void stampMode
    void stampDateFormat
    void isRecording
    void recordingSeconds
    void galleryCount
    void activeLutEntry
    void streamStats.width
    void streamStats.height
    void streamStats.fps
    void selectedPresetIndex
    void pipeline
    syncStamp()
  })

  // Tick stamp refresh smoothly (~12Hz during active timecode/DV/VHS recording, 1Hz otherwise)
  $effect(() => {
    const activeStamp = stampMode !== 'off'
    const ready = bootState === 'ready'
    const needsFrames =
      isRecording &&
      (stampMode === 'timecode' || stampMode === 'camcorder' || stampMode === 'vhs')
    if (!ready || !activeStamp) {
      window.clearInterval(stampTimer)
      stampTimer = undefined
      return
    }
    stampTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') syncStamp()
    }, needsFrames ? 83 : 1000)
    return () => {
      window.clearInterval(stampTimer)
      stampTimer = undefined
    }
  })

  // Live scopes sampled cleanly via renderForScope (assist-free, split-free, flat-open)
  $effect(() => {
    const sMode = scopeMode
    const ready = bootState === 'ready'
    const p = pipeline
    const pausedForTurbo = isRecording && isMobile
    if (scopeRafId !== null) {
      cancelAnimationFrame(scopeRafId)
      scopeRafId = null
    }
    if (!ready || !p || sMode === 'off' || pausedForTurbo) return

    const drawScopeSample = (now: number) => {
      if (
        document.visibilityState === 'visible' &&
        videoEl &&
        canvasEl &&
        scopeCanvasEl &&
        !isCapturingPhoto &&
        !isCapturingBurst &&
        !isCapturingAeb
      ) {
        if (now - lastScopeDrawMs >= 100) {
          lastScopeDrawMs = now
          p.renderForScope(videoEl, (srcCanvas) => {
            if (scopeCanvasEl) scopeRenderer.render(srcCanvas, scopeCanvasEl, sMode)
          })
        }
      }
      scopeRafId = requestAnimationFrame(drawScopeSample)
    }

    lastScopeDrawMs = 0
    scopeRafId = requestAnimationFrame(drawScopeSample)

    return () => {
      if (scopeRafId !== null) {
        cancelAnimationFrame(scopeRafId)
        scopeRafId = null
      }
    }
  })

  // Live VU metering (~12Hz) when AudioEngine is active
  $effect(() => {
    const active = audioEnabled && audioRunning
    window.clearInterval(vuTimer)
    vuTimer = undefined
    if (!active) {
      audioLevel = 0
      audioPeak = 0
      audioClipped = false
      return
    }
    vuTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      const levels = audioEngine.getLevels()
      audioLevel = Math.min(1, levels.rms * 2.4)
      audioPeak = Math.min(1, levels.peak)
      audioClipped = levels.clipped
    }, 83)
    return () => {
      window.clearInterval(vuTimer)
      vuTimer = undefined
    }
  })

  // Keep AudioEngine wind-cut synced live
  $effect(() => {
    const wc = windCut
    if (audioEngine.isRunning()) {
      audioEngine.setWindCut(wc)
    }
  })

  // Manage focus entry, restore, and Tab trap for review overlay dialog
  $effect(() => {
    const isOpen = reviewOpen && reviewItem !== null
    if (isOpen && !wasReviewOpen) {
      reviewPrevFocus =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      void tick().then(() => reviewRetakeBtn?.focus())
    } else if (!isOpen && wasReviewOpen) {
      if (reviewPrevFocus && reviewPrevFocus.isConnected) {
        reviewPrevFocus.focus()
      }
      reviewPrevFocus = null
    }
    wasReviewOpen = isOpen
  })

  // Keep WebGL pipeline aware of recording state so mobile switches to single-pass turbo mode
  $effect(() => {
    const rec = isRecording
    const p = pipeline
    if (!p) return
    p.setRecordingMode(rec, isMobile)
  })

  function stopThumbJob() {
    if (cancelThumbs) {
      cancelThumbs()
      cancelThumbs = null
    }
  }

  // Non-blocking async thumbnail generation (reads existing IDs untracked so batches never restart the effect!)
  $effect(() => {
    const open = stocksOpen
    const ready = bootState === 'ready'
    const list = visibleLuts
    const mirror = quality.mirrorPreview
    const v = videoEl
    const blocked = galleryOpen || reviewOpen

    if (!open || !ready || !v || blocked) {
      stopThumbJob()
      return
    }

    const existingIds = new Set(untrack(() => Object.keys(thumbUrls)))
    stopThumbJob()
    cancelThumbs = scheduleThumbnailBatch({
      video: v,
      mirror,
      luts: list,
      existingIds,
      delayMs: 180,
      onBatch: (chunk) => {
        thumbUrls = { ...thumbUrls, ...chunk }
      },
    })

    return () => stopThumbJob()
  })

  function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-')
  }

  function filenameFor(kind: Mode, mime: string, suffix = '') {
    const ext = mime.includes('png')
      ? 'png'
      : mime.includes('webp')
        ? 'webp'
        : mime.includes('mp4')
          ? 'mp4'
          : mime.includes('webm')
            ? 'webm'
            : kind === 'photo'
              ? 'jpg'
              : 'webm'
    const tag = activeLutEntry ? `-${activeLutEntry.id}` : ''
    const suf = suffix ? `-${suffix}` : ''
    return `${kind}${tag}${suf}-${timestamp()}.${ext}`
  }

  function destroyPipeline() {
    if (pipeline) {
      pipeline.destroy()
      pipeline = null
    }
  }

  function mountPipeline() {
    if (!canvasEl || !videoEl) return
    destroyPipeline()

    pipeline = new WebGLPipeline(
      canvasEl,
      $state.snapshot(grade),
      $state.snapshot(quality),
      (fps) => {
        liveFps = fps
      }
    )
    webglSupported = pipeline.isSupported()
    if (webglSupported) {
      // Force stamp redraw/re-upload after camera switch / pipeline remount
      stamper.resetKey()
      pipeline.setSplitCompare(splitCompare, splitPos)
      pipeline.setLut(activeLutEntry)
      pipeline.setAssistMode(assistMode)
      pipeline.setDoubleBlend(doubleBlend, doubleMix)
      pipeline.setDigitalZoom(uvcCaps.zoom ? 1 : zoomValue)
      pipeline.triggerOpenAnimation()
      hasBootedCamera = true
      pipeline.startRenderLoop(videoEl)
      syncStamp()
    }
  }

  async function ensureAudioStarted(profile = audioProfile): Promise<MediaStreamTrack | null> {
    const track = await audioEngine.start(profile, windCut)
    await audioEngine.resume()
    audioRunning = audioEngine.isRunning()
    return track
  }

  async function startCamera(preserveDevice = true) {
    const myEpoch = ++cameraEpoch
    destroyPipeline()
    doubleActive = false
    cancelNdDragUi()
    bootState = 'loading'
    message = 'Starting camera'

    camera.setOnTrackEnded(() => {
      if (myEpoch !== cameraEpoch) return
      if (recBusy) void stopRecording()
      setNote('Camera disconnected — reconnecting', 2600)
      if (document.visibilityState === 'visible') {
        void startCamera(true)
      }
    })

    try {
      const stream = await camera.startVideo({
        deviceId: preserveDevice && currentDeviceId ? currentDeviceId : undefined,
        facing,
        preset: activePreset(),
      })

      if (myEpoch !== cameraEpoch) {
        for (const t of stream.getTracks()) t.stop()
        return
      }

      videoInputs = await camera.listVideoDevices()
      videoLenses = await camera.listVideoLenses()
      if (myEpoch !== cameraEpoch) return
      if (videoInputs.length === 0) {
        camera.stopVideo()
        bootState = 'nocam'
        message = 'No camera detected'
        return
      }

      streamStats = camera.getStreamStats()
      if (streamStats.deviceId) currentDeviceId = streamStats.deviceId
      uvcCaps = camera.getCapabilities()
      zoomValue = uvcCaps.zoom?.value ?? 1

      bootState = 'ready'
      reviewOpen = false
      await tick()

      if (videoEl) {
        // Explicitly set DOM properties too so iOS Safari / Android Chrome never hold autoplay
        videoEl.muted = true
        videoEl.defaultMuted = true
        videoEl.playsInline = true
        videoEl.srcObject = stream
        const tryPlay = () => {
          if (!videoEl || !videoEl.srcObject) return
          void videoEl.play().catch(() => {})
        }
        videoEl.onloadedmetadata = tryPlay
        videoEl.oncanplay = tryPlay
        try {
          await videoEl.play()
        } catch {
          // Will auto-retry on loadedmetadata/canplay or first pointerdown
        }
        streamStats = camera.getStreamStats()
        uvcCaps = camera.getCapabilities()
      }

      if (canvasEl && videoEl) {
        mountPipeline()
      }

      // Start mic non-blocking AFTER camera feed is live so AudioContext / mic prompt never stalls boot
      if (audioEnabled) {
        void ensureAudioStarted(audioProfile).catch(() => {
          audioEnabled = false
          audioRunning = false
        })
      }

      void requestWakeLock()
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        bootState = 'blocked'
        message = 'Camera permission denied'
        return
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        bootState = 'nocam'
        message = 'No camera found'
        return
      }
      bootState = 'error'
      message = 'Could not start camera'
    }
  }

  async function selectLens(lens: VideoLens) {
    if (recBusy || transientCaptureArmed) {
      setNote(recBusy ? 'Stop recording first' : 'Finish active capture first')
      return
    }
    if (lens.deviceId === currentDeviceId) return
    currentDeviceId = lens.deviceId
    haptic('tap', hapticsEnabled)
    await startCamera(true)
    if (bootState === 'ready') {
      setNote(lens.shortLabel)
      announce(`Switched to ${lens.label}`)
    }
  }

  async function switchCamera() {
    if (bootState !== 'ready') return
    if (recBusy || transientCaptureArmed) {
      setNote(recBusy ? 'Stop recording first' : 'Finish active capture first')
      return
    }
    haptic('tap', hapticsEnabled)
    if (videoInputs.length > 1) {
      const idx = videoInputs.findIndex((d) => d.deviceId === currentDeviceId)
      currentDeviceId = videoInputs[(idx + 1) % videoInputs.length]?.deviceId ?? ''
      await startCamera(true)
    } else {
      facing = facing === 'user' ? 'environment' : 'user'
      currentDeviceId = ''
      await startCamera(false)
    }
    if (bootState === 'ready') {
      const label =
        streamStats.deviceLabel || (facing === 'user' ? 'Front camera' : 'Rear camera')
      setNote(label)
      announce(`Switched to ${label}`)
    }
  }

  async function changeResolution(index: number) {
    if (recBusy || transientCaptureArmed) {
      setNote(recBusy ? 'Stop recording first' : 'Finish active capture first')
      return
    }
    selectedPresetIndex = index
    if (bootState !== 'ready') return
    const target = activePreset()
    const ok = await camera.applyResolution(target)
    if (ok) {
      await tick()
      streamStats = camera.getStreamStats()
      uvcCaps = camera.getCapabilities()
      pipeline?.resetHistory()
      setNote(`${streamStats.width}×${streamStats.height}`)
    } else {
      await startCamera(true)
    }
  }

  async function toggleAudio() {
    if (isRecording) {
      setNote('Stop recording first')
      return
    }
    unlockAudio()
    audioEnabled = !audioEnabled
    if (!audioEnabled) {
      audioEngine.stop()
      camera.stopAudio()
      audioRunning = false
      announce('Microphone off')
      return
    }
    try {
      await ensureAudioStarted(audioProfile)
      announce('Microphone on')
    } catch {
      audioEnabled = false
      audioRunning = false
      setNote('Mic denied')
    }
  }

  async function setAudioProfile(next: AudioProfile) {
    if (isRecording) {
      setNote('Stop recording first')
      return
    }
    if (audioProfile === next) return
    audioProfile = next
    if (audioEnabled) {
      try {
        await ensureAudioStarted(next)
        setNote(next === 'raw' ? 'Mic: Raw cinema' : 'Mic: Voice DSP')
      } catch {
        audioEnabled = false
        audioRunning = false
        setNote('Mic restart failed')
      }
    }
  }

  async function applyUvc(key: string, value: number | string) {
    const ok = await camera.applyUvcControl(key, value)
    if (ok) uvcCaps = camera.getCapabilities()
  }

  function cycleModeCap(key: string, cap?: { modes: string[]; value: string }) {
    if (!cap || cap.modes.length < 2) return
    const nextIdx = (cap.modes.indexOf(cap.value) + 1) % cap.modes.length
    void applyUvc(key, cap.modes[nextIdx])
  }

  function cycleFlash() {
    flashMode = flashMode === 'off' ? 'white' : flashMode === 'white' ? 'warm' : 'off'
    haptic('tap', hapticsEnabled)
    setNote(
      flashMode === 'off' ? 'Flash off' : flashMode === 'white' ? 'Flash white' : 'Flash warm'
    )
  }

  function cycleGrid() {
    const idx = GRID_OPTIONS.findIndex(([v]) => v === gridMode)
    gridMode = GRID_OPTIONS[(idx + 1) % GRID_OPTIONS.length][0]
    haptic('tick', hapticsEnabled)
  }

  function handleDeviceOrientation(e: DeviceOrientationEvent) {
    const rad = Math.PI / 180
    const beta = (e.beta ?? 0) * rad
    const gamma = (e.gamma ?? 0) * rad
    // Upright-safe horizon roll projection (avoids gamma blow-up when phone is held vertically)
    let rollRad = Math.atan2(Math.cos(beta) * Math.sin(gamma), Math.sin(beta))
    const angle = window.screen?.orientation?.angle ?? 0
    if (angle === 90) rollRad -= Math.PI / 2
    else if (angle === -90 || angle === 270) rollRad += Math.PI / 2
    else if (angle === 180) rollRad += Math.PI
    // Normalize to [-90, 90] and clamp to [-45, 45]
    let rollDeg = ((rollRad * 180) / Math.PI) % 360
    if (rollDeg > 180) rollDeg -= 360
    if (rollDeg < -180) rollDeg += 360
    if (Math.abs(rollDeg) > 90) rollDeg = rollDeg > 0 ? 180 - rollDeg : -180 - rollDeg
    horizonRoll = Math.max(-45, Math.min(45, rollDeg))
  }

  async function toggleHorizon() {
    if (horizonEnabled) {
      horizonEnabled = false
      window.removeEventListener('deviceorientation', handleDeviceOrientation)
      horizonRoll = 0
      return
    }
    if (typeof DeviceOrientationEvent === 'undefined') {
      setNote('Gyro unavailable')
      return
    }
    const maybeReq = (
      DeviceOrientationEvent as unknown as {
        requestPermission?: () => Promise<'granted' | 'denied'>
      }
    ).requestPermission
    if (typeof maybeReq === 'function') {
      try {
        const res = await maybeReq()
        if (res !== 'granted') {
          setNote('Motion permission denied')
          return
        }
      } catch {
        setNote('Gyro blocked')
        return
      }
    }
    horizonEnabled = true
    window.addEventListener('deviceorientation', handleDeviceOrientation)
    haptic('tap', hapticsEnabled)
    setNote('Horizon level on')
  }

  function triggerCaptureFeedback(kind: 'photo' | 'video-start' | 'video-stop' = 'photo') {
    unlockAudio()
    if (kind === 'photo') {
      shutterFlash = false
      window.setTimeout(() => {
        shutterFlash = true
        window.setTimeout(() => (shutterFlash = false), 220)
      }, 0)
      playShutter('photo', soundEnabled)
      haptic('shutter', hapticsEnabled)
    } else if (kind === 'video-start') {
      playShutter('video-start', soundEnabled)
      haptic('record', hapticsEnabled)
    } else {
      playShutter('video-stop', soundEnabled)
      haptic('tap', hapticsEnabled)
    }
  }

  async function autoWriteIfFolderPicked(blob: Blob, filename: string): Promise<string | null> {
    if (!saveFolderName) return null
    const res = await saveBlobToActiveFolder(blob, filename)
    if (res.ok) return res.folderName
    setNote(`Folder write failed: ${res.reason}`, 2600)
    return null
  }

  async function finalizeAndSavePhoto(
    blob: Blob,
    width: number,
    height: number,
    opts?: {
      rawBlob?: Blob
      ev?: number
      captureEv?: number
      isComposite?: boolean
      burstFrames?: number
      suffix?: string
      openReview?: boolean
    }
  ): Promise<GalleryItem> {
    let outBlob = blob
    const capturedAtIso = new Date().toISOString()
    const mime = normalizeMediaMime(blob.type || quality.captureFormat, 'image/jpeg')
    if (mime === 'image/jpeg') {
      try {
        outBlob = await injectJpegExif(blob, {
          stock: activeLutEntry?.name ?? 'Raw',
          lutId: activeLutEntry?.id ?? null,
          ev: opts?.captureEv ?? opts?.ev ?? grade.exposure,
          stamp: stampMode,
          width,
          height,
          capturedAt: capturedAtIso,
          camera: streamStats.deviceLabel || undefined,
        })
      } catch {
        outBlob = blob
      }
    }

    const fname = filenameFor('photo', mime, opts?.suffix)
    const item = addGalleryItem('photo', outBlob, fname, mime, {
      lutName: activeLutEntry?.name ?? 'Raw',
      lutId: activeLutEntry?.id ?? null,
      width,
      height,
      burstFrames: opts?.burstFrames && opts.burstFrames > 1 ? opts.burstFrames : undefined,
      rawBlob: opts?.rawBlob,
      gradeSnapshot: $state.snapshot(grade),
      stampMode,
      stampDateFormat,
      ev: opts?.ev ?? grade.exposure,
      captureEv: opts?.captureEv,
      isComposite: opts?.isComposite,
      deviceLabel: streamStats.deviceLabel || undefined,
    })

    if (saveFolderName) {
      const folder = await autoWriteIfFolderPicked(outBlob, fname)
      if (folder) setNote(`Saved to ${folder}`, 1800)
    }

    if (opts?.openReview === true || (opts?.openReview === undefined && autoReview)) {
      reviewItem = item
      reviewOpen = true
    }
    return item
  }

  function clearNdTimers() {
    window.clearInterval(ndTimer)
    window.clearTimeout(ndAutoStop)
    ndTimer = undefined
    ndAutoStop = undefined
  }

  function cancelNdDragUi() {
    clearNdTimers()
    if (ndActive) {
      pipeline?.cancelNdDrag()
      ndActive = false
    }
    ndElapsed = 0
  }

  async function finishNdDragCapture() {
    if (!pipeline || !ndActive || isFinishingNd) return
    isFinishingNd = true
    clearNdTimers()
    try {
      const res = await pipeline.captureWithOriginal(videoEl!, {
        mode: 'nd-drag',
        captureOriginal: saveOriginal,
        format: quality.captureFormat,
        quality: quality.captureQuality,
      })
      ndActive = false
      ndElapsed = 0
      if (!res) return
      triggerCaptureFeedback('photo')
      await finalizeAndSavePhoto(res.print, res.width, res.height, {
        rawBlob: res.original,
        isComposite: res.isComposite,
        suffix: `nd${ndDurationSec}s`,
      })
      if (!saveFolderName) setNote(`ND ${ndDurationSec}s saved`)
    } finally {
      isFinishingNd = false
    }
  }

  function startNdDragCapture() {
    if (!pipeline || !webglSupported) {
      setNote('ND requires WebGL2')
      return
    }
    ndStartedAt = performance.now()
    ndElapsed = 0
    ndActive = true
    pipeline.beginNdDrag()
    playShutter('video-start', soundEnabled)
    haptic('tap', hapticsEnabled)
    ndTimer = window.setInterval(() => {
      ndElapsed = (performance.now() - ndStartedAt) / 1000
    }, 50)
    ndAutoStop = window.setTimeout(() => {
      void finishNdDragCapture()
    }, ndDurationSec * 1000)
  }

  async function captureAebBracket() {
    if (!aebSupported || !videoEl || isCapturingAeb) {
      setNote('AE N/A on this camera')
      return
    }
    isCapturingAeb = true
    const originalEv = uvcCaps.exposureCompensation?.value ?? 0
    const steps = [-2, 0, 2]
    let lastItem: GalleryItem | null = null
    let appliedCount = 0
    try {
      const bracketRes = await camera.captureAebBracket(steps, async (ev) => {
        appliedCount += 1
        if (webglSupported && pipeline) {
          const res = await pipeline.captureWithOriginal(videoEl!, {
            mode: 'normal',
            captureOriginal: saveOriginal,
            format: quality.captureFormat,
            quality: quality.captureQuality,
          })
          if (res) {
            triggerCaptureFeedback('photo')
            lastItem = await finalizeAndSavePhoto(res.print, res.width, res.height, {
              rawBlob: res.original,
              ev: grade.exposure,
              captureEv: ev,
              suffix: `aeb${ev > 0 ? `+${ev}` : ev}`,
              openReview: false,
            })
          }
        }
      })
      const verifiedCount = bracketRes.steps.filter((s) => s.applied).length
      if (verifiedCount === 0 || appliedCount === 0) {
        setNote('AEB failed — camera ignored exposure bias', 2800)
      } else if (lastItem) {
        if (autoReview) {
          reviewItem = lastItem
          reviewOpen = true
        }
        setNote(
          bracketRes.failed
            ? `AEB ${verifiedCount}/3 saved (partial)`
            : 'AEB 3f saved (-2/0/+2)',
          2400
        )
      }
      void originalEv
    } finally {
      uvcCaps = camera.getCapabilities()
      isCapturingAeb = false
    }
  }

  async function capturePhoto() {
    if (bootState !== 'ready' || !videoEl || shutterBusy) return
    unlockAudio()

    // Optical double-exposure workflow
    if (captureMode === 'double' && webglSupported && pipeline) {
      if (!doubleActive || !pipeline.isDoubleActive()) {
        const ok = pipeline.captureDoubleRef()
        if (ok) {
          doubleActive = true
          playShutter('lever', soundEnabled)
          haptic('shutter', hapticsEnabled)
          setNote('EXP 1/2 locked — shoot 2nd frame')
        } else {
          doubleActive = false
          setNote('Could not capture ref')
        }
        return
      }
      isCapturingPhoto = true
      try {
        const res = await pipeline.captureWithOriginal(videoEl, {
          mode: 'double',
          captureOriginal: saveOriginal,
          format: quality.captureFormat,
          quality: quality.captureQuality,
        })
        pipeline.clearDoubleRef()
        doubleActive = false
        if (!res) return
        triggerCaptureFeedback('photo')
        await finalizeAndSavePhoto(res.print, res.width, res.height, {
          rawBlob: res.original,
          isComposite: res.isComposite,
          suffix: '2x',
        })
        if (!saveFolderName) setNote('Double exposure saved')
      } finally {
        isCapturingPhoto = false
      }
      return
    }

    // Live ND shutter-drag workflow
    if (captureMode === 'nd-drag') {
      if (ndActive) await finishNdDragCapture()
      else startNdDragCapture()
      return
    }

    // 3-step Auto-Exposure Bracket workflow
    if (captureMode === 'aeb') {
      await captureAebBracket()
      return
    }

    isCapturingPhoto = true
    const useScreenFlash = flashMode !== 'off'
    if (useScreenFlash) {
      flashScreenActive = true
      await new Promise((r) => window.setTimeout(r, 320))
    }

    let blob: Blob | null = null
    let rawBlob: Blob | undefined
    let isComposite = false
    let width = videoEl.videoWidth
    let height = videoEl.videoHeight
    let frames = 1

    try {
      if (webglSupported && pipeline) {
        if (quality.burstEnabled) {
          isCapturingBurst = true
          try {
            const res = await pipeline.captureWithOriginal(videoEl, {
              mode: 'burst',
              burstFrames: quality.burstFrames,
              captureOriginal: saveOriginal,
              format: quality.captureFormat,
              quality: quality.captureQuality,
            })
            if (res) {
              blob = res.print
              rawBlob = res.original
              isComposite = res.isComposite
              width = res.width
              height = res.height
              frames = res.frames
            }
          } finally {
            isCapturingBurst = false
          }
        } else {
          const res = await pipeline.captureWithOriginal(videoEl, {
            mode: 'normal',
            captureOriginal: saveOriginal,
            format: quality.captureFormat,
            quality: quality.captureQuality,
          })
          if (res) {
            blob = res.print
            rawBlob = res.original
            isComposite = res.isComposite
            width = res.width
            height = res.height
          }
        }
      } else if (width && height) {
        const offscreen = document.createElement('canvas')
        offscreen.width = width
        offscreen.height = height
        const ctx = offscreen.getContext('2d')
        if (!ctx) return
        if (quality.mirrorCapture) {
          ctx.translate(width, 0)
          ctx.scale(-1, 1)
        }
        ctx.drawImage(videoEl, 0, 0, width, height)
        blob = await new Promise((resolve) =>
          offscreen.toBlob(
            (b) => resolve(b),
            quality.captureFormat,
            quality.captureFormat === 'image/png' ? undefined : quality.captureQuality
          )
        )
      }
    } finally {
      if (useScreenFlash) flashScreenActive = false
      isCapturingPhoto = false
    }

    if (!blob) return
    triggerCaptureFeedback('photo')
    await finalizeAndSavePhoto(blob, width, height, {
      rawBlob,
      isComposite,
      burstFrames: frames,
    })
    if (frames > 1 && !saveFolderName) setNote(`${frames}f stack`)
  }

  function clearDoubleExposure() {
    pipeline?.clearDoubleRef()
    doubleActive = false
    haptic('tap', hapticsEnabled)
    setNote('EXP cleared')
  }

  function clearRecordingTimers() {
    window.clearInterval(recordingInterval)
    window.clearTimeout(autoStopTimeout)
    recordingInterval = undefined
    autoStopTimeout = undefined
  }

  function stopWcFrameLoop() {
    wcFrameLoopActive = false
    if (wcRafId !== null) {
      cancelAnimationFrame(wcRafId)
      wcRafId = null
    }
    if (
      wcRvfcId !== null &&
      wcVideoEl &&
      typeof wcVideoEl.cancelVideoFrameCallback === 'function'
    ) {
      wcVideoEl.cancelVideoFrameCallback(wcRvfcId)
      wcRvfcId = null
    }
    wcVideoEl = null
  }

  function startWcFrameLoop(video: HTMLVideoElement, rec: WebCodecsRecorder) {
    stopWcFrameLoop()
    wcFrameLoopActive = true
    wcVideoEl = video as typeof wcVideoEl

    const schedule = () => {
      if (!wcFrameLoopActive || !wcVideoEl || !canvasEl || !rec.isRecording()) return
      if (typeof wcVideoEl.requestVideoFrameCallback === 'function') {
        wcRvfcId = wcVideoEl.requestVideoFrameCallback(() => {
          if (!wcFrameLoopActive || !canvasEl || !rec.isRecording()) return
          rec.submitFrame(canvasEl)
          schedule()
        })
      } else {
        wcRafId = requestAnimationFrame(() => {
          if (!wcFrameLoopActive || !canvasEl || !rec.isRecording()) return
          rec.submitFrame(canvasEl)
          schedule()
        })
      }
    }

    // Force one clean recording-mode render (assists/split/glass OFF) BEFORE submitting frame 0!
    if (pipeline && canvasEl) {
      pipeline.renderFrame(video, true, { allowSplit: false, allowAssist: false, flatOpen: true })
      rec.submitFrame(canvasEl)
    }
    schedule()
  }

  function beginRecordingUi(engine: RecEngine, codecLabel: string) {
    recState = 'recording'
    isRecording = true
    activeRecEngine = engine
    recCodecLabel = codecLabel
    recDropped = 0
    recEncodedFps = 0
    recordingSeconds = 0
    recordingStartedAtMs = performance.now()
    reviewOpen = false
    galleryOpen = false
    pipeline?.setRecordingMode(true, isMobile)
    triggerCaptureFeedback('video-start')
    announce('Recording started')
    recordingInterval = window.setInterval(() => (recordingSeconds += 1), 1000)
    // Timelapse caps wall clock generously based on interval (up to 10 min) so 60s interval gets real frames
    const limitMs =
      filmRateMode === 'timelapse'
        ? Math.min(600_000, Math.max(maxVideoSeconds * 1000, maxVideoSeconds * timelapseIntervalSec * 1000))
        : maxVideoSeconds * 1000
    autoStopTimeout = window.setTimeout(() => void stopRecording(), limitMs)
  }

  function abortRecordingUi(reason: string) {
    stopWcFrameLoop()
    clearRecordingTimers()
    isRecording = false
    recState = 'idle'
    activeRecEngine = ''
    recordingStartedAtMs = 0
    pipeline?.setRecordingMode(false, isMobile)
    triggerCaptureFeedback('video-stop')
    setNote(reason, 3000)
    announce(reason)
  }

  function startMediaRecorderFallback(
    recWidth: number,
    recHeight: number,
    fps: number,
    audioTrack: MediaStreamTrack | null
  ): boolean {
    if (!canvasEl) return false
    const ok = recorder.start({
      canvas: canvasEl,
      audioTrack,
      fps,
      width: recWidth,
      height: recHeight,
      directVideoTrack: null, // One truthful canvas path — never raw-track bypass
      quality: quality.captureQuality,
      onStop: (result) => {
        clearRecordingTimers()
        isRecording = false
        recState = 'idle'
        activeRecEngine = ''
        recordingStartedAtMs = 0
        pipeline?.setRecordingMode(false, isMobile)
        triggerCaptureFeedback('video-stop')
        announce('Recording stopped')
        if (!result) return
        const cleanMime = normalizeMediaMime(result.mime, 'video/mp4')
        const fname = filenameFor('video', cleanMime)
        const item = addGalleryItem('video', result.blob, fname, cleanMime, {
          lutName: activeLutEntry?.name ?? 'Raw',
          lutId: activeLutEntry?.id ?? null,
          width: recWidth,
          height: recHeight,
          stampMode,
          stampDateFormat,
          deviceLabel: streamStats.deviceLabel || undefined,
        })
        if (saveFolderName) void autoWriteIfFolderPicked(result.blob, fname)
        if (autoReview) {
          reviewItem = item
          reviewOpen = true
        }
        setNote(
          cleanMime === 'video/mp4'
            ? 'Saved MP4 (H.264)'
            : 'Saved WebM — WhatsApp unsupported',
          2600
        )
      },
    })
    if (ok) {
      beginRecordingUi('MR', recorder.getMimeType().includes('mp4') ? 'MP4' : 'WebM')
    } else {
      recState = 'idle'
    }
    return ok
  }

  async function startRecording() {
    if (bootState !== 'ready' || !canvasEl || !videoEl || recBusy) return
    unlockAudio()
    recState = 'starting'

    // If user enabled mic, make sure AudioEngine is actually started & running before recording
    const wantsAudio = audioEnabled && filmRateMode !== 'timelapse'
    let audioTrack: MediaStreamTrack | null = null
    if (wantsAudio) {
      try {
        if (!audioEngine.isRunning()) {
          audioTrack = await ensureAudioStarted(audioProfile)
        } else {
          await audioEngine.resume()
          audioTrack = audioEngine.getProcessedTrack() ?? audioEngine.getRawTrack()
        }
      } catch {
        audioTrack = null
      }
      if (!audioTrack || !audioEngine.isRunning()) {
        setNote('Mic unavailable — recording muted', 2600)
        audioRunning = false
        audioTrack = null
      }
    }

    const fps = streamStats.fps || activePreset().frameRate
    const recWidth = canvasEl.width || streamStats.width
    const recHeight = canvasEl.height || streamStats.height
    const cadenceFps =
      filmRateMode === '16' || filmRateMode === '18' || filmRateMode === '24'
        ? Number(filmRateMode)
        : undefined
    const intervalSec = filmRateMode === 'timelapse' ? timelapseIntervalSec : undefined
    const targetFps = cadenceFps ?? fps

    // One truthful canvas path: WebCodecs H.264/AAC MP4 first (probe reused!)
    try {
      const probe = await isWebCodecsRecordingSupported(recWidth, recHeight, targetFps)
      if (probe.supported) {
        const wc = new WebCodecsRecorder()
        let errorHandled = false
        const started = await wc.start({
          canvas: canvasEl,
          width: recWidth,
          height: recHeight,
          fps: targetFps,
          audioTrack,
          cadenceFps,
          intervalSec,
          isMobile,
          probe,
          onStats: (stats: RecorderTelemetry) => {
            recDropped = stats.droppedFrames
            if (stats.elapsedSec > 0.25) {
              recEncodedFps = Math.round(stats.encodedFrames / stats.elapsedSec)
            }
          },
          onWarning: (err) => {
            setNote(err.message || 'Recorder warning', 2600)
          },
          onError: () => {
            if (errorHandled) return
            errorHandled = true
            if (webcodecsRec === wc) webcodecsRec = null
            abortRecordingUi('Recorder crashed — stopped')
          },
        })

        // If mic was active and WebCodecs cannot encode audio (older Safari), fall back to canvas MediaRecorder
        if (wantsAudio && audioTrack && !started.hasAudio) {
          await wc.cancel()
        } else {
          webcodecsRec = wc
          const shortCodec =
            started.codec.split('.')[0]?.toUpperCase() || started.extension.toUpperCase()
          beginRecordingUi('WC', shortCodec)
          startWcFrameLoop(videoEl, wc)
          return
        }
      }
    } catch {
      if (webcodecsRec) {
        await webcodecsRec.cancel().catch(() => {})
        webcodecsRec = null
      }
    }

    // Same-canvas MediaRecorder fallback (never bypasses LUT/stamps/mirroring)
    if (cadenceFps) {
      setNote(`Fallback recorder uses sensor ${fps}fps`, 2400)
    }
    if (!startMediaRecorderFallback(recWidth, recHeight, fps, audioTrack)) {
      recState = 'idle'
      setNote('Recording unavailable')
    }
  }

  async function stopRecording() {
    if (!isRecording || recState === 'stopping') return
    recState = 'stopping'
    if (webcodecsRec) {
      const wc = webcodecsRec
      webcodecsRec = null
      stopWcFrameLoop()
      clearRecordingTimers()
      const codecLabel = recCodecLabel
      const dims = wc.getDimensions()
      try {
        const blob = await wc.stop()
        const stats = wc.getTelemetry()
        isRecording = false
        recState = 'idle'
        activeRecEngine = ''
        recordingStartedAtMs = 0
        pipeline?.setRecordingMode(false, isMobile)
        triggerCaptureFeedback('video-stop')
        announce('Recording stopped')
        const rawMime =
          blob.type || (codecLabel === 'VP09' || codecLabel === 'VP8' ? 'video/webm' : 'video/mp4')
        const mime = normalizeMediaMime(rawMime, 'video/mp4')
        const fname = filenameFor('video', mime)
        const item = addGalleryItem('video', blob, fname, mime, {
          lutName: activeLutEntry?.name ?? 'Raw',
          lutId: activeLutEntry?.id ?? null,
          width: dims.width,
          height: dims.height,
          stampMode,
          stampDateFormat,
          deviceLabel: streamStats.deviceLabel || undefined,
        })
        if (saveFolderName) void autoWriteIfFolderPicked(blob, fname)
        if (autoReview) {
          reviewItem = item
          reviewOpen = true
        }
        const dropMsg = stats.droppedFrames > 0 ? ` · ${stats.droppedFrames} drop` : ''
        const compatNote =
          codecLabel.startsWith('AVC')
            ? 'MP4 H.264'
            : codecLabel.startsWith('HVC')
              ? 'HEVC (may not share)'
              : mime === 'video/webm'
                ? 'WebM (share limited)'
                : codecLabel
        setNote(`Saved ${compatNote}${dropMsg}`, 2600)
      } catch {
        isRecording = false
        recState = 'idle'
        activeRecEngine = ''
        recordingStartedAtMs = 0
        pipeline?.setRecordingMode(false, isMobile)
        setNote('Save failed')
      }
      return
    }
    recorder.stop()
  }

  function runPrimaryAction() {
    if (mode === 'photo') void capturePhoto()
    else if (isRecording) void stopRecording()
    else void startRecording()
  }

  function toggleFavorite(id: string) {
    favorites = favorites.includes(id) ? favorites.filter((f) => f !== id) : [id, ...favorites]
    haptic('tap', hapticsEnabled)
  }

  function cycleLut(dir: 1 | -1) {
    const list = visibleLuts
    if (list.length === 0) return
    if (!grade.lutId) {
      grade.lutId = dir === 1 ? list[0].id : list[list.length - 1].id
    } else {
      const idx = list.findIndex((l) => l.id === grade.lutId)
      if (idx === -1) {
        grade.lutId = list[0].id
      } else {
        const next = idx + dir
        grade.lutId = next < 0 || next >= list.length ? null : list[next].id
      }
    }
    playShutter('detent', soundEnabled)
    haptic('tick', hapticsEnabled)
    pingBarrel()
  }

  function handleBarrelWheel(e: WheelEvent) {
    if (toolsOpen || stocksOpen || galleryOpen || reviewOpen) return
    const now = performance.now()
    if (now - wheelCooldown < 90) return
    wheelCooldown = now
    cycleLut(e.deltaY > 0 ? 1 : -1)
  }

  function resetGrade() {
    grade = { ...DEFAULT_GRADE, lutId: grade.lutId }
    setNote('Grade reset')
  }

  function autoAllUvc() {
    if (uvcCaps.exposureMode?.modes.includes('continuous'))
      void applyUvc('exposureMode', 'continuous')
    if (uvcCaps.whiteBalanceMode?.modes.includes('continuous'))
      void applyUvc('whiteBalanceMode', 'continuous')
    if (uvcCaps.focusMode?.modes.includes('continuous')) void applyUvc('focusMode', 'continuous')
    setNote('Sensor auto')
  }

  async function importCubeFile(file: File) {
    const entry = parseCubeLut(await file.text(), file.name.replace(/\.cube$/i, ''))
    if (!entry) {
      setNote('Invalid .cube')
      return
    }
    allLuts = dedupeLutEntries([entry, ...allLuts])
    if (!lutCategories.includes('Custom')) lutCategories = ['Custom', ...lutCategories]
    selectedCategory = 'Custom'
    grade.lutId = entry.id
    if (entry.customRgb) {
      const res = await saveCustomLut({
        id: entry.id,
        name: entry.name,
        category: entry.category,
        size: entry.size,
        rgb: entry.customRgb,
        createdAt: Date.now(),
      })
      if (!res.ok) setNote(`LUT save failed: ${res.reason}`, 2400)
    }
    setNote(`Imported: ${entry.name}`, 2200)
    pingBarrel()
  }

  async function handleCubeUpload(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    if (!file) return
    try {
      await importCubeFile(file)
    } finally {
      input.value = ''
    }
  }

  function handleViewfinderDragEnter(e: DragEvent) {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    cubeDragDepth += 1
    cubeDragActive = true
  }

  function handleViewfinderDragOver(e: DragEvent) {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }

  function handleViewfinderDragLeave(e: DragEvent) {
    if (!e.dataTransfer?.types?.includes('Files')) return
    cubeDragDepth = Math.max(0, cubeDragDepth - 1)
    if (cubeDragDepth === 0) cubeDragActive = false
  }

  async function handleViewfinderDrop(e: DragEvent) {
    e.preventDefault()
    cubeDragDepth = 0
    cubeDragActive = false
    const file = e.dataTransfer?.files?.[0]
    if (!file) return
    if (file.name.toLowerCase().endsWith('.cube')) {
      await importCubeFile(file)
    } else if (file.name.toLowerCase().endsWith('.json')) {
      const parsed = parseRecipeJson(await file.text())
      if (parsed) applyRecipe(parsed)
      else setNote('Invalid recipe JSON')
    } else {
      setNote('Drop a .cube LUT')
    }
  }

  async function copyRecipeLink() {
    const recipeName = activeLutEntry?.name ?? 'Custom Grade'
    const hash = encodeRecipeHash(
      recipeName,
      grade.lutId,
      $state.snapshot(grade),
      stampMode,
      stampDateFormat
    )
    const url = `${location.origin}${location.pathname}${location.search}${hash}`
    try {
      await navigator.clipboard.writeText(url)
      setNote('Recipe link copied')
    } catch {
      try {
        const ta = document.createElement('textarea')
        ta.value = url
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.append(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
        setNote('Recipe link copied')
      } catch {
        location.hash = hash
        setNote('Recipe set in URL')
      }
    }
    haptic('tap', hapticsEnabled)
  }

  function handleExportRecipeJson() {
    const payload = buildRecipePayload(
      activeLutEntry?.name ?? 'Custom Grade',
      grade.lutId,
      $state.snapshot(grade),
      stampMode,
      stampDateFormat
    )
    exportRecipeJson(payload)
    setNote('Exported recipe JSON')
    haptic('tap', hapticsEnabled)
  }

  async function handleImportRecipeJson(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    if (!file) return
    try {
      const parsed = parseRecipeJson(await file.text())
      if (!parsed) {
        setNote('Invalid recipe JSON')
        return
      }
      applyRecipe(parsed)
    } finally {
      input.value = ''
    }
  }

  function getOffscreenRegrader(): OffscreenGradePipeline {
    if (!offscreenRegrader) offscreenRegrader = new OffscreenGradePipeline()
    return offscreenRegrader
  }

  async function loadImageForRegrade(rawUrl: string): Promise<HTMLImageElement | null> {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.src = rawUrl
    try {
      await new Promise<void>((resolve, reject) => {
        if (img.complete && img.naturalWidth > 0) {
          resolve()
          return
        }
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('Original load failed'))
      })
      return img
    } catch {
      return null
    }
  }

  // Live offscreen darkroom preview (never resizes or mutates the live camera canvas)
  async function handlePreviewRegrade(
    item: GalleryItem,
    draftGrade: GradeParams,
    draftStamp: StampMode
  ): Promise<string | null> {
    const rawUrl = ensureRawUrl(item)
    if (!rawUrl) return null
    const img = await loadImageForRegrade(rawUrl)
    if (!img) return null
    const targetLut = draftGrade.lutId
      ? allLuts.find((l) => l.id === draftGrade.lutId) ?? null
      : null
    const maxEdge = 960
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight))
    const pw = Math.max(1, Math.round(img.naturalWidth * scale))
    const ph = Math.max(1, Math.round(img.naturalHeight * scale))
    regradeStamper.resetKey()
    regradeStamper.render({
      mode: draftStamp,
      width: pw,
      height: ph,
      isRecording: false,
      recordingSeconds: 0,
      frameCount: galleryCount,
      stockName: targetLut?.name ?? item.lutName,
      fps: streamStats.fps || activePreset().frameRate,
      isBw: isBwLut(targetLut),
      dateFormat: item.stampDateFormat ?? stampDateFormat,
      now: new Date(item.timestamp),
    })
    const res = await getOffscreenRegrader().render(img, draftGrade, {
      lut: targetLut,
      stampCanvas: draftStamp !== 'off' ? regradeStamper.getCanvas() : null,
      stampEmissive: isEmissiveMode(draftStamp),
      maxEdge,
      format: 'image/jpeg',
      quality: 0.86,
    })
    return res ? URL.createObjectURL(res.blob) : null
  }

  // Non-destructive darkroom re-grade contract with GalleryView.svelte (isolated offscreen pipeline + EXIF + original timestamp)
  async function handleRegrade(
    item: GalleryItem,
    opts: {
      grade: GradeParams
      stampMode: StampMode
      stampDateFormat: StampDateFormat
      lutName: string
    }
  ): Promise<{ blob: Blob; width: number; height: number } | null> {
    if (recBusy) {
      setNote('Stop recording before re-grading')
      return null
    }
    const rawUrl = ensureRawUrl(item)
    if (!rawUrl) return null
    const img = await loadImageForRegrade(rawUrl)
    if (!img) return null

    const targetLut = opts.grade.lutId
      ? allLuts.find((l) => l.id === opts.grade.lutId) ?? null
      : null
    const capturedAtDate = new Date(item.timestamp)

    regradeStamper.resetKey()
    regradeStamper.render({
      mode: opts.stampMode,
      width: img.naturalWidth,
      height: img.naturalHeight,
      isRecording: false,
      recordingSeconds: 0,
      frameCount: galleryCount,
      stockName: targetLut?.name ?? opts.lutName,
      fps: streamStats.fps || activePreset().frameRate,
      isBw: isBwLut(targetLut),
      dateFormat: opts.stampDateFormat,
      now: capturedAtDate,
    })

    const savedQuality = $state.snapshot(quality)
    const rendered = await getOffscreenRegrader().render(img, opts.grade, {
      lut: targetLut,
      stampCanvas: opts.stampMode !== 'off' ? regradeStamper.getCanvas() : null,
      stampEmissive: isEmissiveMode(opts.stampMode),
      format: savedQuality.captureFormat,
      quality: savedQuality.captureQuality,
    })
    if (!rendered) return null

    let outBlob = rendered.blob
    const outMime = normalizeMediaMime(outBlob.type || savedQuality.captureFormat, 'image/jpeg')
    if (outMime === 'image/jpeg') {
      try {
        outBlob = await injectJpegExif(outBlob, {
          stock: targetLut?.name ?? opts.lutName,
          lutId: targetLut?.id ?? null,
          ev: item.captureEv ?? opts.grade.exposure,
          stamp: opts.stampMode,
          width: rendered.width,
          height: rendered.height,
          capturedAt: capturedAtDate.toISOString(),
          camera: item.deviceLabel || undefined,
        })
      } catch {
        // leave un-EXIFed if injection fails
      }
    }
    return { blob: outBlob, width: rendered.width, height: rendered.height }
  }

  async function downloadCapture(item: GalleryItem | null) {
    if (!item) return
    const outcome = await saveBlobToDisk(item.blob, item.filename, item.url)
    if (outcome === 'folder') {
      setNote(`Saved to ${saveFolderName ?? 'folder'}`, 1800)
    } else if (outcome === 'download') {
      setNote('Downloaded', 1600)
    } else if (outcome === 'error') {
      setNote('Save failed', 2000)
    }
  }

  async function shareCapture(item: GalleryItem | null) {
    if (!item) return
    const outcome = await shareMediaFile(item.blob, item.filename, item.mime)
    if (outcome === 'unsupported') {
      setNote('Sharing unavailable — use Download', 2200)
    } else if (outcome === 'failed') {
      setNote('Share failed', 2200)
    }
  }

  async function retakeReviewItem() {
    const target = reviewItem
    reviewOpen = false
    reviewItem = null
    if (!target) return
    const res = await removeGalleryItem(target.id)
    if (!res.ok) setNote(`Delete failed: ${res.reason}`, 2400)
    else setNote('Discarded shot', 1400)
  }

  async function chooseSaveFolder() {
    const picked = await pickSaveFolder()
    if (picked) {
      saveFolderName = picked
      setNote(`Auto-saving captures to ${picked}`, 2400)
    }
  }

  function resetSaveFolder() {
    clearSaveFolder()
    saveFolderName = null
    setNote('Folder save cleared', 1600)
  }

  async function toggleFullscreen() {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen()
      else await document.exitFullscreen()
    } catch {
      setNote('Fullscreen blocked')
    }
  }

  function updateSplitFromPointer(clientX: number) {
    if (!shellEl) return
    const rect = shellEl.getBoundingClientRect()
    splitPos = Math.max(0.05, Math.min(0.95, (clientX - rect.left) / (rect.width || 1)))
  }

  function onSplitDown(e: PointerEvent) {
    draggingSplit = true
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    updateSplitFromPointer(e.clientX)
  }

  function onSplitMove(e: PointerEvent) {
    if (!draggingSplit) return
    updateSplitFromPointer(e.clientX)
  }

  function onSplitUp(e: PointerEvent) {
    if (!draggingSplit) return
    draggingSplit = false
    ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
  }

  function onSplitKeydown(e: KeyboardEvent) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      splitPos = Math.max(0.05, Number((splitPos - 0.05).toFixed(2)))
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      splitPos = Math.min(0.95, Number((splitPos + 0.05).toFixed(2)))
    } else if (e.key === 'Home') {
      e.preventDefault()
      e.stopPropagation()
      splitPos = 0.05
    } else if (e.key === 'End') {
      e.preventDefault()
      e.stopPropagation()
      splitPos = 0.95
    }
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || wakeLock) return
    try {
      wakeLock = await navigator.wakeLock.request('screen')
      wakeLock.addEventListener('release', () => (wakeLock = null))
    } catch {
      // ignore
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      stocksOpen = true
      toolsOpen = false
      window.setTimeout(() => searchEl?.focus(), 40)
      return
    }
    if (event.key === 'Escape') {
      if (reviewOpen) reviewOpen = false
      else if (stocksOpen) stocksOpen = false
      else if (toolsOpen) toolsOpen = false
      return
    }
    if (reviewOpen && event.key === 'Tab' && reviewOverlayEl) {
      const focusables = Array.from(
        reviewOverlayEl.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], video[controls], [tabindex]:not([tabindex="-1"])'
        )
      )
      if (focusables.length > 0) {
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
      return
    }
    if (event.defaultPrevented || bootState !== 'ready' || galleryOpen || reviewOpen) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (
      target &&
      (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName) ||
        target.getAttribute('role') === 'slider' ||
        target.closest('[role="slider"]'))
    ) {
      return
    }

    if (event.code === 'Space') {
      event.preventDefault()
      runPrimaryAction()
    } else if (event.key.toLowerCase() === 'v') {
      if (recBusy) return
      event.preventDefault()
      mode = mode === 'photo' ? 'video' : 'photo'
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      cycleLut(1)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      cycleLut(-1)
    } else if (event.key === '\\') {
      splitCompare = !splitCompare
    } else if (event.key.toLowerCase() === 'm') {
      quality.mirrorPreview = !quality.mirrorPreview
    } else if (event.key.toLowerCase() === 'g') {
      cycleGrid()
    } else if (event.key.toLowerCase() === 'l') {
      cycleFlash()
    } else if (event.key.toLowerCase() === 'i') {
      toolsOpen = !toolsOpen
      if (toolsOpen) stocksOpen = false
    } else if (event.key.toLowerCase() === 's') {
      stocksOpen = !stocksOpen
      if (stocksOpen) toolsOpen = false
    } else if (event.key.toLowerCase() === 'f') {
      void toggleFullscreen()
    } else if (event.key.toLowerCase() === 'r') {
      resetGrade()
    } else if (event.key === '/') {
      event.preventDefault()
      stocksOpen = true
      toolsOpen = false
      window.setTimeout(() => searchEl?.focus(), 40)
    }
  }

  function formatTimer(total: number) {
    return `${Math.floor(total / 60).toString().padStart(2, '0')}:${(total % 60).toString().padStart(2, '0')}`
  }

  $effect(() => {
    if (mode === 'photo' && isRecording) void stopRecording()
  })

  function handleFirstGesture() {
    unlockAudio()
    void audioEngine.resume()
    if (videoEl && videoEl.srcObject && videoEl.paused) {
      void videoEl.play().catch(() => {})
    }
  }

  onMount(async () => {
    window.addEventListener('pointerdown', handleFirstGesture, { passive: true })
    window.addEventListener('keydown', handleFirstGesture, { passive: true })
    loadSettings()
    void hydrateGallery()
    void requestPersistentStorage()

    // Check URL hash for a shared film recipe (applied once LUT catalog loads)
    pendingRecipePayload = decodeRecipeHash(location.hash)

    // Load custom LUTs independently so a failed catalog fetch doesn't hide user imports
    const customTask = loadCustomLuts()
      .then((storedCustom) => {
        for (const rec of storedCustom) registerCustomLut(rec)
        return getCustomLutEntries()
      })
      .catch(() => [] as LutEntry[])

    const lutTask = Promise.all([
      loadLutCatalog().catch(() => null),
      customTask,
    ]).then(([cat, customEntries]) => {
      if (!cat) {
        if (customEntries.length > 0) {
          allLuts = dedupeLutEntries(customEntries)
          lutCategories = ['Custom']
        }
        setNote('LUT pack failed — tap reload to retry', 2800)
        return
      }
      allLuts = dedupeLutEntries([...customEntries, ...cat.entries])
      lutCategories =
        customEntries.length > 0 && !cat.categories.includes('Custom')
          ? ['Custom', ...cat.categories]
          : cat.categories
      if (pendingRecipePayload) {
        applyRecipe(pendingRecipePayload)
        pendingRecipePayload = null
      }
    })

    await startCamera(true)
    await lutTask
    fullscreenActive = Boolean(document.fullscreenElement)
  })

  onDestroy(() => {
    window.removeEventListener('pointerdown', handleFirstGesture)
    window.removeEventListener('keydown', handleFirstGesture)
    stopThumbJob()
    stopWcFrameLoop()
    window.clearInterval(stampTimer)
    if (scopeRafId !== null) {
      cancelAnimationFrame(scopeRafId)
      scopeRafId = null
    }
    window.clearInterval(vuTimer)
    window.clearTimeout(settingsSaveTimer)
    flushSettingsSave()
    clearRecordingTimers()
    clearNdTimers()
    window.clearTimeout(noteTimeout)
    window.clearTimeout(barrelTimeout)
    window.removeEventListener('deviceorientation', handleDeviceOrientation)
    if (webcodecsRec) void webcodecsRec.cancel()
    recorder.destroy()
    scopeRenderer.dispose()
    offscreenRegrader?.destroy()
    offscreenRegrader = null
    audioEngine.stop()
    destroyPipeline()
    camera.stopAll()
    if (wakeLock) void wakeLock.release()
  })
</script>

<svelte:window
  onkeydown={handleKeydown}
  onvisibilitychange={() => {
    if (document.visibilityState === 'visible') {
      void requestWakeLock()
      // Recover frozen viewfinder on mobile tab resume
      const track = camera.getVideoTrack()
      if (bootState === 'ready' && (!track || track.readyState === 'ended')) {
        void startCamera(true)
      } else if (videoEl && videoEl.srcObject && videoEl.paused) {
        void videoEl.play().catch(() => {})
      }
    }
  }}
  onfullscreenchange={() => (fullscreenActive = Boolean(document.fullscreenElement))}
/>

<main
  class="app"
  class:sheet-open={stocksOpen || toolsOpen}
  class:stocks-open={stocksOpen}
  class:tools-open={toolsOpen}
  class:is-recording={isRecording}
>
  {#if bootState === 'ready'}
    <div
      bind:this={shellEl}
      bind:clientWidth={shellW}
      bind:clientHeight={shellH}
      class="camera-shell"
      class:no-webgl={!webglSupported}
      class:cube-drop-active={cubeDragActive}
      role="region"
      aria-label="Camera viewfinder"
      onwheel={handleBarrelWheel}
      ontouchstart={handleTouchStart}
      ontouchmove={handleTouchMove}
      ontouchend={handleTouchEnd}
      ontouchcancel={handleTouchEnd}
      ondragenter={handleViewfinderDragEnter}
      ondragover={handleViewfinderDragOver}
      ondragleave={handleViewfinderDragLeave}
      ondrop={handleViewfinderDrop}
    >
      <video bind:this={videoEl} autoplay playsinline muted></video>
      <canvas bind:this={canvasEl} class="filter-canvas" class:fit={fitFrame}></canvas>

      {#if aspectFrameRect}
        <div class="aspect-mask" aria-hidden="true">
          <div
            class="aspect-frame"
            style:width={`${aspectFrameRect.w}px`}
            style:height={`${aspectFrameRect.h}px`}
          ></div>
        </div>
      {/if}

      {#if stampMode !== 'filmframe' && stampMode !== 'cine' && aspectGuide === 'native' && !splitCompare}
        <div class="bracket tl"></div>
        <div class="bracket tr"></div>
        <div class="bracket bl"></div>
        <div class="bracket br"></div>
      {/if}

      {#if gridMode === 'thirds' || gridMode === 'crosshair'}
        <div
          class="grid-overlay"
          class:thirds={gridMode === 'thirds'}
          class:crosshair={gridMode === 'crosshair'}
        ></div>
      {:else if gridMode === 'golden'}
        <svg class="grid-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <line x1="38.2" y1="0" x2="38.2" y2="100" />
          <line x1="61.8" y1="0" x2="61.8" y2="100" />
          <line x1="0" y1="38.2" x2="100" y2="38.2" />
          <line x1="0" y1="61.8" x2="100" y2="61.8" />
        </svg>
      {:else if gridMode === 'rangefinder'}
        <div class="rf-overlay" aria-hidden="true">
          <div class="rf-brightline"></div>
          <div class="rf-patch"></div>
        </div>
      {/if}

      {#if horizonEnabled}
        <div class="horizon-wrap" aria-hidden="true">
          <div
            class="horizon-bar"
            class:level={isHorizonLevel}
            style:transform={`rotate(${-horizonRoll}deg)`}
          ></div>
          <div class="horizon-tick left"></div>
          <div class="horizon-tick right"></div>
        </div>
      {/if}

      {#if cubeDragActive}
        <div class="cube-drop-hint" aria-live="polite">Drop .cube LUT or recipe .json</div>
      {/if}

      <div class="shutter-flash" class:active={shutterFlash}></div>

      {#if splitCompare}
        <div class="split-tag left">Raw</div>
        <div class="split-tag right" style:left={`${splitPos * 100}%`}>
          {activeLutEntry ? activeLutEntry.name : 'Graded'}
        </div>

        <div
          class="split-line"
          style:left={`${splitPos * 100}%`}
          role="slider"
          tabindex="0"
          aria-label="Compare divider"
          aria-valuemin={5}
          aria-valuemax={95}
          aria-valuenow={Math.round(splitPos * 100)}
          aria-valuetext={`${Math.round(splitPos * 100)}% graded`}
          onpointerdown={onSplitDown}
          onpointermove={onSplitMove}
          onpointerup={onSplitUp}
          onpointercancel={onSplitUp}
          onkeydown={onSplitKeydown}
        >
          <div class="split-knob">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
              <polyline points="9 18 3 12 9 6" />
              <polyline points="15 6 21 12 15 18" />
            </svg>
          </div>
        </div>
      {/if}
    </div>

    <!-- Top zone: quiet single-row readout (left) + rare setup icons (right) -->
    <header class="top-zone">
      <div class="hud-readout">
        <strong>{String(galleryCount).padStart(2, '0')}</strong>
        {#if isRecording}
          <span class="jp-rec" aria-live="off" aria-label={modeAriaLabel}>
            {modeKanji} {formatTimer(recordingSeconds)}
          </span>
          {#if showTelemetry}
            <span class="rec-tel" aria-label="Recording telemetry">
              {activeRecEngine}{recEncodedFps ? ` ${recEncodedFps}fps` : ''}{recDropped > 0 ? ` drop:${recDropped}` : ''}
            </span>
          {/if}
        {:else}
          <span class="jp-chip" aria-label={modeAriaLabel}>{modeKanji}</span>
        {/if}
        <span class="hud-stock">{activeLutEntry ? activeLutEntry.name : 'Raw'}</span>
        {#if showTelemetry && !isRecording && streamStats.height}
          <span class="hud-fps">{streamStats.height}p {liveFps || streamStats.fps || ''}fps</span>
        {/if}
        {#if audioEnabled && audioRunning}
          <div class="vu-mini" aria-label="Microphone level">
            <div class="vu-track">
              <div class="vu-fill" style:width={`${Math.round(audioLevel * 100)}%`}></div>
              <div class="vu-peak" style:left={`${Math.min(98, Math.round(audioPeak * 100))}%`}></div>
            </div>
            <span class="vu-clip" class:clipped={audioClipped} aria-hidden="true"></span>
          </div>
        {/if}
        {#if videoInputs.length > 1 && videoLenses.length < 2}
          <button
            class="icon-btn hud-switch-btn"
            type="button"
            aria-disabled={recBusy}
            onclick={switchCamera}
            title={recBusy ? 'Stop recording first' : 'Switch camera'}
            aria-label="Switch camera"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
              <path d="M21 12a9 9 0 0 0-15.5-6.3L3 8" />
              <path d="M3 3v5h5" />
              <path d="M3 12a9 9 0 0 0 15.5 6.3L21 16" />
              <path d="M16 16h5v5" />
            </svg>
          </button>
        {/if}
      </div>

      <div class="top-icons" aria-label="Camera toggles">
        {#if mode === 'video'}
          <button
            class="icon-btn"
            class:active={audioEnabled && audioRunning}
            type="button"
            aria-pressed={audioEnabled}
            aria-disabled={recBusy}
            onclick={toggleAudio}
            title={audioEnabled ? 'Mute microphone' : 'Enable microphone'}
            aria-label={audioEnabled ? 'Microphone on' : 'Microphone off'}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
              {#if audioEnabled}
                <rect x="9" y="2" width="6" height="12" rx="3" />
                <path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8" />
              {:else}
                <line x1="2" y1="2" x2="22" y2="22" />
                <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6" />
                <path d="M5 10v1a7 7 0 0 0 11.9 5M19 10v1a7 7 0 0 1-.82 3.31M12 18v4M8 22h8" />
              {/if}
            </svg>
          </button>
        {/if}

        <button
          class="icon-btn"
          class:flash-active={flashMode === 'white'}
          class:flash-warm={flashMode === 'warm'}
          type="button"
          aria-pressed={flashMode !== 'off'}
          onclick={cycleFlash}
          title="Screen flash: {flashMode} (L)"
          aria-label="Screen flash ({flashMode})"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
          </svg>
        </button>

        <button
          class="icon-btn"
          class:active={fitFrame}
          type="button"
          aria-pressed={fitFrame}
          onclick={() => (fitFrame = !fitFrame)}
          title={fitFrame ? 'Switch to Cover fill' : 'Switch to Fit full frame'}
          aria-label={fitFrame ? 'Framing: Fit' : 'Framing: Cover'}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            {#if fitFrame}
              <rect x="3" y="6" width="18" height="12" />
              <line x1="3" y1="3" x2="21" y2="3" />
              <line x1="3" y1="21" x2="21" y2="21" />
            {:else}
              <rect x="3" y="3" width="18" height="18" />
              <path d="M8 3v5H3M16 3v5h5M8 21v-5H3M16 21v-5h5" />
            {/if}
          </svg>
        </button>

        <button
          class="icon-btn hide-mobile"
          class:active={gridMode !== 'off'}
          type="button"
          aria-pressed={gridMode !== 'off'}
          onclick={cycleGrid}
          title="Grid: {gridMode} (G)"
          aria-label="Grid ({gridMode})"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="3" y="3" width="18" height="18" />
            <path d="M9 3v18M15 3v18M3 9h18M3 15h18" />
          </svg>
        </button>

        <button
          class="icon-btn hide-mobile"
          class:active={splitCompare}
          type="button"
          aria-pressed={splitCompare}
          onclick={() => (splitCompare = !splitCompare)}
          title="Compare A/B (\\)"
          aria-label="Compare"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="3" y="4" width="18" height="16" />
            <line x1="12" y1="2" x2="12" y2="22" />
          </svg>
        </button>

        <button
          class="icon-btn hide-mobile"
          class:active={quality.mirrorPreview}
          type="button"
          aria-pressed={quality.mirrorPreview}
          onclick={() => (quality.mirrorPreview = !quality.mirrorPreview)}
          title="Mirror preview (M)"
          aria-label="Mirror preview"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M12 3v18M8 7l-5 5 5 5zM16 7l5 5-5 5z" />
          </svg>
        </button>

        <button
          class="icon-btn hide-mobile"
          class:active={fullscreenActive}
          type="button"
          aria-pressed={fullscreenActive}
          onclick={toggleFullscreen}
          title="Fullscreen (F)"
          aria-label="Fullscreen"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            {#if fullscreenActive}
              <path d="M9 3v6H3M21 9h-6V3M3 15h6v6M15 21v-6h6" />
            {:else}
              <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
            {/if}
          </svg>
        </button>
      </div>
    </header>

    <!-- Active Double-Exposure / ND-Drag Status Pill -->
    {#if doubleActive}
      <div class="mode-pill" role="status" aria-live="polite">
        <span>EXP 1/2 · {doubleBlend.toUpperCase()}</span>
        <button type="button" onclick={clearDoubleExposure} aria-label="Clear first exposure">
          Clear
        </button>
      </div>
    {:else if ndActive}
      <div class="mode-pill nd" role="status" aria-live="polite">
        <span>ND {ndElapsed.toFixed(1)}/{ndDurationSec}s</span>
        <div class="nd-track">
          <div
            class="nd-fill"
            style:width={`${Math.min(100, (ndElapsed / ndDurationSec) * 100)}%`}
          ></div>
        </div>
        <button type="button" onclick={() => void finishNdDragCapture()} aria-label="Finish ND drag">
          Stop
        </button>
      </div>
    {/if}

    <!-- Live Corner Scope (stays visible while Tools is open; tap to cycle!) -->
    {#if scopeMode !== 'off' && !stocksOpen}
      <button
        type="button"
        class="scope-box"
        class:tools-raised={toolsOpen}
        aria-label={`Live ${scopeMode} scope — tap to cycle`}
        title="Tap to cycle scope"
        onclick={() => {
          const order: ScopeMode[] = ['histogram', 'waveform', 'parade']
          const idx = order.indexOf(scopeMode)
          scopeMode = order[(idx + 1) % order.length]
          haptic('tick', hapticsEnabled)
        }}
      >
        <canvas bind:this={scopeCanvasEl} width="168" height="94" class="scope-canvas"></canvas>
      </button>
    {/if}

    {#if assistMode === 'falsecolor' && !isRecording}
      <div class="ire-legend" aria-label="False color IRE legend">
        <span style="background:#5a189a">0</span>
        <span style="background:#2563eb">20</span>
        <span style="background:#16a34a">45</span>
        <span style="background:#ec4899">65</span>
        <span style="background:#eab308">85</span>
        <span style="background:#dc2626">100</span>
      </div>
    {/if}

    <!-- Desktop right-edge scroll-wheel lens barrel tick dial -->
    <div
      class="barrel-wrap"
      role="button"
      tabindex="0"
      aria-label="Cycle film stock (scroll or click)"
      aria-expanded={stocksOpen}
      aria-controls="stocks-drawer"
      title="Scroll to cycle stocks · click to open library"
      onwheel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        cycleLut(e.deltaY > 0 ? 1 : -1)
      }}
      onclick={() => {
        stocksOpen = !stocksOpen
        if (stocksOpen) toolsOpen = false
      }}
      onkeydown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          stocksOpen = !stocksOpen
          if (stocksOpen) toolsOpen = false
        }
      }}
    >
      <span class="barrel-label" class:loud={barrelLoud}>
        {activeLutEntry ? activeLutEntry.name : 'Raw'}
      </span>
      <div class="barrel-ticks" aria-hidden="true">
        {#each DIAL_TICKS as t}
          <span class="tick" class:mid={Math.abs(t) === 3} class:center={t === 0}></span>
        {/each}
      </div>
    </div>

    <!-- Lens chips (when >=2 cameras/lenses exist) OR zoom presets -->
    {#if !stocksOpen && !toolsOpen}
      {#if videoLenses.length >= 2}
        <div class="zoom-strip" role="group" aria-label="Camera lenses">
          {#each videoLenses as lens}
            <button
              class="zoom-chip"
              class:active={currentDeviceId === lens.deviceId}
              type="button"
              disabled={isRecording}
              aria-pressed={currentDeviceId === lens.deviceId}
              title={lens.label}
              onclick={() => void selectLens(lens)}
            >
              {lens.shortLabel}
            </button>
          {/each}
        </div>
      {:else}
        <div class="zoom-strip" role="group" aria-label="Zoom presets">
          {#each zoomPresets as z}
            <button
              class="zoom-chip"
              class:active={Math.abs(zoomValue - z) < 0.15}
              type="button"
              aria-pressed={Math.abs(zoomValue - z) < 0.15}
              onclick={() => setZoom(z)}
            >
              {z === Math.round(z) ? `${z}x` : `${z.toFixed(1)}x`}
            </button>
          {/each}
        </div>
      {/if}
    {/if}

    <!-- Bottom thumb zone: Captures + Stocks | Shutter | Mode + Tools -->
    <footer class="bottom-zone">
      <div class="b-group left">
        <button
          class="thumb-btn"
          type="button"
          disabled={!latestCapture || recBusy}
          onclick={() => {
            if (latestCapture && !recBusy) galleryOpen = true
          }}
          aria-label={recBusy ? 'Stop recording to open captures' : 'Open captures'}
          title={recBusy ? 'Stop recording first' : 'Captures'}
        >
          {#if latestCapture?.type === 'photo'}
            <img src={latestCapture.url} alt="Latest capture" />
          {:else if latestCapture?.type === 'video'}
            <video src={latestCapture.url} muted playsinline></video>
          {:else}
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
              <rect x="3" y="3" width="18" height="18" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <path d="m21 15-5-5L5 21" />
            </svg>
          {/if}
          {#if galleryCount > 1}
            <span class="thumb-count">{galleryCount}</span>
          {/if}
        </button>

        <button
          class="icon-btn bordered"
          class:active={stocksOpen}
          type="button"
          aria-expanded={stocksOpen}
          aria-controls="stocks-drawer"
          onclick={() => {
            stocksOpen = !stocksOpen
            if (stocksOpen) toolsOpen = false
          }}
          title="Film stocks (S)"
          aria-label="Film stocks"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="2" y="4" width="20" height="16" />
            <path d="M7 4v16M17 4v16M2 9h5M2 15h5M17 9h5M17 15h5" />
          </svg>
        </button>
      </div>

      <div class="b-group center">
        <button
          class="shutter-reticle"
          class:video-mode={mode === 'video'}
          class:recording={isRecording || ndActive}
          disabled={shutterBusy}
          type="button"
          onclick={runPrimaryAction}
          aria-label={mode === 'photo'
            ? ndActive
              ? 'Finish ND drag'
              : doubleActive
                ? 'Capture second exposure'
                : 'Capture photo'
            : isRecording
              ? 'Stop recording'
              : 'Start recording'}
          title="Shutter (Space)"
        >
          <span class="shutter-dot"></span>
        </button>
      </div>

      <div class="b-group right">
        <button
          class="icon-btn bordered"
          class:active={mode === 'video' && !isRecording}
          class:dim-rec={isRecording}
          type="button"
          disabled={recBusy}
          aria-pressed={mode === 'video'}
          onclick={() => {
            if (!recBusy) mode = mode === 'photo' ? 'video' : 'photo'
          }}
          title={recBusy
            ? 'Stop recording to switch mode'
            : mode === 'photo'
              ? 'Switch to video (V)'
              : 'Switch to photo (V)'}
          aria-label={mode === 'photo' ? 'Switch to video mode' : 'Switch to photo mode'}
        >
          {#if mode === 'photo'}
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
              <path d="M23 19V7h-4l-2-3H7L5 7H1v12z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
          {:else}
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
              <polygon points="23 7 16 12 23 17 23 7" />
              <rect x="1" y="5" width="15" height="14" />
            </svg>
          {/if}
        </button>

        <button
          class="icon-btn bordered"
          class:active={toolsOpen}
          type="button"
          aria-expanded={toolsOpen}
          aria-controls="tools-drawer"
          onclick={() => {
            toolsOpen = !toolsOpen
            if (toolsOpen) stocksOpen = false
          }}
          title="Tools (I)"
          aria-label="Tools"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <line x1="4" y1="6" x2="20" y2="6" />
            <line x1="4" y1="12" x2="20" y2="12" />
            <line x1="4" y1="18" x2="20" y2="18" />
          </svg>
        </button>
      </div>
    </footer>

    <!-- Film Stocks Drawer (closed by default) -->
    <aside
      id="stocks-drawer"
      class="drawer stocks"
      class:closed={!stocksOpen}
      inert={!stocksOpen}
      aria-hidden={!stocksOpen}
      aria-label="Film stocks"
    >
      <div class="drawer-head">
        <span class="drawer-title">Film stocks ({allLuts.length})</span>
        <button
          class="drawer-close"
          type="button"
          onclick={() => (stocksOpen = false)}
          aria-label="Close"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <div class="drawer-cats">
        {#each categoryTabs as cat}
          <button
            class="cat-btn"
            class:active={selectedCategory === cat}
            type="button"
            aria-pressed={selectedCategory === cat}
            onclick={() => (selectedCategory = cat)}
          >
            {cat === 'Curated' ? 'Curated' : (CATEGORY_LABELS[cat] ?? cat)}
          </button>
        {/each}
      </div>

      <div class="drawer-search">
        <input
          bind:this={searchEl}
          type="search"
          aria-label="Search film stocks"
          placeholder="Search stocks..."
          bind:value={lutSearch}
        />
      </div>

      <div class="drawer-body">
        <FilterSelector
          luts={visibleLuts}
          activeLutId={grade.lutId}
          favorites={favorites}
          thumbUrls={thumbUrls}
          onSelect={(id) => {
            grade.lutId = id
            pingBarrel()
          }}
          onToggleFavorite={toggleFavorite}
        />
      </div>

      <div class="drawer-foot single">
        <button class="flat-btn solid" type="button" onclick={() => fileInputEl?.click()}>
          Import .cube LUT
        </button>
        <input bind:this={fileInputEl} type="file" accept=".cube" onchange={handleCubeUpload} hidden />
      </div>
    </aside>

    <!-- Tools Drawer (closed by default) -->
    <aside
      id="tools-drawer"
      class="drawer right"
      class:closed={!toolsOpen}
      inert={!toolsOpen}
      aria-hidden={!toolsOpen}
      aria-label="Tools"
    >
      <div class="drawer-head">
        <span class="drawer-title">Tools</span>
        <button
          class="drawer-close"
          type="button"
          onclick={() => (toolsOpen = false)}
          aria-label="Close"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <div class="drawer-tabs" role="tablist" aria-label="Tools sections">
        <button
          id="tab-film"
          class="drawer-tab"
          class:active={toolsTab === 'film'}
          type="button"
          role="tab"
          aria-selected={toolsTab === 'film'}
          aria-controls="panel-tools"
          onclick={() => (toolsTab = 'film')}
        >
          Film
        </button>
        <button
          id="tab-quality"
          class="drawer-tab"
          class:active={toolsTab === 'quality'}
          type="button"
          role="tab"
          aria-selected={toolsTab === 'quality'}
          aria-controls="panel-tools"
          onclick={() => (toolsTab = 'quality')}
        >
          Quality
        </button>
      </div>

      <div
        id="panel-tools"
        class="drawer-body"
        role="tabpanel"
        aria-labelledby={toolsTab === 'film' ? 'tab-film' : 'tab-quality'}
      >
        {#if toolsTab === 'film'}
          <div class="stock-meta-row">
            <span class="stock-meta-name">{activeLutEntry?.name ?? 'Raw'}</span>
            {#if activeLutEntry}
              <button
                class="star-btn"
                class:active={favorites.includes(activeLutEntry.id)}
                type="button"
                aria-pressed={favorites.includes(activeLutEntry.id)}
                onclick={() => toggleFavorite(activeLutEntry!.id)}
                aria-label="Favorite stock"
              >
                {favorites.includes(activeLutEntry.id) ? '★' : '☆'}
              </button>
            {/if}
          </div>

          {#if activeLutEntry}
            <RangeSlider
              label={GRADE_LABELS.lutIntensity}
              bind:value={grade.lutIntensity}
              min={0}
              max={1.5}
              step={0.01}
              formatValue={(v) => `${Math.round(v * 100)}%`}
            />
          {/if}

          <RangeSlider
            label={GRADE_LABELS.exposure}
            bind:value={grade.exposure}
            min={-2}
            max={2}
            step={0.05}
            bipolar
            formatValue={(v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} EV`}
          />
          <RangeSlider
            label={GRADE_LABELS.temperature}
            bind:value={grade.temperature}
            min={-1}
            max={1}
            step={0.02}
            bipolar
            formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`}
          />
          <RangeSlider label={GRADE_LABELS.grain} bind:value={grade.grain} min={0} max={1} step={0.01} />
          <RangeSlider label={GRADE_LABELS.halation} bind:value={grade.halation} min={0} max={1} step={0.01} />

          <div class="section-rule">Watermark</div>
          <div class="seg-flat stamp-grid" role="group" aria-label="Watermark style">
            {#each STAMP_OPTIONS as [val, lbl]}
              <button
                class:active={stampMode === val}
                type="button"
                aria-pressed={stampMode === val}
                onclick={() => (stampMode = val)}
              >
                {lbl}
              </button>
            {/each}
          </div>
          {#if stampMode === 'date' || stampMode === 'datetime' || stampMode === 'camcorder' || stampMode === 'cine'}
            <div class="ctrl-row">
              <span>Date format</span>
              <div class="seg-flat" role="group" aria-label="Stamp date format">
                {#each DATE_FORMAT_OPTIONS as [val, lbl]}
                  <button
                    class:active={stampDateFormat === val}
                    type="button"
                    aria-pressed={stampDateFormat === val}
                    onclick={() => (stampDateFormat = val)}
                  >
                    {lbl}
                  </button>
                {/each}
              </div>
            </div>
          {/if}

          <button
            class="fold-head"
            type="button"
            aria-expanded={filmAdvOpen}
            onclick={() => (filmAdvOpen = !filmAdvOpen)}
          >
            <span>Advanced</span>
            <span>{filmAdvOpen ? '−' : '+'}</span>
          </button>

          {#if filmAdvOpen}
            <RangeSlider
              label={GRADE_LABELS.contrast}
              bind:value={grade.contrast}
              min={-0.5}
              max={0.5}
              step={0.01}
              bipolar
              formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`}
            />
            <RangeSlider
              label={GRADE_LABELS.shadows}
              bind:value={grade.shadows}
              min={-0.25}
              max={0.25}
              step={0.005}
              bipolar
              formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 200)}`}
            />
            <RangeSlider
              label={GRADE_LABELS.highlights}
              bind:value={grade.highlights}
              min={-0.5}
              max={0.5}
              step={0.01}
              bipolar
              formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`}
            />
            <RangeSlider
              label={GRADE_LABELS.saturation}
              bind:value={grade.saturation}
              min={-1}
              max={1}
              step={0.02}
              bipolar
              formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`}
            />
            <RangeSlider
              label={GRADE_LABELS.tint}
              bind:value={grade.tint}
              min={-1}
              max={1}
              step={0.02}
              bipolar
              formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`}
            />
            {#if grade.grain > 0.01}
              <RangeSlider
                label={GRADE_LABELS.grainSize}
                bind:value={grade.grainSize}
                min={0.75}
                max={3.0}
                step={0.05}
                formatValue={(v) => `${v.toFixed(1)}px`}
              />
            {/if}
            <RangeSlider label={GRADE_LABELS.vignette} bind:value={grade.vignette} min={0} max={1} step={0.01} />
            <RangeSlider
              label={GRADE_LABELS.gateWeave}
              value={grade.gateWeave ?? 0}
              min={0}
              max={1}
              step={0.02}
              onChange={(v) => (grade.gateWeave = v)}
            />

            <div class="ctrl-row">
              <span>{GRADE_LABELS.vhsEffect}</span>
              <button
                class="flat-toggle"
                class:active={grade.vhsEffect}
                type="button"
                role="switch"
                aria-checked={grade.vhsEffect}
                onclick={() => (grade.vhsEffect = !grade.vhsEffect)}
                aria-label="VHS FX"
              ></button>
            </div>

            <div class="section-rule">Capture mode</div>
            <div class="seg-flat" role="group" aria-label="Capture mode">
              {#each CAPTURE_MODE_OPTIONS as [val, lbl]}
                <button
                  class:active={captureMode === val}
                  type="button"
                  disabled={val === 'aeb' && !aebSupported}
                  aria-pressed={captureMode === val}
                  title={val === 'aeb' && !aebSupported ? 'Exposure compensation unavailable' : lbl}
                  onclick={() => (captureMode = val)}
                >
                  {lbl}
                </button>
              {/each}
            </div>
            {#if captureMode === 'aeb' && !aebSupported}
              <p class="hint-line">AE N/A — camera lacks hardware exposure bias.</p>
            {/if}
            {#if captureMode === 'double'}
              <div class="ctrl-row">
                <span>Blend</span>
                <div class="seg-flat" role="group" aria-label="Double exposure blend">
                  {#each DOUBLE_BLEND_OPTIONS as [val, lbl]}
                    <button
                      class:active={doubleBlend === val}
                      type="button"
                      aria-pressed={doubleBlend === val}
                      onclick={() => (doubleBlend = val)}
                    >
                      {lbl}
                    </button>
                  {/each}
                </div>
              </div>
              <RangeSlider
                label="Double mix"
                bind:value={doubleMix}
                min={0}
                max={1}
                step={0.02}
                formatValue={(v) => `${Math.round(v * 100)}%`}
              />
              {#if doubleActive}
                <button class="flat-btn" type="button" onclick={clearDoubleExposure}>
                  Clear 1st exposure
                </button>
              {/if}
            {/if}
            {#if captureMode === 'nd-drag'}
              <div class="ctrl-row">
                <span>Shutter drag</span>
                <select
                  class="flat-select"
                  aria-label="ND drag duration"
                  bind:value={ndDurationSec}
                >
                  {#each ND_DURATIONS as s}
                    <option value={s}>{s}s</option>
                  {/each}
                </select>
              </div>
            {/if}

            <div class="section-rule">Film rate</div>
            <div class="ctrl-row">
              <span>Cadence</span>
              <div class="seg-flat" role="group" aria-label="Film rate mode">
                {#each FILM_RATE_OPTIONS as [val, lbl]}
                  <button
                    class:active={filmRateMode === val}
                    type="button"
                    disabled={recBusy}
                    aria-pressed={filmRateMode === val}
                    onclick={() => (filmRateMode = val)}
                  >
                    {lbl}
                  </button>
                {/each}
              </div>
            </div>
            {#if filmRateMode === 'timelapse'}
              <div class="ctrl-row">
                <span>Interval</span>
                <select
                  class="flat-select"
                  aria-label="Timelapse interval"
                  disabled={recBusy}
                  bind:value={timelapseIntervalSec}
                >
                  {#each TIMELAPSE_INTERVALS as sec}
                    <option value={sec}>{sec}s</option>
                  {/each}
                </select>
              </div>
            {/if}

            <div class="section-rule">Recipe</div>
            <div class="recipe-row">
              <button class="flat-btn" type="button" onclick={() => void copyRecipeLink()}>
                Copy Link
              </button>
              <button class="flat-btn" type="button" onclick={handleExportRecipeJson}>
                Export JSON
              </button>
              <button class="flat-btn" type="button" onclick={() => recipeInputEl?.click()}>
                Import JSON
              </button>
              <input
                bind:this={recipeInputEl}
                type="file"
                accept=".json,application/json"
                onchange={handleImportRecipeJson}
                hidden
              />
            </div>
          {/if}
        {:else}
          <div class="ctrl-row">
            <span>Resolution</span>
            <select
              class="flat-select"
              aria-label="Resolution"
              disabled={recBusy || transientCaptureArmed}
              title={recBusy ? 'Stop recording first' : 'Resolution'}
              value={selectedPresetIndex}
              onchange={(e) => changeResolution(Number((e.target as HTMLSelectElement).value))}
            >
              {#each RESOLUTION_PRESETS as preset, idx}
                <option value={idx}>{preset.label}</option>
              {/each}
            </select>
          </div>

          <div class="ctrl-row">
            <span>Microphone</span>
            <button
              class="flat-toggle"
              class:active={audioEnabled}
              type="button"
              role="switch"
              aria-checked={audioEnabled}
              aria-disabled={recBusy}
              title={recBusy ? 'Stop recording first' : 'Microphone'}
              onclick={toggleAudio}
              aria-label="Microphone"
            ></button>
          </div>

          {#if audioEnabled}
            <div class="ctrl-row">
              <span>Mic profile</span>
              <div class="seg-flat" role="group" aria-label="Microphone profile">
                <button
                  class:active={audioProfile === 'raw'}
                  type="button"
                  disabled={recBusy}
                  aria-pressed={audioProfile === 'raw'}
                  onclick={() => void setAudioProfile('raw')}
                >
                  Raw
                </button>
                <button
                  class:active={audioProfile === 'voice'}
                  type="button"
                  disabled={recBusy}
                  aria-pressed={audioProfile === 'voice'}
                  onclick={() => void setAudioProfile('voice')}
                >
                  Voice
                </button>
              </div>
            </div>

            <div class="ctrl-row">
              <span>80Hz wind-cut</span>
              <button
                class="flat-toggle"
                class:active={windCut}
                type="button"
                role="switch"
                aria-checked={windCut}
                onclick={() => (windCut = !windCut)}
                aria-label="80Hz wind cut filter"
              ></button>
            </div>
          {/if}

          <div class="ctrl-row">
            <span>Save original</span>
            <button
              class="flat-toggle"
              class:active={saveOriginal}
              type="button"
              role="switch"
              aria-checked={saveOriginal}
              onclick={() => (saveOriginal = !saveOriginal)}
              aria-label="Save 8-bit pre-LUT original for Re-Grade"
            ></button>
          </div>

          <div class="ctrl-row">
            <span>Viewfinder</span>
            <div class="seg-flat" role="group" aria-label="Viewfinder framing">
              <button
                class:active={fitFrame}
                type="button"
                aria-pressed={fitFrame}
                onclick={() => (fitFrame = true)}
              >
                Fit
              </button>
              <button
                class:active={!fitFrame}
                type="button"
                aria-pressed={!fitFrame}
                onclick={() => (fitFrame = false)}
              >
                Cover
              </button>
            </div>
          </div>

          {#if folderSaveAvailable}
            <div class="ctrl-row">
              <span>{saveFolderName ? `Folder: ${saveFolderName}` : 'Save folder'}</span>
              <div style="display:flex;gap:6px;">
                <button class="flat-btn" type="button" onclick={chooseSaveFolder}>
                  {saveFolderName ? 'Change' : 'Pick'}
                </button>
                {#if saveFolderName}
                  <button class="flat-btn" type="button" onclick={resetSaveFolder}>Clear</button>
                {/if}
              </div>
            </div>
          {/if}

          <button
            class="fold-head"
            type="button"
            aria-expanded={qualityProOpen}
            onclick={() => (qualityProOpen = !qualityProOpen)}
          >
            <span>Pro &amp; sensor</span>
            <span>{qualityProOpen ? '−' : '+'}</span>
          </button>

          {#if qualityProOpen}
            <div class="ctrl-row">
              <span>Auto review</span>
              <button
                class="flat-toggle"
                class:active={autoReview}
                type="button"
                role="switch"
                aria-checked={autoReview}
                onclick={() => (autoReview = !autoReview)}
                aria-label="Open full-screen review after capture"
              ></button>
            </div>

            <div class="ctrl-row">
              <span>Aspect guide</span>
              <select
                class="flat-select"
                aria-label="Aspect frame-lines"
                bind:value={aspectGuide}
              >
                {#each ASPECT_OPTIONS as [val, lbl]}
                  <option value={val}>{lbl}</option>
                {/each}
              </select>
            </div>

            <div class="ctrl-row">
              <span>Grid</span>
              <div class="seg-flat" role="group" aria-label="Grid overlay">
                {#each GRID_OPTIONS as [val, lbl]}
                  <button
                    class:active={gridMode === val}
                    type="button"
                    aria-pressed={gridMode === val}
                    onclick={() => (gridMode = val)}
                  >
                    {lbl}
                  </button>
                {/each}
              </div>
            </div>

            <div class="ctrl-row">
              <span>Horizon level</span>
              <button
                class="flat-toggle"
                class:active={horizonEnabled}
                type="button"
                role="switch"
                aria-checked={horizonEnabled}
                onclick={() => void toggleHorizon()}
                aria-label="Horizon level"
              ></button>
            </div>

            <div class="ctrl-row">
              <span>Monitor</span>
              <div class="seg-flat" role="group" aria-label="Cinema monitor assist">
                {#each ASSIST_OPTIONS as [val, lbl]}
                  <button
                    class:active={assistMode === val}
                    type="button"
                    aria-pressed={assistMode === val}
                    onclick={() => (assistMode = val)}
                  >
                    {lbl}
                  </button>
                {/each}
              </div>
            </div>

            <div class="ctrl-row">
              <span>Scope</span>
              <div class="seg-flat" role="group" aria-label="Live video scope">
                {#each SCOPE_OPTIONS as [val, lbl]}
                  <button
                    class:active={scopeMode === val}
                    type="button"
                    aria-pressed={scopeMode === val}
                    onclick={() => (scopeMode = val)}
                  >
                    {lbl}
                  </button>
                {/each}
              </div>
            </div>

            <div class="ctrl-row">
              <span>Format</span>
              <div class="seg-flat" role="group" aria-label="Photo format">
                {#each ['image/jpeg', 'image/png', 'image/webp'] as fmt}
                  <button
                    class:active={quality.captureFormat === fmt}
                    type="button"
                    aria-pressed={quality.captureFormat === fmt}
                    onclick={() => (quality.captureFormat = fmt as CaptureFormat)}
                  >
                    {fmt === 'image/jpeg' ? 'JPG' : fmt === 'image/png' ? 'PNG' : 'WEBP'}
                  </button>
                {/each}
              </div>
            </div>

            <div class="ctrl-row">
              <span>Burst stack</span>
              <div style="display:flex;align-items:center;gap:6px;">
                {#if quality.burstEnabled}
                  <select
                    class="flat-select"
                    aria-label="Burst frames"
                    bind:value={quality.burstFrames}
                  >
                    {#each BURST_OPTIONS as f}
                      <option value={f}>{f}f</option>
                    {/each}
                  </select>
                {/if}
                <button
                  class="flat-toggle"
                  class:active={quality.burstEnabled}
                  type="button"
                  role="switch"
                  aria-checked={quality.burstEnabled}
                  onclick={() => (quality.burstEnabled = !quality.burstEnabled)}
                  aria-label="Burst stack"
                ></button>
              </div>
            </div>

            <div class="ctrl-row">
              <span>Mirror preview</span>
              <button
                class="flat-toggle"
                class:active={quality.mirrorPreview}
                type="button"
                role="switch"
                aria-checked={quality.mirrorPreview}
                onclick={() => (quality.mirrorPreview = !quality.mirrorPreview)}
                aria-label="Mirror preview"
              ></button>
            </div>

            <div class="ctrl-row">
              <span>Mirror saved</span>
              <button
                class="flat-toggle"
                class:active={quality.mirrorCapture}
                type="button"
                role="switch"
                aria-checked={quality.mirrorCapture}
                onclick={() => (quality.mirrorCapture = !quality.mirrorCapture)}
                aria-label="Mirror saved"
              ></button>
            </div>

            <div class="ctrl-row">
              <span>Video limit</span>
              <select class="flat-select" aria-label="Video limit" bind:value={maxVideoSeconds}>
                {#each VIDEO_LIMITS as s}
                  <option value={s}>{s}s</option>
                {/each}
              </select>
            </div>

            <div class="ctrl-row">
              <span>HUD telemetry</span>
              <button
                class="flat-toggle"
                class:active={showTelemetry}
                type="button"
                role="switch"
                aria-checked={showTelemetry}
                onclick={() => (showTelemetry = !showTelemetry)}
                aria-label="Show codec and FPS telemetry"
              ></button>
            </div>

            <div class="ctrl-row">
              <span>Shutter SFX</span>
              <button
                class="flat-toggle"
                class:active={soundEnabled}
                type="button"
                role="switch"
                aria-checked={soundEnabled}
                onclick={() => (soundEnabled = !soundEnabled)}
                aria-label="Shutter sound"
              ></button>
            </div>

            <div class="ctrl-row">
              <span>Haptics</span>
              <button
                class="flat-toggle"
                class:active={hapticsEnabled}
                type="button"
                role="switch"
                aria-checked={hapticsEnabled}
                onclick={() => (hapticsEnabled = !hapticsEnabled)}
                aria-label="Haptics"
              ></button>
            </div>

            <div class="section-rule">GPU processing</div>
            <RangeSlider
              label="Temporal denoise"
              bind:value={quality.denoise}
              min={0}
              max={1}
              step={0.01}
            />
            <RangeSlider
              label="CAS sharpness"
              bind:value={quality.sharpness}
              min={0}
              max={1}
              step={0.01}
            />

            {#if uvcCaps.exposureCompensation || uvcCaps.colorTemperature || uvcCaps.focusDistance || uvcCaps.brightness || uvcCaps.contrast || uvcCaps.sharpness || uvcCaps.zoom || uvcCaps.iso}
              <div class="section-rule">Hardware sensor (UVC)</div>

              {#if uvcCaps.exposureCompensation}
                <RangeSlider
                  label="Exposure"
                  value={uvcCaps.exposureCompensation.value}
                  min={uvcCaps.exposureCompensation.min}
                  max={uvcCaps.exposureCompensation.max}
                  step={uvcCaps.exposureCompensation.step}
                  tag={uvcCaps.exposureMode
                    ? uvcCaps.exposureMode.value === 'continuous'
                      ? 'auto'
                      : 'man'
                    : ''}
                  onTagClick={() => cycleModeCap('exposureMode', uvcCaps.exposureMode)}
                  formatValue={(v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}`}
                  onChange={(v) => applyUvc('exposureCompensation', v)}
                />
              {/if}

              {#if uvcCaps.colorTemperature}
                <RangeSlider
                  label="White balance"
                  value={uvcCaps.colorTemperature.value}
                  min={uvcCaps.colorTemperature.min}
                  max={uvcCaps.colorTemperature.max}
                  step={uvcCaps.colorTemperature.step}
                  tag={uvcCaps.whiteBalanceMode
                    ? uvcCaps.whiteBalanceMode.value === 'continuous'
                      ? 'auto'
                      : 'man'
                    : ''}
                  onTagClick={() => cycleModeCap('whiteBalanceMode', uvcCaps.whiteBalanceMode)}
                  formatValue={(v) => `${Math.round(v)}K`}
                  onChange={(v) => applyUvc('colorTemperature', v)}
                />
              {/if}

              {#if uvcCaps.focusDistance}
                <RangeSlider
                  label="Focus"
                  value={uvcCaps.focusDistance.value}
                  min={uvcCaps.focusDistance.min}
                  max={uvcCaps.focusDistance.max}
                  step={uvcCaps.focusDistance.step}
                  tag={uvcCaps.focusMode
                    ? uvcCaps.focusMode.value === 'continuous'
                      ? 'auto'
                      : 'man'
                    : ''}
                  onTagClick={() => cycleModeCap('focusMode', uvcCaps.focusMode)}
                  formatValue={(v) => v.toFixed(2)}
                  onChange={(v) => applyUvc('focusDistance', v)}
                />
              {/if}

              {#if uvcCaps.iso}
                <RangeSlider
                  label="ISO"
                  value={uvcCaps.iso.value}
                  min={uvcCaps.iso.min}
                  max={uvcCaps.iso.max}
                  step={uvcCaps.iso.step}
                  formatValue={(v) => `${Math.round(v)}`}
                  onChange={(v) => applyUvc('iso', v)}
                />
              {/if}

              {#if uvcCaps.brightness}
                <RangeSlider
                  label="Brightness"
                  value={uvcCaps.brightness.value}
                  min={uvcCaps.brightness.min}
                  max={uvcCaps.brightness.max}
                  step={uvcCaps.brightness.step}
                  formatValue={(v) => `${Math.round(v)}`}
                  onChange={(v) => applyUvc('brightness', v)}
                />
              {/if}

              {#if uvcCaps.contrast}
                <RangeSlider
                  label="Contrast"
                  value={uvcCaps.contrast.value}
                  min={uvcCaps.contrast.min}
                  max={uvcCaps.contrast.max}
                  step={uvcCaps.contrast.step}
                  formatValue={(v) => `${Math.round(v)}`}
                  onChange={(v) => applyUvc('contrast', v)}
                />
              {/if}

              {#if uvcCaps.sharpness}
                <RangeSlider
                  label="Sharpness"
                  value={uvcCaps.sharpness.value}
                  min={uvcCaps.sharpness.min}
                  max={uvcCaps.sharpness.max}
                  step={uvcCaps.sharpness.step}
                  formatValue={(v) => `${Math.round(v)}`}
                  onChange={(v) => applyUvc('sharpness', v)}
                />
              {/if}

              {#if uvcCaps.zoom}
                <RangeSlider
                  label="Zoom"
                  value={uvcCaps.zoom.value}
                  min={uvcCaps.zoom.min}
                  max={uvcCaps.zoom.max}
                  step={uvcCaps.zoom.step}
                  formatValue={(v) => `${v.toFixed(1)}x`}
                  onChange={(v) => applyUvc('zoom', v)}
                />
              {/if}

              <button class="flat-btn" type="button" onclick={autoAllUvc}>
                Reset sensor to auto
              </button>
            {/if}
          {/if}
        {/if}
      </div>

      <div class="drawer-foot" class:single={toolsTab === 'quality'}>
        {#if toolsTab === 'film'}
          <button class="flat-btn" type="button" onclick={resetGrade}>Reset</button>
        {/if}
        <button class="flat-btn solid" type="button" onclick={() => (toolsOpen = false)}>
          Done
        </button>
      </div>
    </aside>
  {:else}
    <section class="fallback" aria-label={bootState === 'loading' ? 'Starting camera' : 'Camera unavailable'}>
      {#if bootState === 'loading'}
        <span class="sr-only">Starting camera</span>
      {:else}
        <div class="fallback-box">
          <p class="fallback-title">Camera unavailable</p>
          <p class="fallback-msg">{message}</p>
          {#if bootState === 'blocked'}
            <p class="fallback-tip">
              Open browser site settings, allow Camera access, then tap Retry.
            </p>
          {/if}
          <button
            class="flat-btn solid"
            style="padding:0 20px;"
            type="button"
            onclick={() => startCamera(false)}
          >
            Retry
          </button>
        </div>
      {/if}
    </section>
  {/if}

  <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">{srAnnouncement}</div>

  {#if note}
    <div class="toast" role="status" aria-live="polite">{note}</div>
  {/if}

  {#if reviewOpen && reviewItem}
    <div
      bind:this={reviewOverlayEl}
      class="review-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Capture review"
    >
      <div class="review-stage">
        {#if reviewItem.type === 'photo'}
          <img src={reviewItem.url} alt="Captured preview" />
        {:else}
          <!-- svelte-ignore a11y_media_has_caption -->
          <video src={reviewItem.url} controls playsinline></video>
        {/if}
      </div>
      <div class="review-bar">
        <button
          bind:this={reviewRetakeBtn}
          class="flat-btn"
          style="padding:0 18px;"
          type="button"
          onclick={() => void retakeReviewItem()}
        >
          Retake
        </button>
        <button
          class="flat-btn solid"
          style="padding:0 20px;"
          type="button"
          onclick={() => downloadCapture(reviewItem)}
        >
          Download
        </button>
        {#if typeof navigator.share === 'function'}
          <button
            class="flat-btn"
            style="padding:0 18px;"
            type="button"
            onclick={() => shareCapture(reviewItem)}
          >
            Share
          </button>
        {/if}
      </div>
    </div>
  {/if}

  <GalleryView
    open={galleryOpen}
    onClose={() => (galleryOpen = false)}
    luts={allLuts}
    disabled={recBusy}
    isRecording={isRecording}
    onPreviewRegrade={handlePreviewRegrade}
    onRegrade={handleRegrade}
  />

  <div
    class="screen-flash"
    class:active={flashScreenActive}
    class:warm={flashMode === 'warm'}
    aria-hidden="true"
  ></div>
</main>
