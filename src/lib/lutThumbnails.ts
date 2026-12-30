import { untrack } from 'svelte'
import { getLoadedCatalog } from './lutCatalog'
import type { LutEntry } from './types'

// Compact thumbnail dimensions: ~2.3x fewer pixels than 144x81, stays sharp in drawer grids
const THUMB_W = 96
const THUMB_H = 54
const DEFAULT_CHUNK_SIZE = 2

let sampleCanvas: HTMLCanvasElement | null = null
let sampleCtx: CanvasRenderingContext2D | null = null
let paintCanvas: HTMLCanvasElement | null = null
let paintCtx: CanvasRenderingContext2D | null = null
let paintImgData: ImageData | null = null

function ensureCanvases() {
  if (!sampleCanvas) {
    sampleCanvas = document.createElement('canvas')
    sampleCanvas.width = THUMB_W
    sampleCanvas.height = THUMB_H
    sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true })
  }
  if (!paintCanvas) {
    paintCanvas = document.createElement('canvas')
    paintCanvas.width = THUMB_W
    paintCanvas.height = THUMB_H
    paintCtx = paintCanvas.getContext('2d')
    paintImgData = paintCtx?.createImageData(THUMB_W, THUMB_H) ?? null
  }
}

export function captureThumbSource(video: HTMLVideoElement, mirror: boolean): Uint8ClampedArray | null {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null
  ensureCanvases()
  if (!sampleCtx) return null

  const vw = video.videoWidth
  const vh = video.videoHeight
  const targetRatio = THUMB_W / THUMB_H
  const srcRatio = vw / vh
  let sx = 0
  let sy = 0
  let sw = vw
  let sh = vh

  if (srcRatio > targetRatio) {
    sw = vh * targetRatio
    sx = (vw - sw) / 2
  } else {
    sh = vw / targetRatio
    sy = (vh - sh) / 2
  }

  sampleCtx.save()
  if (mirror) {
    sampleCtx.translate(THUMB_W, 0)
    sampleCtx.scale(-1, 1)
  }
  sampleCtx.drawImage(video, sx, sy, sw, sh, 0, 0, THUMB_W, THUMB_H)
  sampleCtx.restore()

  return sampleCtx.getImageData(0, 0, THUMB_W, THUMB_H).data
}

export function renderLutThumbUrl(src: Uint8ClampedArray, entry: LutEntry | null): string | null {
  ensureCanvases()
  if (!paintCtx || !paintImgData || !paintCanvas) return null

  const dst = paintImgData.data
  if (!entry) {
    dst.set(src)
  } else {
    const catalog = getLoadedCatalog()
    const lut =
      entry.customRgb ?? (catalog ? catalog.binary.subarray(entry.offset, entry.offset + entry.length) : null)
    if (!lut) return null

    const s = entry.size
    const maxIdx = s - 1
    const s3 = s * 3
    const s2_3 = s * s * 3

    for (let i = 0; i < src.length; i += 4) {
      const rf = (src[i] / 255) * maxIdx
      const gf = (src[i + 1] / 255) * maxIdx
      const bf = (src[i + 2] / 255) * maxIdx

      const r0 = rf | 0
      const g0 = gf | 0
      const b0 = bf | 0
      const r1 = r0 < maxIdx ? r0 + 1 : maxIdx
      const g1 = g0 < maxIdx ? g0 + 1 : maxIdx
      const b1 = b0 < maxIdx ? b0 + 1 : maxIdx

      const dr = rf - r0
      const dg = gf - g0
      const db = bf - b0
      const ir = 1 - dr
      const ig = 1 - dg
      const ib = 1 - db

      const b0Off = b0 * s2_3
      const b1Off = b1 * s2_3
      const g0Off = g0 * s3
      const g1Off = g1 * s3
      const r0Off = r0 * 3
      const r1Off = r1 * 3

      const i000 = b0Off + g0Off + r0Off
      const i100 = b0Off + g0Off + r1Off
      const i010 = b0Off + g1Off + r0Off
      const i110 = b0Off + g1Off + r1Off
      const i001 = b1Off + g0Off + r0Off
      const i101 = b1Off + g0Off + r1Off
      const i011 = b1Off + g1Off + r0Off
      const i111 = b1Off + g1Off + r1Off

      for (let c = 0; c < 3; c++) {
        const c00 = lut[i000 + c] * ir + lut[i100 + c] * dr
        const c10 = lut[i010 + c] * ir + lut[i110 + c] * dr
        const c01 = lut[i001 + c] * ir + lut[i101 + c] * dr
        const c11 = lut[i011 + c] * ir + lut[i111 + c] * dr
        const c0 = c00 * ig + c10 * dg
        const c1 = c01 * ig + c11 * dg
        dst[i + c] = c0 * ib + c1 * db
      }
      dst[i + 3] = 255
    }
  }

  paintCtx.putImageData(paintImgData, 0, 0)
  return paintCanvas.toDataURL('image/jpeg', 0.68)
}

