export type RecipeStampMode =
  | 'off'
  | 'date'
  | 'datetime'
  | 'timecode'
  | 'camcorder'
  | 'vhs'
  | 'filmframe'
  | 'cine'

export type RecipeStampDateFormat = 'ymd' | 'dmy' | 'iso'

/** Self-compatible subset matching src/lib/types.ts GradeParams. */
export interface RecipeGrade {
  lutId: string | null
  lutIntensity: number
  exposure: number
  contrast: number
  shadows: number
  highlights: number
  saturation: number
  temperature: number
  tint: number
  grain: number
  grainSize: number
  halation: number
  vignette: number
  vhsEffect: boolean
  gateWeave?: number
}

export interface RecipePayload {
  v: 1
  name: string
  lutId: string | null
  grade: RecipeGrade
  stampMode: RecipeStampMode
  stampDateFormat?: RecipeStampDateFormat
}

const HASH_PREFIX = '#recipe='
const MAX_ENCODED_LEN = 16_384

const VALID_STAMP_MODES = new Set<RecipeStampMode>([
  'off',
  'date',
  'datetime',
  'timecode',
  'camcorder',
  'vhs',
  'filmframe',
  'cine',
])

const VALID_DATE_FORMATS = new Set<RecipeStampDateFormat>(['ymd', 'dmy', 'iso'])

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const clamped = Math.max(min, Math.min(max, value))
  return Math.round(clamped * 1000) / 1000
}

function sanitizeString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, maxLen)
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9\-_]+$/.test(input)) return null
  try {
    const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4)
    const binary = atob(padded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

function sanitizeGrade(raw: unknown, fallbackLutId: string | null): RecipeGrade | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const g = raw as Record<string, unknown>
  const lutId = g.lutId === null ? null : (sanitizeString(g.lutId, 128) ?? fallbackLutId)

  return {
    lutId,
    lutIntensity: clampNum(g.lutIntensity, 0, 1.5, 1.0),
    exposure: clampNum(g.exposure, -2, 2, 0),
    contrast: clampNum(g.contrast, -0.5, 0.5, 0),
    shadows: clampNum(g.shadows, -0.25, 0.25, 0),
    highlights: clampNum(g.highlights, -0.5, 0.5, 0),
    saturation: clampNum(g.saturation, -1, 1, 0),
    temperature: clampNum(g.temperature, -1, 1, 0),
    tint: clampNum(g.tint, -1, 1, 0),
    grain: clampNum(g.grain, 0, 1, 0),
    grainSize: clampNum(g.grainSize, 0.5, 3.0, 1.25),
    halation: clampNum(g.halation, 0, 1, 0),
    vignette: clampNum(g.vignette, 0, 1, 0),
    vhsEffect: typeof g.vhsEffect === 'boolean' ? g.vhsEffect : false,
    gateWeave: clampNum(g.gateWeave, 0, 1, 0),
  }
}

function validateRecipeObject(raw: unknown): RecipePayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  if (obj.v !== undefined && obj.v !== 1) return null

  const name = sanitizeString(obj.name, 64) ?? 'Untitled Recipe'
  const lutId = obj.lutId === null ? null : sanitizeString(obj.lutId, 128)
  const grade = sanitizeGrade(obj.grade, lutId)
  if (!grade) return null

  const stampMode: RecipeStampMode =
    typeof obj.stampMode === 'string' && VALID_STAMP_MODES.has(obj.stampMode as RecipeStampMode)
      ? (obj.stampMode as RecipeStampMode)
      : 'off'

  const payload: RecipePayload = {
    v: 1,
    name,
    lutId: lutId ?? grade.lutId,
    grade: { ...grade, lutId: lutId ?? grade.lutId },
    stampMode,
  }

  if (
    typeof obj.stampDateFormat === 'string' &&
    VALID_DATE_FORMATS.has(obj.stampDateFormat as RecipeStampDateFormat)
  ) {
    payload.stampDateFormat = obj.stampDateFormat as RecipeStampDateFormat
  }

  return payload
}

/** Build a sanitized, clamped RecipePayload. */
export function buildRecipePayload(
  name: string,
  lutId: string | null,
  grade: RecipeGrade,
  stampMode: RecipeStampMode,
  stampDateFormat?: RecipeStampDateFormat
): RecipePayload {
  const safe = validateRecipeObject({
    v: 1,
    name,
    lutId,
    grade,
    stampMode,
    stampDateFormat,
  })
  if (safe) return safe

  return {
    v: 1,
    name: sanitizeString(name, 64) ?? 'Untitled Recipe',
    lutId: lutId ? lutId.slice(0, 128) : null,
    grade: {
      lutId: lutId ? lutId.slice(0, 128) : null,
      lutIntensity: 1,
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
      vhsEffect: false,
      gateWeave: 0,
    },
    stampMode: 'off',
    ...(stampDateFormat && VALID_DATE_FORMATS.has(stampDateFormat) ? { stampDateFormat } : {}),
  }
}

/** Encode a camera recipe into a compact URL hash string (`#recipe=...`). */
export function encodeRecipeHash(
  name: string,
  lutId: string | null,
  grade: RecipeGrade,
  stampMode: RecipeStampMode,
  stampDateFormat?: RecipeStampDateFormat
): string {
  const payload = buildRecipePayload(name, lutId, grade, stampMode, stampDateFormat)
  const json = JSON.stringify(payload)
  const bytes = new TextEncoder().encode(json)
  return `${HASH_PREFIX}${bytesToBase64Url(bytes)}`
}

/**
 * Decode and strictly validate a `#recipe=` hash (accepts `#recipe=...`, `recipe=...`,
 * or a full URL containing `#recipe=...`). Returns null for invalid or unsafe payloads.
 */
export function decodeRecipeHash(hash: string): RecipePayload | null {
  if (typeof hash !== 'string' || hash.length === 0 || hash.length > MAX_ENCODED_LEN) {
    return null
  }

  let encoded = ''
  const markerIdx = hash.indexOf('#recipe=')
  if (markerIdx !== -1) {
    encoded = hash.slice(markerIdx + HASH_PREFIX.length)
  } else if (hash.startsWith('recipe=')) {
    encoded = hash.slice('recipe='.length)
  } else {
    return null
  }

  // Strip trailing query/hash fragments if a full URL was passed.
  const ampIdx = encoded.search(/[&#?]/)
  if (ampIdx !== -1) encoded = encoded.slice(0, ampIdx)
  if (!encoded || encoded.length > MAX_ENCODED_LEN) return null

  const bytes = base64UrlToBytes(encoded)
  if (!bytes) return null

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const parsed: unknown = JSON.parse(text)
    return validateRecipeObject(parsed)
  } catch {
    return null
  }
}

/** Parse and strictly validate a `.nxr-recipe.json` file string. */
export function parseRecipeJson(text: string): RecipePayload | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_ENCODED_LEN) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(text)
    return validateRecipeObject(parsed)
  } catch {
    return null
  }
}

/** Trigger a browser download of a sanitized `.nxr-recipe.json` preset file. */
export function exportRecipeJson(payload: RecipePayload): void {
  const safe = validateRecipeObject(payload)
  if (!safe) return

  const slug = safe.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)

  const filename = `${slug || 'recipe'}.nxr-recipe.json`
  const blob = new Blob([JSON.stringify(safe, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)

  try {
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
