<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import { CameraManager } from './lib/cameraManager'
  import FilterSelector from './lib/FilterSelector.svelte'
  import GalleryView from './lib/GalleryView.svelte'
  import RangeSlider from './lib/RangeSlider.svelte'
  import { addGalleryItem, galleryState, type GalleryItem } from './lib/gallery.svelte'
  import {
    CATEGORY_LABELS,
    getCuratedMatches,
    isBwLut,
    loadLutCatalog,
    parseCubeLut,
  } from './lib/lutCatalog'
  import { scheduleThumbnailBatch } from './lib/lutThumbnails'
  import { StampRenderer } from './lib/stampRenderer'
  import {
    DEFAULT_GRADE,
    DEFAULT_QUALITY,
    RESOLUTION_PRESETS,
    type CaptureFormat,
    type Facing,
    type GradeParams,
    type GridMode,
    type LutEntry,
    type Mode,
    type ResolutionPreset,
    type StampMode,
    type StreamStats,
    type UvcCapabilities,
  } from './lib/types'
  import { VideoRecorderController } from './lib/videoRecorder'
  import { WebGLPipeline } from './lib/webglPipeline'

  type BootState = 'loading' | 'ready' | 'blocked' | 'nocam' | 'error'
  type ToolsTab = 'film' | 'quality'
  type FlashMode = 'off' | 'white' | 'warm'

  const SETTINGS_KEY = 'nxr-cam-settings-v3'
  const VIDEO_LIMITS = [15, 30, 60]
  const BURST_OPTIONS = [4, 6, 8, 12]
  const DIAL_TICKS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5]
  const STAMP_OPTIONS: Array<[StampMode, string]> = [
    ['off', 'Off'],
    ['date', 'Date'],
    ['datetime', 'Date+'],
    ['timecode', 'TC'],
    ['camcorder', 'DV'],
    ['vhs', 'VHS'],
    ['filmframe', '35mm'],
    ['cine', 'Cine'],
  ]

  const isMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)

  let mode: Mode = $state('photo')
  let facing: Facing = $state('user')
  let audioEnabled = $state(false)
  let soundEnabled = $state(false)
  let maxVideoSeconds = $state(30)
  let selectedPresetIndex = $state(isMobile ? 4 : 2) // 720p@30 on mobile for smooth recording, 1080p@30 on PC
  let currentDeviceId = $state('')
  let flashMode: FlashMode = $state('off')
  let flashScreenActive = $state(false)

  let grade: GradeParams = $state({ ...DEFAULT_GRADE })
  let quality = $state({
    ...DEFAULT_QUALITY,
    denoise: isMobile ? 0 : DEFAULT_QUALITY.denoise,
    sharpness: isMobile ? 0 : DEFAULT_QUALITY.sharpness,
  })
  let fitFrame = $state(false)
  let gridMode: GridMode = $state('off')
  let stampMode: StampMode = $state('off')
  let splitCompare = $state(false)
  let splitPos = $state(0.5)
  let draggingSplit = $state(false)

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

  let isRecording = $state(false)
  let recordingSeconds = $state(0)
  let webglSupported = $state(true)
  let liveFps = $state(0)

  let videoInputs: MediaDeviceInfo[] = $state([])
  let streamStats: StreamStats = $state({
    width: 0,
    height: 0,
    fps: 0,
    deviceLabel: 'Camera',
    deviceId: '',
  })
  let uvcCaps: UvcCapabilities = $state({})
  let fullscreenActive = $state(false)

  const camera = new CameraManager()
  const recorder = new VideoRecorderController()
  const stamper = new StampRenderer()
  let stampTimer: number | undefined
  // $state.raw so Svelte 5 effects always re-run when WebGL pipeline mounts/unmounts
  let pipeline: WebGLPipeline | null = $state.raw(null)
  let videoEl: HTMLVideoElement | null = $state(null)
  let canvasEl: HTMLCanvasElement | null = $state(null)
  let shellEl: HTMLDivElement | null = $state(null)
  let fileInputEl: HTMLInputElement | null = $state(null)
  let searchEl: HTMLInputElement | null = $state(null)
  let recordingInterval: number | undefined
  let autoStopTimeout: number | undefined
  let cancelThumbs: (() => void) | null = null
  let wheelCooldown = 0
  let wakeLock: WakeLockSentinel | null = null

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

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY)
      if (!raw) return
      const p = JSON.parse(raw)
      if (p.mode === 'photo' || p.mode === 'video') mode = p.mode
      if (p.facing === 'user' || p.facing === 'environment') facing = p.facing
      if (typeof p.audioEnabled === 'boolean') audioEnabled = p.audioEnabled
      if (typeof p.soundEnabled === 'boolean') soundEnabled = p.soundEnabled
      if (typeof p.fitFrame === 'boolean') fitFrame = p.fitFrame
      if (STAMP_OPTIONS.some(([v]) => v === p.stampMode)) {
        stampMode = p.stampMode as StampMode
      }
      if (p.flashMode === 'off' || p.flashMode === 'white' || p.flashMode === 'warm') flashMode = p.flashMode
      if (VIDEO_LIMITS.includes(p.maxVideoSeconds)) maxVideoSeconds = p.maxVideoSeconds
      if (typeof p.selectedPresetIndex === 'number' && RESOLUTION_PRESETS[p.selectedPresetIndex]) {
        selectedPresetIndex = p.selectedPresetIndex
      }
      if (typeof p.currentDeviceId === 'string') currentDeviceId = p.currentDeviceId
      if (Array.isArray(p.favorites)) {
        favorites = p.favorites.filter((x: unknown): x is string => typeof x === 'string')
      }
      if (p.quality && typeof p.quality === 'object') {
        quality = { ...DEFAULT_QUALITY, ...p.quality }
      }
      if (p.grade && typeof p.grade === 'object') {
        grade = { ...DEFAULT_GRADE, ...p.grade }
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
      soundEnabled,
      fitFrame,
      stampMode,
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
    announce(`Zoom ${clamped === Math.round(clamped) ? clamped : clamped.toFixed(1)}x`)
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

  function syncStamp() {
    const p = pipeline
    if (!p) return
    const changed = stamper.render({
      mode: stampMode,
      width: streamStats.width || 1280,
      height: streamStats.height || 720,
      isRecording,
      recordingSeconds,
      frameCount: galleryCount,
      stockName: activeLutEntry?.name,
      fps: streamStats.fps || activePreset().frameRate,
      isBw: isBwLut(activeLutEntry),
    })
    if (changed) {
      p.uploadStamp(stamper.getCanvas(), stampMode !== 'off')
    }
  }

  $effect(() => {
    void stampMode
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

  // Only tick the 1s stamp refresh when a burn-in stamp is active and tab is visible
  $effect(() => {
    const activeStamp = stampMode !== 'off'
    const ready = bootState === 'ready'
    if (!ready || !activeStamp) {
      window.clearInterval(stampTimer)
      stampTimer = undefined
      return
    }
    stampTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') syncStamp()
    }, 1000)
    return () => {
      window.clearInterval(stampTimer)
      stampTimer = undefined
    }
  })

  // Manage focus entry, restore, and Tab trap for review overlay dialog
  $effect(() => {
    const isOpen = reviewOpen && reviewItem !== null
    if (isOpen && !wasReviewOpen) {
      reviewPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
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

  // Non-blocking async thumbnail generation (2 LUTs per rAF slice after drawer slides open)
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

    stopThumbJob()
    cancelThumbs = scheduleThumbnailBatch({
      video: v,
      mirror,
      luts: list,
      existing: thumbUrls,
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

  function filenameFor(kind: Mode, mime: string) {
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
    return `${kind}${tag}-${timestamp()}.${ext}`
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
      pipeline.setSplitCompare(splitCompare, splitPos)
      pipeline.setLut(activeLutEntry)
      pipeline.setDigitalZoom(uvcCaps.zoom ? 1 : zoomValue)
      pipeline.startRenderLoop(videoEl)
      syncStamp()
    }
  }

  async function startCamera(preserveDevice = true) {
    destroyPipeline()
    bootState = 'loading'
    message = 'Starting camera'

    try {
      const stream = await camera.startVideo({
        deviceId: preserveDevice && currentDeviceId ? currentDeviceId : undefined,
        facing,
        preset: activePreset(),
      })

      videoInputs = await camera.listVideoDevices()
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

      if (audioEnabled) {
        try {
          await camera.enableAudio()
        } catch {
          audioEnabled = false
        }
      }

      bootState = 'ready'
      reviewOpen = false
      await tick()

      if (videoEl) {
        videoEl.srcObject = stream
        try {
          await videoEl.play()
        } catch {
          // autoplay gate
        }
        streamStats = camera.getStreamStats()
        uvcCaps = camera.getCapabilities()
      }

      if (canvasEl && videoEl) {
        mountPipeline()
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

  async function switchCamera() {
    if (bootState !== 'ready') return
    if (isRecording) {
      setNote('Stop recording first')
      return
    }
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
      const label = streamStats.deviceLabel || (facing === 'user' ? 'Front camera' : 'Rear camera')
      setNote(label)
      announce(`Switched to ${label}`)
    }
  }

  async function changeResolution(index: number) {
    if (isRecording) {
      setNote('Stop recording first')
      return
    }
    selectedPresetIndex = index
    if (bootState !== 'ready') return
    const ok = await camera.applyResolution(activePreset())
    if (ok) {
      await tick()
      streamStats = camera.getStreamStats()
      uvcCaps = camera.getCapabilities()
      pipeline?.resetHistory()
      setNote(`${streamStats.width}x${streamStats.height}`)
    } else {
      await startCamera(true)
    }
  }

  async function toggleAudio() {
    if (isRecording) {
      setNote('Stop recording first')
      return
    }
    audioEnabled = !audioEnabled
    if (!audioEnabled) {
      camera.stopAudio()
      announce('Microphone off')
      return
    }
    try {
      await camera.enableAudio()
      announce('Microphone on')
    } catch {
      audioEnabled = false
      setNote('Mic denied')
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
    setNote(flashMode === 'off' ? 'Flash off' : flashMode === 'white' ? 'Flash white' : 'Flash warm')
  }

  function cycleGrid() {
    gridMode = gridMode === 'off' ? 'thirds' : gridMode === 'thirds' ? 'crosshair' : 'off'
  }

  function triggerCaptureFeedback() {
    shutterFlash = false
    window.setTimeout(() => {
      shutterFlash = true
      window.setTimeout(() => (shutterFlash = false), 220)
    }, 0)

    if (soundEnabled) {
      try {
        const audioCtx = new AudioContext()
        const osc = audioCtx.createOscillator()
        const gain = audioCtx.createGain()
        osc.type = 'triangle'
        osc.frequency.value = 1150
        gain.gain.value = 0.015
        osc.connect(gain)
        gain.connect(audioCtx.destination)
        osc.start()
        osc.stop(audioCtx.currentTime + 0.035)
        osc.onended = () => void audioCtx.close()
      } catch {
        // ignored
      }
    }
  }

  async function capturePhoto() {
    if (bootState !== 'ready' || !videoEl || isCapturingBurst) return

    const useScreenFlash = flashMode !== 'off'
    if (useScreenFlash) {
      flashScreenActive = true
      await new Promise((r) => window.setTimeout(r, 320))
    }

    let blob: Blob | null = null
    let width = videoEl.videoWidth
    let height = videoEl.videoHeight
    let frames = 1

    try {
      if (webglSupported && pipeline) {
        if (quality.burstEnabled) {
          isCapturingBurst = true
          try {
            const res = await pipeline.captureBurstFrame(
              videoEl,
              quality.burstFrames,
              quality.captureFormat,
              quality.captureQuality
            )
            if (res) {
              blob = res.blob
              width = res.width
              height = res.height
              frames = res.frames
            }
          } finally {
            isCapturingBurst = false
          }
        } else {
          const res = await pipeline.captureSingleFrame(
            videoEl,
            quality.captureFormat,
            quality.captureQuality
          )
          if (res) {
            blob = res.blob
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
    }

    if (!blob) return
    triggerCaptureFeedback()

    const mime = blob.type || quality.captureFormat
    reviewItem = addGalleryItem('photo', blob, filenameFor('photo', mime), mime, {
      lutName: activeLutEntry?.name ?? 'Raw',
      width,
      height,
      burstFrames: frames > 1 ? frames : undefined,
    })
    reviewOpen = true
    if (frames > 1) setNote(`${frames}f stack`)
  }

  function clearRecordingTimers() {
    window.clearInterval(recordingInterval)
    window.clearTimeout(autoStopTimeout)
    recordingInterval = undefined
    autoStopTimeout = undefined
  }

  function startRecording() {
    if (bootState !== 'ready' || !canvasEl || isRecording) return

    const fps = streamStats.fps || activePreset().frameRate
    const rawTrack = camera.getVideoTrack()
    // Bypass canvas captureStream when pipeline is completely neutral so Raw video encodes straight from hardware
    const directVideoTrack =
      pipeline && pipeline.isNeutral() && stampMode === 'off' && rawTrack ? rawTrack : null
    const recWidth = directVideoTrack
      ? streamStats.width || canvasEl.width
      : canvasEl.width || streamStats.width
    const recHeight = directVideoTrack
      ? streamStats.height || canvasEl.height
      : canvasEl.height || streamStats.height

    const ok = recorder.start({
      canvas: canvasEl,
      audioTrack: audioEnabled ? camera.getAudioTrack() : null,
      fps,
      width: recWidth,
      height: recHeight,
      directVideoTrack,
      quality: quality.captureQuality,
      onStop: (result) => {
        clearRecordingTimers()
        isRecording = false
        pipeline?.setRecordingMode(false, isMobile)
        announce('Recording stopped')
        if (!result) return
        triggerCaptureFeedback()
        reviewItem = addGalleryItem(
          'video',
          result.blob,
          filenameFor('video', result.mime),
          result.mime,
          {
            lutName: activeLutEntry?.name ?? 'Raw',
            width: recWidth,
            height: recHeight,
          }
        )
        reviewOpen = true
      },
    })

    if (!ok) {
      setNote('Recording unavailable')
      return
    }

    isRecording = true
    announce('Recording started')
    pipeline?.setRecordingMode(true, isMobile)
    reviewOpen = false
    recordingSeconds = 0
    recordingInterval = window.setInterval(() => (recordingSeconds += 1), 1000)
    autoStopTimeout = window.setTimeout(() => recorder.stop(), maxVideoSeconds * 1000)
  }

  function runPrimaryAction() {
    if (mode === 'photo') void capturePhoto()
    else if (isRecording) recorder.stop()
    else startRecording()
  }

  function toggleFavorite(id: string) {
    favorites = favorites.includes(id) ? favorites.filter((f) => f !== id) : [id, ...favorites]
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
    if (uvcCaps.exposureMode?.modes.includes('continuous')) void applyUvc('exposureMode', 'continuous')
    if (uvcCaps.whiteBalanceMode?.modes.includes('continuous')) void applyUvc('whiteBalanceMode', 'continuous')
    if (uvcCaps.focusMode?.modes.includes('continuous')) void applyUvc('focusMode', 'continuous')
    setNote('Sensor auto')
  }

  async function handleCubeUpload(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    if (!file) return
    try {
      const entry = parseCubeLut(await file.text(), file.name.replace(/\.cube$/i, ''))
      if (!entry) {
        setNote('Invalid .cube')
        return
      }
      allLuts = [entry, ...allLuts]
      if (!lutCategories.includes('Custom')) lutCategories = ['Custom', ...lutCategories]
      selectedCategory = 'Custom'
      grade.lutId = entry.id
      pingBarrel()
    } finally {
      input.value = ''
    }
  }

  function downloadCapture(item: GalleryItem | null) {
    if (!item) return
    const link = document.createElement('a')
    link.href = item.url
    link.download = item.filename
    document.body.append(link)
    link.click()
    link.remove()
  }

  async function shareCapture(item: GalleryItem | null) {
    if (!item || !navigator.share) return
    const file = new File([item.blob], item.filename, { type: item.mime })
    if (!(navigator.canShare?.({ files: [file] }) ?? false)) return
    try {
      await navigator.share({ files: [file], title: item.filename })
    } catch {
      // canceled
    }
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
    if (mode === 'photo' && isRecording) recorder.stop()
  })

  onMount(async () => {
    loadSettings()
    const lutTask = loadLutCatalog()
      .then((cat) => {
        allLuts = cat.entries
        lutCategories = cat.categories
      })
      .catch(() => setNote('LUT pack failed'))

    await startCamera(true)
    await lutTask
    fullscreenActive = Boolean(document.fullscreenElement)
  })

  onDestroy(() => {
    stopThumbJob()
    window.clearInterval(stampTimer)
    window.clearTimeout(settingsSaveTimer)
    flushSettingsSave()
    clearRecordingTimers()
    window.clearTimeout(noteTimeout)
    window.clearTimeout(barrelTimeout)
    recorder.destroy()
    destroyPipeline()
    camera.stopAll()
    if (wakeLock) void wakeLock.release()
  })
</script>

<svelte:window
  onkeydown={handleKeydown}
  onvisibilitychange={() => { if (document.visibilityState === 'visible') void requestWakeLock() }}
  onfullscreenchange={() => (fullscreenActive = Boolean(document.fullscreenElement))}
/>

<main class="app">
  {#if bootState === 'ready'}
    <div
      bind:this={shellEl}
      class="camera-shell"
      role="region"
      aria-label="Camera viewfinder"
      onwheel={handleBarrelWheel}
      ontouchstart={handleTouchStart}
      ontouchmove={handleTouchMove}
      ontouchend={handleTouchEnd}
      ontouchcancel={handleTouchEnd}
    >
      <video bind:this={videoEl} autoplay playsinline muted></video>
      <canvas bind:this={canvasEl} class="filter-canvas" class:fit={fitFrame}></canvas>

      {#if stampMode !== 'filmframe' && stampMode !== 'cine'}
        <div class="bracket tl"></div>
        <div class="bracket tr"></div>
        <div class="bracket bl"></div>
        <div class="bracket br"></div>
      {/if}

      {#if gridMode !== 'off'}
        <div class="grid-overlay" class:thirds={gridMode === 'thirds'} class:crosshair={gridMode === 'crosshair'}></div>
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

    <!-- Top zone: quiet readout (left) + rare setup icons (right) -->
    <header class="top-zone">
      <div class="hud-readout">
        <strong>{String(galleryCount).padStart(2, '0')}</strong>
        {#if isRecording}
          <span class="jp-rec" aria-live="off">録画 {formatTimer(recordingSeconds)}</span>
        {:else}
          <span class="jp-chip">静止</span>
        {/if}
        <span class="hud-stock">{activeLutEntry ? activeLutEntry.name : 'Raw'}</span>
        {#if !isRecording && streamStats.height}
          <span class="hud-fps">{streamStats.height}p {liveFps || streamStats.fps || ''}fps</span>
        {/if}
        {#if videoInputs.length > 1}
          <button
            class="icon-btn hud-switch-btn"
            type="button"
            aria-disabled={isRecording}
            onclick={switchCamera}
            title={isRecording ? 'Stop recording first' : 'Switch camera'}
            aria-label="Switch camera"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M21 12a9 9 0 0 0-15.5-6.3L3 8" />
              <path d="M3 3v5h5" />
              <path d="M3 12a9 9 0 0 0 15.5 6.3L21 16" />
              <path d="M16 16h5v5" />
            </svg>
          </button>
        {/if}
      </div>

      <div class="top-icons" aria-label="Camera toggles">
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
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
          </svg>
        </button>

        <button
          class="icon-btn"
          class:active={gridMode !== 'off'}
          type="button"
          aria-pressed={gridMode !== 'off'}
          onclick={cycleGrid}
          title="Grid (G)"
          aria-label="Grid ({gridMode})"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <rect x="3" y="3" width="18" height="18" />
            <path d="M9 3v18M15 3v18M3 9h18M3 15h18" />
          </svg>
        </button>

        <button
          class="icon-btn"
          class:active={splitCompare}
          type="button"
          aria-pressed={splitCompare}
          onclick={() => (splitCompare = !splitCompare)}
          title="Compare A/B (\\)"
          aria-label="Compare"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <rect x="3" y="4" width="18" height="16" />
            <line x1="12" y1="2" x2="12" y2="22" />
          </svg>
        </button>

        <button
          class="icon-btn"
          class:active={quality.mirrorPreview}
          type="button"
          aria-pressed={quality.mirrorPreview}
          onclick={() => (quality.mirrorPreview = !quality.mirrorPreview)}
          title="Mirror (M)"
          aria-label="Mirror"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <path d="M12 3v18M8 7l-5 5 5 5zM16 7l5 5-5 5z" />
          </svg>
        </button>

        <button
          class="icon-btn hide-mobile"
          class:active={fitFrame}
          type="button"
          aria-pressed={fitFrame}
          onclick={() => (fitFrame = !fitFrame)}
          title={fitFrame ? 'Fill viewport' : 'Fit full sensor'}
          aria-label="Fit or fill"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <rect x="3" y="5" width="18" height="14" />
            <path d="M7 9h10v6H7z" stroke-dasharray="2 2" />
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
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            {#if fullscreenActive}
              <path d="M9 3v6H3M21 9h-6V3M3 15h6v6M15 21v-6h6" />
            {:else}
              <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
            {/if}
          </svg>
        </button>
      </div>
    </header>

    <!-- Desktop right-edge scroll-wheel lens barrel tick dial -->
    <div
      class="barrel-wrap"
      role="button"
      tabindex="0"
      aria-label="Cycle film stock (scroll or click)"
      aria-expanded={stocksOpen}
      aria-controls="stocks-drawer"
      title="Scroll to cycle stocks · click to open library"
      onwheel={(e) => { e.preventDefault(); e.stopPropagation(); cycleLut(e.deltaY > 0 ? 1 : -1) }}
      onclick={() => { stocksOpen = !stocksOpen; if (stocksOpen) toolsOpen = false }}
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

    <!-- Quick zoom presets (0.5x ultrawide when supported / 1x / 2x) -->
    {#if !stocksOpen && !toolsOpen}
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

    <!-- Bottom thumb zone: Captures + Stocks | Shutter | Mode + Tools -->
    <footer class="bottom-zone">
      <div class="b-group left">
        <button
          class="thumb-btn"
          type="button"
          disabled={!latestCapture}
          onclick={() => { if (latestCapture) galleryOpen = true }}
          aria-label="Open captures"
          title="Captures"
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
          onclick={() => { stocksOpen = !stocksOpen; if (stocksOpen) toolsOpen = false }}
          title="Film stocks (S)"
          aria-label="Film stocks"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <rect x="2" y="5" width="20" height="14" />
            <path d="M7 5v14M17 5v14" />
          </svg>
        </button>
      </div>

      <div class="b-group center">
        <span class="shutter-wing" aria-hidden="true"></span>
        <button
          class="shutter-reticle"
          class:video-mode={mode === 'video'}
          class:recording={isRecording}
          disabled={isCapturingBurst}
          type="button"
          onclick={runPrimaryAction}
          aria-label={mode === 'photo' ? 'Capture photo' : isRecording ? 'Stop recording' : 'Start recording'}
          title="Shutter (Space)"
        >
          <span class="shutter-dot"></span>
        </button>
        <span class="shutter-wing" aria-hidden="true"></span>
      </div>

      <div class="b-group right">
        <button
          class="icon-btn bordered"
          class:active={mode === 'video'}
          type="button"
          aria-pressed={mode === 'video'}
          onclick={() => (mode = mode === 'photo' ? 'video' : 'photo')}
          title={mode === 'photo' ? 'Switch to video (V)' : 'Switch to photo (V)'}
          aria-label={mode === 'photo' ? 'Switch to video mode' : 'Switch to photo mode'}
        >
          {#if mode === 'photo'}
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
              <path d="M23 19V7h-4l-2-3H7L5 7H1v12z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
          {:else}
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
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
          onclick={() => { toolsOpen = !toolsOpen; if (toolsOpen) stocksOpen = false }}
          title="Tools (I)"
          aria-label="Tools"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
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
        <button class="drawer-close" type="button" onclick={() => (stocksOpen = false)} aria-label="Close">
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
          onSelect={(id) => { grade.lutId = id; pingBarrel() }}
          onToggleFavorite={toggleFavorite}
        />
      </div>

      <div class="drawer-foot">
        <button class="flat-btn" type="button" onclick={() => { grade.lutId = null; pingBarrel() }}>Raw</button>
        <button class="flat-btn solid" type="button" onclick={() => fileInputEl?.click()}>Import .cube</button>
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
        <button class="drawer-close" type="button" onclick={() => (toolsOpen = false)} aria-label="Close">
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
              label="Intensity"
              bind:value={grade.lutIntensity}
              min={0}
              max={1.5}
              step={0.01}
              formatValue={(v) => `${Math.round(v * 100)}%`}
            />
          {/if}

          <RangeSlider label="Exposure" bind:value={grade.exposure} min={-2} max={2} step={0.05} bipolar formatValue={(v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} EV`} />
          <RangeSlider label="Contrast" bind:value={grade.contrast} min={-0.5} max={0.5} step={0.01} bipolar formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`} />
          <RangeSlider label="Shadows" bind:value={grade.shadows} min={-0.25} max={0.25} step={0.005} bipolar formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 200)}`} />
          <RangeSlider label="Highlights" bind:value={grade.highlights} min={-0.5} max={0.5} step={0.01} bipolar formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`} />
          <RangeSlider label="Saturation" bind:value={grade.saturation} min={-1} max={1} step={0.02} bipolar formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`} />
          <RangeSlider label="Warmth" bind:value={grade.temperature} min={-1} max={1} step={0.02} bipolar formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`} />
          <RangeSlider label="Tint" bind:value={grade.tint} min={-1} max={1} step={0.02} bipolar formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`} />

          <div class="section-rule">Texture</div>
          <RangeSlider label="Grain" bind:value={grade.grain} min={0} max={1} step={0.01} />
          {#if grade.grain > 0.01}
            <RangeSlider label="Grain size" bind:value={grade.grainSize} min={0.75} max={3.0} step={0.05} formatValue={(v) => `${v.toFixed(1)}px`} />
          {/if}
          <RangeSlider label="Halation" bind:value={grade.halation} min={0} max={1} step={0.01} />
          <RangeSlider label="Vignette" bind:value={grade.vignette} min={0} max={1} step={0.01} />

          <div class="ctrl-row">
            <span>VHS FX</span>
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

          <div class="section-rule">Watermark</div>
          <div class="seg-flat" role="group" aria-label="Watermark style">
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
        {:else}
          <div class="ctrl-row">
            <span>Resolution</span>
            <select
              class="flat-select"
              aria-label="Resolution"
              disabled={isRecording}
              title={isRecording ? 'Stop recording first' : 'Resolution'}
              value={selectedPresetIndex}
              onchange={(e) => changeResolution(Number((e.target as HTMLSelectElement).value))}
            >
              {#each RESOLUTION_PRESETS as preset, idx}
                <option value={idx}>{preset.label}</option>
              {/each}
            </select>
          </div>

          <div class="ctrl-row">
            <span>Flash</span>
            <div class="seg-flat" role="group" aria-label="Screen flash mode">
              {#each ['off', 'white', 'warm'] as f}
                <button
                  class:active={flashMode === f}
                  type="button"
                  aria-pressed={flashMode === f}
                  onclick={() => (flashMode = f as FlashMode)}
                >
                  {f}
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
                <select class="flat-select" aria-label="Burst frames" bind:value={quality.burstFrames}>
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
            <span>Microphone</span>
            <button
              class="flat-toggle"
              class:active={audioEnabled}
              type="button"
              role="switch"
              aria-checked={audioEnabled}
              aria-disabled={isRecording}
              title={isRecording ? 'Stop recording first' : 'Microphone'}
              onclick={toggleAudio}
              aria-label="Microphone"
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
            <span>Shutter sound</span>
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
            <span>Video limit</span>
            <select class="flat-select" aria-label="Video limit" bind:value={maxVideoSeconds}>
              {#each VIDEO_LIMITS as s}
                <option value={s}>{s}s</option>
              {/each}
            </select>
          </div>

          <div class="section-rule">GPU processing</div>
          <RangeSlider label="Temporal denoise" bind:value={quality.denoise} min={0} max={1} step={0.01} />
          <RangeSlider label="CAS sharpness" bind:value={quality.sharpness} min={0} max={1} step={0.01} />

          {#if uvcCaps.exposureCompensation || uvcCaps.colorTemperature || uvcCaps.focusDistance || uvcCaps.brightness || uvcCaps.contrast || uvcCaps.sharpness || uvcCaps.zoom || uvcCaps.iso}
            <div class="section-rule">Hardware sensor (UVC)</div>

            {#if uvcCaps.exposureCompensation}
              <RangeSlider
                label="Exposure"
                value={uvcCaps.exposureCompensation.value}
                min={uvcCaps.exposureCompensation.min}
                max={uvcCaps.exposureCompensation.max}
                step={uvcCaps.exposureCompensation.step}
                tag={uvcCaps.exposureMode ? (uvcCaps.exposureMode.value === 'continuous' ? 'auto' : 'man') : ''}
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
                tag={uvcCaps.whiteBalanceMode ? (uvcCaps.whiteBalanceMode.value === 'continuous' ? 'auto' : 'man') : ''}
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
                tag={uvcCaps.focusMode ? (uvcCaps.focusMode.value === 'continuous' ? 'auto' : 'man') : ''}
                onTagClick={() => cycleModeCap('focusMode', uvcCaps.focusMode)}
                formatValue={(v) => v.toFixed(2)}
                onChange={(v) => applyUvc('focusDistance', v)}
              />
            {/if}

            {#if uvcCaps.iso}
              <RangeSlider label="ISO" value={uvcCaps.iso.value} min={uvcCaps.iso.min} max={uvcCaps.iso.max} step={uvcCaps.iso.step} formatValue={(v) => `${Math.round(v)}`} onChange={(v) => applyUvc('iso', v)} />
            {/if}

            {#if uvcCaps.brightness}
              <RangeSlider label="Brightness" value={uvcCaps.brightness.value} min={uvcCaps.brightness.min} max={uvcCaps.brightness.max} step={uvcCaps.brightness.step} formatValue={(v) => `${Math.round(v)}`} onChange={(v) => applyUvc('brightness', v)} />
            {/if}

            {#if uvcCaps.contrast}
              <RangeSlider label="Contrast" value={uvcCaps.contrast.value} min={uvcCaps.contrast.min} max={uvcCaps.contrast.max} step={uvcCaps.contrast.step} formatValue={(v) => `${Math.round(v)}`} onChange={(v) => applyUvc('contrast', v)} />
            {/if}

            {#if uvcCaps.sharpness}
              <RangeSlider label="Sharpness" value={uvcCaps.sharpness.value} min={uvcCaps.sharpness.min} max={uvcCaps.sharpness.max} step={uvcCaps.sharpness.step} formatValue={(v) => `${Math.round(v)}`} onChange={(v) => applyUvc('sharpness', v)} />
            {/if}

            {#if uvcCaps.zoom}
              <RangeSlider label="Zoom" value={uvcCaps.zoom.value} min={uvcCaps.zoom.min} max={uvcCaps.zoom.max} step={uvcCaps.zoom.step} formatValue={(v) => `${v.toFixed(1)}x`} onChange={(v) => applyUvc('zoom', v)} />
            {/if}
          {/if}
        {/if}
      </div>

      <div class="drawer-foot">
        {#if toolsTab === 'film'}
          <button class="flat-btn" type="button" onclick={resetGrade}>Reset</button>
          <button class="flat-btn solid" type="button" onclick={() => (toolsOpen = false)}>Done</button>
        {:else}
          <button class="flat-btn" type="button" onclick={autoAllUvc}>Auto sensor</button>
          <button class="flat-btn solid" type="button" onclick={() => (toolsOpen = false)}>Done</button>
        {/if}
      </div>
    </aside>
  {:else}
    <section class="fallback">
      <div class="fallback-box">
        <p class="fallback-title">{bootState === 'loading' ? 'Starting camera' : 'Camera unavailable'}</p>
        <p class="fallback-msg">{message}</p>
        {#if bootState === 'blocked'}
          <p class="fallback-tip">Open browser site settings, allow Camera access, then tap Retry.</p>
        {/if}
        {#if bootState !== 'loading'}
          <button class="flat-btn solid" style="padding:0 20px;" type="button" onclick={() => startCamera(false)}>Retry</button>
        {/if}
      </div>
    </section>
  {/if}

  <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">{srAnnouncement}</div>

  {#if note}
    <div class="toast" role="status" aria-live="polite">{note}</div>
  {/if}

  {#if reviewOpen && reviewItem}
    <div bind:this={reviewOverlayEl} class="review-overlay" role="dialog" aria-modal="true" aria-label="Capture review">
      <div class="review-stage">
        {#if reviewItem.type === 'photo'}
          <img src={reviewItem.url} alt="Captured preview" />
        {:else}
          <!-- svelte-ignore a11y_media_has_caption -->
          <video src={reviewItem.url} controls playsinline></video>
        {/if}
      </div>
      <div class="review-bar">
        <button bind:this={reviewRetakeBtn} class="flat-btn" style="padding:0 18px;" type="button" onclick={() => (reviewOpen = false)}>Retake</button>
        <button class="flat-btn solid" style="padding:0 20px;" type="button" onclick={() => downloadCapture(reviewItem)}>Download</button>
        {#if typeof navigator.share === 'function'}
          <button class="flat-btn" style="padding:0 18px;" type="button" onclick={() => shareCapture(reviewItem)}>Share</button>
        {/if}
      </div>
    </div>
  {/if}

  <GalleryView open={galleryOpen} onClose={() => (galleryOpen = false)} />

  <div
    class="screen-flash"
    class:active={flashScreenActive}
    class:warm={flashMode === 'warm'}
    aria-hidden="true"
  ></div>
</main>