export interface ThumbnailBatchOptions {
  video: HTMLVideoElement
  mirror: boolean
  luts: LutEntry[]
  /**
   * Optional plain snapshot of already-generated IDs (Set / array).
   * Preferred over `existing` so callers never hand over reactive state.
   */
  existingIds?: Iterable<string>
  /** Legacy record input; snapshotted once (untracked) and never read reactively. */
  existing?: Record<string, string>
  /** Number of thumbnails rendered per idle slice (default 2). */
  chunkSize?: number
  onBatch: (updates: Record<string, string>) => void
  onDone?: () => void
  delayMs?: number
}

/**
 * Generates thumbnails for ALL supplied stocks in small idle/RAF slices so
 * opening the Film Stocks drawer never stalls the camera feed or UI. No hard
 * item cap: scrolling/filtering renders every visible stock progressively.
 */
export function scheduleThumbnailBatch(options: ThumbnailBatchOptions): () => void {
  let cancelled = false
  let rafId: number | null = null
  let timerId: number | null = null
  let idleId: number | null = null

  // Snapshot skipped IDs ONCE synchronously into a plain Set. Reading the
  // legacy `existing` record happens inside untrack() so it never establishes a
  // reactive dependency that would cancel/reschedule the batch on every update.
  const skipIds = new Set<string>()
  if (options.existingIds) {
    for (const id of options.existingIds) {
      if (typeof id === 'string' && id) skipIds.add(id)
    }
  }
  if (options.existing) {
    untrack(() => {
      const existing = options.existing
      if (!existing) return
      for (const key of Object.keys(existing)) {
        if (existing[key]) skipIds.add(key)
      }
    })
  }

  const chunkSize = Math.max(1, Math.round(options.chunkSize ?? DEFAULT_CHUNK_SIZE))

  const scheduleSlice = (fn: () => void) => {
    if (cancelled) return
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(
        () => {
          idleId = null
          if (!cancelled) fn()
        },
        { timeout: 120 },
      )
    } else {
      rafId = requestAnimationFrame(() => {
        rafId = null
        if (!cancelled) fn()
      })
    }
  }

  const start = () => {
    if (cancelled) return
    const src = captureThumbSource(options.video, options.mirror)
    if (!src) {
      options.onDone?.()
      return
    }

    // Queue every visible stock with no 32-item cap, deduping ids and skipping
    // already-generated thumbnails from the snapshot.
    const queue: Array<LutEntry | null> = []
    if (!skipIds.has('__raw__')) queue.push(null)
    const queuedIds = new Set<string>()
    for (const entry of options.luts) {
      if (!entry || queuedIds.has(entry.id) || skipIds.has(entry.id)) continue
      queuedIds.add(entry.id)
      queue.push(entry)
    }

    if (queue.length === 0) {
      options.onDone?.()
      return
    }

    let cursor = 0
    const step = () => {
      if (cancelled) return
      const chunk: Record<string, string> = {}
      const limit = Math.min(cursor + chunkSize, queue.length)
      while (cursor < limit) {
        const entry = queue[cursor++]
        const key = entry?.id ?? '__raw__'
        const url = renderLutThumbUrl(src, entry)
        if (url) chunk[key] = url
      }
      if (!cancelled && Object.keys(chunk).length > 0) {
        options.onBatch(chunk)
      }
      if (cancelled) return
      if (cursor < queue.length) {
        scheduleSlice(step)
      } else {
        options.onDone?.()
      }
    }

    scheduleSlice(step)
  }

  if (options.delayMs && options.delayMs > 0) {
    timerId = window.setTimeout(start, options.delayMs)
  } else {
    scheduleSlice(start)
  }

  return () => {
    cancelled = true
    if (timerId !== null) window.clearTimeout(timerId)
    if (rafId !== null) cancelAnimationFrame(rafId)
    if (idleId !== null && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleId)
    }
    timerId = null
    rafId = null
    idleId = null
  }
}
