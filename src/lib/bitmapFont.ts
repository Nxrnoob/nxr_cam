/**
 * Zero-dependency 5×7 pixel ROM font atlas & geometric OSD icons styled after
 * Sony/JVC/Panasonic NTSC character-generator ICs. All primitives render as
 * integer-snapped nearest-neighbor blocks with an optional 1px solid key edge
 * (`#080809`) so overlays stay razor-sharp with zero cross-OS font drift.
 */

export const BITMAP_GLYPH_COLS = 5
export const BITMAP_GLYPH_ROWS = 7

/** 5-bit row masks (bit 4 = leftmost pixel, bit 0 = rightmost pixel). */
const GLYPHS: Record<string, readonly number[]> = {
  ' ': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],

  // Digits 0-9
  '0': [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  '3': [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],

  // Uppercase A-Z (lowercase folds to uppercase at draw time)
  A: [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  B: [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
  C: [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  D: [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
  E: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  F: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
  G: [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01111],
  H: [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  I: [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  J: [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
  K: [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  L: [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
  M: [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  N: [0b10001, 0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001],
  O: [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  P: [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
  Q: [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
  R: [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
  S: [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
  T: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
  U: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  V: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  W: [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
  X: [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
  Y: [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
  Z: [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],

  // Punctuation & symbols
  ':': [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
  '.': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
  '-': [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
  '/': [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
  "'": [0b00100, 0b00100, 0b01000, 0b00000, 0b00000, 0b00000, 0b00000],
  '+': [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
  '×': [0b00000, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b00000],
  '#': [0b01010, 0b01010, 0b11111, 0b01010, 0b11111, 0b01010, 0b01010],
  '(': [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
  ')': [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
  '[': [0b01110, 0b01000, 0b01000, 0b01000, 0b01000, 0b01000, 0b01110],
  ']': [0b01110, 0b00010, 0b00010, 0b00010, 0b00010, 0b00010, 0b01110],
  '%': [0b11001, 0b11010, 0b00010, 0b00100, 0b01000, 0b01011, 0b10011],
}

const FALLBACK_GLYPH: readonly number[] = [0b01110, 0b10001, 0b00010, 0b00100, 0b00000, 0b00100, 0b00000]

const REC_DOT_MASK: readonly number[] = [
  0b01110,
  0b11111,
  0b11111,
  0b11111,
  0b01110,
]

const PLAY_TRIANGLE_MASK: readonly number[] = [
  0b10000,
  0b11000,
  0b11100,
  0b11110,
  0b11100,
  0b11000,
  0b10000,
]

const PAUSE_BARS_MASK: readonly number[] = [
  0b11011,
  0b11011,
  0b11011,
  0b11011,
  0b11011,
  0b11011,
  0b11011,
]

export interface BitmapTextOptions {
  /** Solid 1px OSD key/outline color. Defaults to `#080809`. Pass `''` to disable. */
  outlineColor?: string
  align?: 'left' | 'center' | 'right'
  /** Inter-glyph spacing in font pixels (defaults to 1). */
  spacing?: number
}

function getGlyph(ch: string): readonly number[] {
  const direct = GLYPHS[ch]
  if (direct) return direct
  const upper = ch.toUpperCase()
  return GLYPHS[upper] ?? FALLBACK_GLYPH
}

function drawBitmask(
  ctx: CanvasRenderingContext2D,
  mask: readonly number[],
  cols: number,
  x: number,
  y: number,
  scale: number,
  color: string,
  outlineColor: string
) {
  const s = Math.max(1, Math.round(scale))
  const ox = Math.round(x)
  const oy = Math.round(y)
  const topBit = 1 << (cols - 1)

  if (outlineColor) {
    ctx.fillStyle = outlineColor
    for (let r = 0; r < mask.length; r++) {
      const row = mask[r]
      if (!row) continue
      const py = oy + r * s
      for (let c = 0; c < cols; c++) {
        if (row & (topBit >> c)) {
          ctx.fillRect(ox + c * s - s, py - s, s * 3, s * 3)
        }
      }
    }
  }

  ctx.fillStyle = color
  for (let r = 0; r < mask.length; r++) {
    const row = mask[r]
    if (!row) continue
    const py = oy + r * s
    for (let c = 0; c < cols; c++) {
      if (row & (topBit >> c)) {
        ctx.fillRect(ox + c * s, py, s, s)
      }
    }
  }
}

/** Measures rendered width in canvas pixels for the given integer-snapped `pixelScale`. */
export function measureBitmapText(text: string, pixelScale: number, spacing = 1): number {
  if (!text) return 0
  const s = Math.max(1, Math.round(pixelScale))
  const gap = Math.max(0, Math.round(spacing))
  return (text.length * BITMAP_GLYPH_COLS + (text.length - 1) * gap) * s
}

/**
 * Draws crisp nearest-neighbor 5×7 pixel text aligned at top-y (`y`) with an
 * authentic 1px solid `#080809` NTSC character-generator key edge.
 */
export function drawBitmapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  pixelScale: number,
  color: string,
  opts?: BitmapTextOptions
) {
  if (!text) return
  const s = Math.max(1, Math.round(pixelScale))
  const spacing = opts?.spacing ?? 1
  const gap = Math.max(0, Math.round(spacing))
  const pitch = (BITMAP_GLYPH_COLS + gap) * s
  const outlineColor = opts?.outlineColor === undefined ? '#080809' : opts.outlineColor
  const align = opts?.align ?? 'left'

  const totalW = measureBitmapText(text, s, gap)
  let startX = Math.round(x)
  if (align === 'right') startX -= totalW
  else if (align === 'center') startX -= Math.round(totalW / 2)
  const startY = Math.round(y)

  ctx.save()
  ctx.shadowBlur = 0
  ctx.shadowColor = 'transparent'
  ctx.imageSmoothingEnabled = false

  // Pass 1: full 1-pixel solid key edge so neighboring glyph outlines merge cleanly
  if (outlineColor) {
    ctx.fillStyle = outlineColor
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === ' ') continue
      const mask = getGlyph(ch)
      const gx = startX + i * pitch
      for (let r = 0; r < BITMAP_GLYPH_ROWS; r++) {
        const row = mask[r]
        if (!row) continue
        const py = startY + r * s
        for (let c = 0; c < BITMAP_GLYPH_COLS; c++) {
          if (row & (0b10000 >> c)) {
            ctx.fillRect(gx + c * s - s, py - s, s * 3, s * 3)
          }
        }
      }
    }
  }

  // Pass 2: sharp foreground glyph pixels
  ctx.fillStyle = color
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === ' ') continue
    const mask = getGlyph(ch)
    const gx = startX + i * pitch
    for (let r = 0; r < BITMAP_GLYPH_ROWS; r++) {
      const row = mask[r]
      if (!row) continue
      const py = startY + r * s
      for (let c = 0; c < BITMAP_GLYPH_COLS; c++) {
        if (row & (0b10000 >> c)) {
          ctx.fillRect(gx + c * s, py, s, s)
        }
      }
    }
  }

  ctx.restore()
}

/** 5×5 stepped pixel record indicator centered vertically inside a 7-row glyph box. */
export function drawRecDot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  pixelScale: number,
  color: string,
  outlineColor = '#080809'
) {
  const s = Math.max(1, Math.round(pixelScale))
  ctx.save()
  ctx.shadowBlur = 0
  ctx.imageSmoothingEnabled = false
  drawBitmask(ctx, REC_DOT_MASK, 5, x, y + s, s, color, outlineColor)
  ctx.restore()
}

/** 5×7 stepped pixel play triangle aligned to a 7-row glyph box. */
export function drawPlayTriangle(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  pixelScale: number,
  color: string,
  outlineColor = '#080809'
) {
  const s = Math.max(1, Math.round(pixelScale))
  ctx.save()
  ctx.shadowBlur = 0
  ctx.imageSmoothingEnabled = false
  drawBitmask(ctx, PLAY_TRIANGLE_MASK, 5, x, y, s, color, outlineColor)
  ctx.restore()
}

/** 5×7 stepped pixel pause/standby bars aligned to a 7-row glyph box. */
export function drawPauseBars(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  pixelScale: number,
  color: string,
  outlineColor = '#080809'
) {
  const s = Math.max(1, Math.round(pixelScale))
  ctx.save()
  ctx.shadowBlur = 0
  ctx.imageSmoothingEnabled = false
  drawBitmask(ctx, PAUSE_BARS_MASK, 5, x, y, s, color, outlineColor)
  ctx.restore()
}

/**
 * 12×7 pixel MiniDV camcorder battery icon with 3 discrete charge bars and
 * positive terminal nub, outlined with the matching 1px OSD key edge.
 */
export function drawBatteryIcon(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  pixelScale: number,
  level = 0.78,
  color = '#f2f2ee',
  outlineColor = '#080809'
) {
  const s = Math.max(1, Math.round(pixelScale))
  const clamped = Math.max(0, Math.min(1, level))
  const bars = clamped <= 0.08 ? 0 : clamped <= 0.34 ? 1 : clamped <= 0.67 ? 2 : 3

  // 12-bit row mask: 11px battery body + 1px positive nub on right (rows 2..4)
  const b1 = bars >= 1 ? 0b001100000000 : 0
  const b2 = bars >= 2 ? 0b000001100000 : 0
  const b3 = bars >= 3 ? 0b000000001100 : 0
  const mid = 0b100000000010 | b1 | b2 | b3
  const midNub = mid | 0b000000000001
  const border = 0b111111111110

  const mask = [
    border,
    0b100000000010,
    midNub,
    midNub,
    midNub,
    0b100000000010,
    border,
  ]

  ctx.save()
  ctx.shadowBlur = 0
  ctx.imageSmoothingEnabled = false
  drawBitmask(ctx, mask, 12, x, y, s, color, outlineColor)
  ctx.restore()
}
