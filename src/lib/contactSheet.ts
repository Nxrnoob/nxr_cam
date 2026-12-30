export interface ContactSheetItem {
  id: string
  url: string
  kind: 'photo' | 'video'
  createdAt: number
  label?: string
  ev?: number
}

export interface ContactSheetOptions {
  rollName?: string
  columns?: number
  maxWidth?: number
  format?: 'image/jpeg' | 'image/png'
  quality?: number
  filmStock?: string
  showEv?: boolean
  fit?: 'cover' | 'contain'
}

interface LoadedThumb {
  item: ContactSheetItem
  source: CanvasImageSource | null
  width: number
  height: number
  cleanup: () => void
}

const MAX_CANVAS_WIDTH = 3200
const MAX_CANVAS_PIXELS = 16_000_000

const BASE_COLOR = '#09090b'
const WELL_COLOR = '#111114'
const AMBER = '#e08e36'
const AMBER_DIM = '#a86a28'
const TEXT_MUTED = '#71717a'

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.max(0, Math.min(r, w * 0.5, h * 0.5))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

function formatRollDate(ts: number): string {
  const d = new Date(Number.isFinite(ts) ? ts : Date.now())
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}.${m}.${day}`
}

function formatEv(ev?: number): string {
  if (!Number.isFinite(ev)) return ''
  const v = ev as number
  if (Math.abs(v) < 0.005) return 'EV 0.0'
  return `EV ${v > 0 ? '+' : ''}${v.toFixed(1)}`
}

async function loadImageThumb(item: ContactSheetItem, resizeWidth = 1200): Promise<LoadedThumb> {
  if (typeof createImageBitmap === 'function') {
    try {
      const response = await fetch(item.url)
      const bitmap = await createImageBitmap(await response.blob(), { resizeWidth })
      return { item, source: bitmap, width: bitmap.width, height: bitmap.height, cleanup: () => bitmap.close() }
    } catch { /* Use an image element when bitmap decoding is unavailable. */ }
  }
  return new Promise((resolve) => {
    const img = new Image()
    img.decoding = 'async'
    img.crossOrigin = 'anonymous'

    let settled = false
    const timer = window.setTimeout(() => done(false), 6000)

    const cleanup = () => {
      img.onload = null
      img.onerror = null
      img.src = ''
    }

    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      if (ok && img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve({
          item,
          source: img,
          width: img.naturalWidth,
          height: img.naturalHeight,
          cleanup,
        })
      } else {
        cleanup()
        resolve({ item, source: null, width: 0, height: 0, cleanup: () => {} })
      }
    }

    img.onload = () => done(true)
    img.onerror = () => done(false)
    img.src = item.url
  })
}

function loadVideoThumb(item: ContactSheetItem): Promise<LoadedThumb> {
  return new Promise((resolve) => {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'metadata'
    video.crossOrigin = 'anonymous'

    let settled = false
    const timer = window.setTimeout(() => done(false), 6000)

    const cleanup = () => {
      video.onloadeddata = null
      video.onseeked = null
      video.onerror = null
      video.removeAttribute('src')
      video.load()
    }

    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      if (ok && video.videoWidth > 0 && video.videoHeight > 0) {
        resolve({
          item,
          source: video,
          width: video.videoWidth,
          height: video.videoHeight,
          cleanup,
        })
      } else {
        cleanup()
        resolve({ item, source: null, width: 0, height: 0, cleanup: () => {} })
      }
    }

    video.onerror = () => done(false)
    video.onloadeddata = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        if (video.currentTime < 0.01 && Number.isFinite(video.duration) && video.duration > 0.2) {
          video.onseeked = () => done(true)
          try {
            video.currentTime = Math.min(0.1, video.duration * 0.1)
            return
          } catch {
            // Fall through to current frame
          }
        }
        done(true)
      }
    }
    video.src = item.url
  })
}

function drawFitted(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  fit: 'cover' | 'contain'
) {
  const srcRatio = srcW / srcH
  const dstRatio = dw / dh

  if (fit === 'cover') {
    let sx = 0
    let sy = 0
    let sw = srcW
    let sh = srcH
    if (srcRatio > dstRatio) {
      sw = srcH * dstRatio
      sx = (srcW - sw) * 0.5
    } else {
      sh = srcW / dstRatio
      sy = (srcH - sh) * 0.5
    }
    ctx.drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh)
  } else {
    let rw = dw
    let rh = dh
    let rx = dx
    let ry = dy
    if (srcRatio > dstRatio) {
      rh = dw / srcRatio
      ry = dy + (dh - rh) * 0.5
    } else {
      rw = dh * srcRatio
      rx = dx + (dw - rw) * 0.5
    }
    ctx.drawImage(source, 0, 0, srcW, srcH, rx, ry, rw, rh)
  }
}

function drawSprocketRow(
  ctx: CanvasRenderingContext2D,
  xStart: number,
  xEnd: number,
  y: number,
  holeW: number,
  holeH: number,
  pitch: number,
  radius: number
) {
  for (let x = xStart; x + holeW <= xEnd; x += pitch) {
    roundedRectPath(ctx, x, y, holeW, holeH, radius)
    ctx.fillStyle = '#030304'
    ctx.fill()
    ctx.strokeStyle = '#1f1f24'
    ctx.lineWidth = 1
    ctx.stroke()
  }
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  format: 'image/jpeg' | 'image/png',
  quality: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob)
        else reject(new Error('Failed to encode contact sheet'))
      },
      format,
      format === 'image/jpeg' ? quality : undefined
    )
  })
}

/**
 * Generates a darkroom 35mm contact-sheet proof image with sprocket perforations
 * and amber edge markings. Caps canvas dimensions for mobile RAM safety.
 */
export async function renderContactSheet(
  items: ContactSheetItem[],
  opts: ContactSheetOptions = {}
): Promise<Blob> {
  if (items.length === 0) {
    throw new Error('Cannot render an empty contact sheet')
  }

  const columns = Math.max(1, Math.min(6, Math.round(opts.columns ?? 4)))
  const rows = Math.ceil(items.length / columns)
  const requestedWidth = Math.min(MAX_CANVAS_WIDTH, Math.max(800, Math.round(opts.maxWidth ?? 2400)))
  const format = opts.format ?? 'image/jpeg'
  const quality = Math.max(0.6, Math.min(0.98, opts.quality ?? 0.9))
  const fit = opts.fit ?? 'cover'
  const rollName = (opts.rollName || 'ROLL 01').toUpperCase().slice(0, 32)
  const filmStock = (opts.filmStock || 'KODAK SAFETY').toUpperCase().slice(0, 24)
  const firstDate = formatRollDate(items[0].createdAt)
  const lastDate = formatRollDate(items[items.length - 1].createdAt)
  const dateRange = firstDate === lastDate ? firstDate : `${firstDate} - ${lastDate}`

  // Logical layout at 1.0 scale relative to requestedWidth
  const outerPadX = Math.round(requestedWidth * 0.035)
  const headerH = Math.round(requestedWidth * 0.075)
  const footerH = Math.round(requestedWidth * 0.04)
  const stripGapY = Math.round(requestedWidth * 0.022)
  const stripPadX = Math.round(requestedWidth * 0.018)
  const frameGap = Math.round(requestedWidth * 0.014)

  const innerW = requestedWidth - outerPadX * 2 - stripPadX * 2
  const frameW = Math.floor((innerW - frameGap * (columns - 1)) / columns)
  const frameH = Math.round(frameW * (2 / 3)) // classic 35mm 3:2 frame gate

  const edgeTextH = Math.round(Math.max(20, frameW * 0.058))
  const holeH = Math.round(Math.max(16, frameW * 0.068))
  const holeW = Math.round(holeH * 0.72)
  const holePitch = Math.round(holeW * 2.15)
  const stripPadTop = Math.round(holeH * 0.42)
  const stripPadMid = Math.round(holeH * 0.36)
  const stripH = stripPadTop + edgeTextH + holeH + stripPadMid + frameH + stripPadMid + holeH + edgeTextH + stripPadTop

  const logicalH = headerH + rows * stripH + Math.max(0, rows - 1) * stripGapY + footerH

  // Guard against mobile GPU/RAM canvas area limits (especially iOS Safari).
  let scale = 1
  if (requestedWidth * logicalH > MAX_CANVAS_PIXELS) {
    scale = Math.sqrt(MAX_CANVAS_PIXELS / (requestedWidth * logicalH))
  }
  scale *= 0.999
  const canvasW = Math.max(1, Math.floor(requestedWidth * scale))
  const canvasH = Math.max(1, Math.floor(logicalH * scale))

  let canvas: HTMLCanvasElement | null = null
  try {
    canvas = document.createElement('canvas')
    canvas.width = canvasW
    canvas.height = canvasH
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) throw new Error('Could not acquire 2D context for contact sheet')

    ctx.scale(scale, scale)

    // Matte darkroom film base
    ctx.fillStyle = BASE_COLOR
    ctx.fillRect(0, 0, requestedWidth, logicalH)

    // Subtle film-sheet header
    const monoFont = '"JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace'
    const headerFontSize = Math.max(14, Math.round(requestedWidth * 0.014))
    ctx.font = `600 ${headerFontSize}px ${monoFont}`
    ctx.textBaseline = 'middle'
    ctx.fillStyle = AMBER
    ctx.textAlign = 'left'
    ctx.fillText(`NXR_CAM  ·  ${rollName}`, outerPadX, headerH * 0.5)

    ctx.font = `500 ${Math.max(11, Math.round(headerFontSize * 0.78))}px ${monoFont}`
    ctx.fillStyle = TEXT_MUTED
    ctx.textAlign = 'right'
    ctx.fillText(`${dateRange}  ·  ${items.length} EXP`, requestedWidth - outerPadX, headerH * 0.5)

    ctx.fillStyle = '#1d1d22'
    ctx.fillRect(outerPadX, headerH - Math.round(requestedWidth * 0.012), requestedWidth - outerPadX * 2, 1)

    const edgeFontSize = Math.max(10, Math.round(edgeTextH * 0.58))
    const holeRadius = Math.max(3, Math.round(holeW * 0.22))

    for (let row = 0; row < rows; row++) {
      const stripY = headerH + row * (stripH + stripGapY)
      const stripX = outerPadX
      const stripW = requestedWidth - outerPadX * 2

      // Strip film stock band
      ctx.fillStyle = '#0c0c0f'
      ctx.fillRect(stripX, stripY, stripW, stripH)
      ctx.strokeStyle = '#19191e'
      ctx.lineWidth = 1
      ctx.strokeRect(stripX + 0.5, stripY + 0.5, stripW - 1, stripH - 1)

      const topTextY = stripY + stripPadTop + edgeTextH * 0.5
      const topHoleY = stripY + stripPadTop + edgeTextH
      const frameY = topHoleY + holeH + stripPadMid
      const botHoleY = frameY + frameH + stripPadMid
      const botTextY = botHoleY + holeH + edgeTextH * 0.5

      // Amber top edge rebate markings
      ctx.font = `600 ${edgeFontSize}px ${monoFont}`
      ctx.fillStyle = AMBER_DIM
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'left'
      ctx.fillText(`${filmStock}   ${rollName}`, stripX + stripPadX, topTextY)
      ctx.textAlign = 'right'
      ctx.fillText(firstDate, stripX + stripW - stripPadX, topTextY)

      // KS-1870 sprocket perforations along top & bottom edges
      const perfStart = stripX + stripPadX
      const perfEnd = stripX + stripW - stripPadX
      drawSprocketRow(ctx, perfStart, perfEnd, topHoleY, holeW, holeH, holePitch, holeRadius)
      drawSprocketRow(ctx, perfStart, perfEnd, botHoleY, holeW, holeH, holePitch, holeRadius)

      for (let col = 0; col < columns; col++) {
        const idx = row * columns + col
        if (idx >= items.length) break
        const entry = items[idx].kind === 'video'
          ? await loadVideoThumb(items[idx])
          : await loadImageThumb(items[idx], Math.max(320, Math.round(frameW * 1.5)))
        const fx = stripX + stripPadX + col * (frameW + frameGap)

        // Frame well
        roundedRectPath(ctx, fx, frameY, frameW, frameH, Math.max(3, Math.round(frameW * 0.012)))
        ctx.fillStyle = WELL_COLOR
        ctx.fill()

        ctx.save()
        roundedRectPath(ctx, fx, frameY, frameW, frameH, Math.max(3, Math.round(frameW * 0.012)))
        ctx.clip()

        try {
        if (entry.source && entry.width > 0 && entry.height > 0) {
          drawFitted(ctx, entry.source, entry.width, entry.height, fx, frameY, frameW, frameH, fit)
        } else {
          // Graceful fallback frame marker if decode fails
          ctx.fillStyle = '#141418'
          ctx.fillRect(fx, frameY, frameW, frameH)
          ctx.strokeStyle = '#2d2d35'
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.moveTo(fx + frameW * 0.35, frameY + frameH * 0.35)
          ctx.lineTo(fx + frameW * 0.65, frameY + frameH * 0.65)
          ctx.moveTo(fx + frameW * 0.65, frameY + frameH * 0.35)
          ctx.lineTo(fx + frameW * 0.35, frameY + frameH * 0.65)
          ctx.stroke()
        }
        } finally { entry.cleanup() }

        // Minimal video indicator tag (no emoji)
        if (entry.item.kind === 'video') {
          const pad = Math.max(6, Math.round(frameW * 0.025))
          const badgeH = Math.max(16, Math.round(frameH * 0.095))
          const badgeW = Math.round(badgeH * 2.55)
          ctx.fillStyle = 'rgba(8, 8, 9, 0.78)'
          ctx.fillRect(fx + pad, frameY + pad, badgeW, badgeH)
          ctx.fillStyle = '#ef4444'
          ctx.beginPath()
          ctx.arc(fx + pad + badgeH * 0.42, frameY + pad + badgeH * 0.5, badgeH * 0.17, 0, Math.PI * 2)
          ctx.fill()
          ctx.fillStyle = '#f4f4f5'
          ctx.font = `600 ${Math.max(9, Math.round(badgeH * 0.52))}px ${monoFont}`
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.fillText('VID', fx + pad + badgeH * 0.8, frameY + pad + badgeH * 0.53)
        }

        ctx.restore()

        // Hairline exposure gate outline
        roundedRectPath(ctx, fx, frameY, frameW, frameH, Math.max(3, Math.round(frameW * 0.012)))
        ctx.strokeStyle = '#222228'
        ctx.lineWidth = 1
        ctx.stroke()

        // Bottom frame number marking: ▸ 01A
        const frameNum = String(idx + 1).padStart(2, '0')
        ctx.font = `600 ${edgeFontSize}px ${monoFont}`
        ctx.fillStyle = AMBER
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(`▸ ${frameNum}A`, fx + 2, botTextY)

        // Optional right-aligned label / EV readout
        const rightParts: string[] = []
        if (entry.item.label) rightParts.push(entry.item.label.toUpperCase().slice(0, 14))
        if (opts.showEv !== false && Number.isFinite(entry.item.ev)) {
          const evTxt = formatEv(entry.item.ev)
          if (evTxt) rightParts.push(evTxt)
        }
        if (rightParts.length > 0) {
          ctx.font = `500 ${Math.max(9, Math.round(edgeFontSize * 0.86))}px ${monoFont}`
          ctx.fillStyle = AMBER_DIM
          ctx.textAlign = 'right'
          ctx.fillText(rightParts.join(' · '), fx + frameW - 2, botTextY)
        }
      }
    }

    // Subtle darkroom footer mark
    ctx.font = `500 ${Math.max(10, Math.round(headerFontSize * 0.68))}px ${monoFont}`
    ctx.fillStyle = '#52525b'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('PROOF SHEET · PRINTED IN BROWSER · NXR_CAM', requestedWidth * 0.5, logicalH - footerH * 0.5)

    return await canvasToBlob(canvas, format, quality)
  } finally {
    // Release backing store immediately for mobile RAM safety.
    if (canvas) { canvas.width = 0; canvas.height = 0 }
  }
}
