import type { LutCatalogFile, LutEntry } from './types'

export const CURATED_LUT_IDS: string[] = [
  'kodak_portra_400_nc',
  'kodak_portra_400_vc_3',
  'kodak_portra_160_vc',
  'kodak_ektar_100',
  'kodak_kodachrome_64',
  'kodak_tri_x_400_5',
  'kodak_2383_constlmap',
  'fuji_400h_3',
  'fuji_velvia_50',
  'fuji_superia_400_3',
  'fuji_neopan_acros_100',
  'fuji_xtrans_iii_classic_chrome',
  'fuji_xtrans_iii_astia',
  'ilford_hp_5_plus_400',
  'polaroid_690',
  'polaroid_669',
  // Catalog has no 500T/800T tungsten stock; Portra 800 is the highest-speed
  // real tungsten-friendly night/low-light stock present in this pack.
  'kodak_portra_800',
]

export const CATEGORY_LABELS: Record<string, string> = {
  All: 'All',
  Favorites: 'Fav',
  'Negative New': 'Negative',
  'Negative Old': 'Neg Old',
  'Negative Color': 'Neg Color',
  Colorslide: 'Slide',
  Print: 'Print',
  Bw: 'B&W',
  Fujixtransiii: 'X-Trans',
  'Instant Pro': 'Instant',
  'Instant Consumer': 'Inst Con',
  Custom: 'Custom',
}

// Re-group neutral Polaroid 669/690 display entries under Instant Pro without mutating raw IDs
const CATEGORY_OVERRIDES: Record<string, string> = {
  polaroid_669: 'Instant Pro',
  polaroid_690: 'Instant Pro',
}

const NAME_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bXtrans\s+Iii\b/g, 'X-Trans III'],
  [/\bXtrans\b/g, 'X-Trans'],
  [/\bIii\b/g, 'III'],
  [/\bHp\s+5\b/g, 'HP5'],
  [/\bFp\s+4\b/g, 'FP4'],
  [/\bXp\s+2\b/g, 'XP2'],
  [/\bHps\b/g, 'HPS'],
  [/\bFp-100C\b/g, 'FP-100C'],
  [/\bFp-3000B\b/g, 'FP-3000B'],
  [/\bFp\b/g, 'FP'],
  [/\bPx-100Uv\+/g, 'PX-100UV+'],
  [/\bPx-680\b/g, 'PX-680'],
  [/\bPx-70\b/g, 'PX-70'],
  [/\bVc\b/g, 'VC'],
  [/\bNc\b/g, 'NC'],
  [/\bUc\b/g, 'UC'],
  [/\bHc\b/g, 'HC'],
  [/\bHg\b/g, 'HG'],
  [/\bCn\b/g, 'CN'],
  [/\bBw\b/g, 'B&W'],
  [/\bIr\b/g, 'IR'],
  [/\bApx\b/g, 'APX'],
  [/\bHie\b/g, 'HIE'],
  [/\bHs\b/g, 'HS'],
  [/\bGx\b/g, 'GX'],
  [/\bVs\b/g, 'VS'],
  [/\bTmax\b/g, 'T-Max'],
  [/\bXpro\b/g, 'X-Pro'],
  [/\bConstlmap\b/g, 'Print'],
  [/\bConstlclip\b/g, 'Print Clip'],
  [/\bCuspclip\b/g, 'Cusp Clip'],
]

export function formatLutDisplayName(raw: string): string {
  let out = raw.trim()
  for (const [pattern, replacement] of NAME_REPLACEMENTS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function isBwLut(entry: LutEntry | null): boolean {
  if (!entry) return false
  if (entry.isBw === true) return true
  if (entry.category === 'Bw') return true
  return /tri[- ]?x|t[- ]?max|tmax|neopan|acros|hp\s?5|fp\s?4|delta|pan\s?f|ortho|mono|ilford|xp\s?2|bw\s?400|fp-3000b|polaroid\s?66[457]|polaroid\s?672|\bir\b|\bhie\b|apx|retro\s?80s|retro\s?100|b\s*&\s*w|black\s*(and|&)\s*white|monochrome/i.test(
    `${entry.id} ${entry.name}`,
  )
}

/**
 * Heuristic B&W check on a packed RGB8 3D LUT: returns true when every sampled
 * output is near-neutral (max channel spread <= 8/255).
 */
export function detectRgbIsBw(rgb: Uint8Array): boolean {
  if (!rgb || rgb.length < 3) return false
  const voxels = Math.floor(rgb.length / 3)
  const step = Math.max(1, Math.floor(voxels / 4096))
  let maxChroma = 0
  for (let v = 0; v < voxels; v += step) {
    const o = v * 3
    const r = rgb[o]
    const g = rgb[o + 1]
    const b = rgb[o + 2]
    const spread = Math.max(r, g, b) - Math.min(r, g, b)
    if (spread > maxChroma) {
      maxChroma = spread
      if (maxChroma > 8) return false
    }
  }
  return maxChroma <= 8
}

/**
 * Deduplicates LUT entries strictly by `id`, preserving first occurrence order.
 * App.svelte can use this on `[...customEntries, ...catalog.entries]` so custom
 * stocks are never listed twice.
 */
export function dedupeLutEntries(entries: LutEntry[]): LutEntry[] {
  const seen = new Set<string>()
  const out: LutEntry[] = []
  for (const entry of entries) {
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

interface LoadedCatalog {
  entries: LutEntry[]
  byId: Map<string, LutEntry>
  categories: string[]
  binary: Uint8Array
}

let catalogPromise: Promise<LoadedCatalog> | null = null
let cachedCatalog: LoadedCatalog | null = null
const rgbaCache = new Map<string, Uint8Array>()
// Custom LUTs live independently of the catalog fetch so they work before it
// resolves, or if the catalog request fails entirely.
const customEntries = new Map<string, LutEntry>()

export async function loadLutCatalog(): Promise<LoadedCatalog> {
  if (cachedCatalog) return cachedCatalog
  if (catalogPromise) return catalogPromise

  const attempt = (async () => {
    const [metaRes, binRes] = await Promise.all([
      fetch('/luts/catalog.json'),
      fetch('/luts/film_luts.bin'),
    ])
    if (!metaRes.ok || !binRes.ok) {
      throw new Error(`Failed to load LUT assets (${metaRes.status}/${binRes.status})`)
    }

    const meta = (await metaRes.json()) as LutCatalogFile
    const binary = new Uint8Array(await binRes.arrayBuffer())
    const byId = new Map<string, LutEntry>()
    const catSet = new Set<string>()
    const entries: LutEntry[] = new Array(meta.luts.length)

    for (let i = 0; i < meta.luts.length; i++) {
      const raw = meta.luts[i]
      // Preserve raw id/offset/length/size so localStorage and binary slicing stay intact
      const entry: LutEntry = {
        ...raw,
        name: formatLutDisplayName(raw.name),
        category: CATEGORY_OVERRIDES[raw.id] ?? raw.category,
        isBw: false,
      }
      entry.isBw = isBwLut(entry)
      entries[i] = entry
      byId.set(entry.id, entry)
      catSet.add(entry.category)
    }

    // Custom LUTs registered before the catalog resolved stay reachable by id
    // but are NOT prepended to `entries` (App spreads its own customEntries).
    for (const custom of customEntries.values()) {
      byId.set(custom.id, custom)
    }
    if (customEntries.size > 0) catSet.add('Custom')

    const orderedCategories = Array.from(catSet).sort((a, b) => a.localeCompare(b))
    cachedCatalog = {
      entries,
      byId,
      categories: orderedCategories,
      binary,
    }
    return cachedCatalog
  })()

  catalogPromise = attempt
  try {
    return await attempt
  } catch (err) {
    // Reset so transient network errors can be retried on the next call.
    if (catalogPromise === attempt) catalogPromise = null
    throw err
  }
}

export function getLoadedCatalog(): LoadedCatalog | null {
  return cachedCatalog
}

export function getLutEntry(id: string | null): LutEntry | null {
  if (!id) return null
  return cachedCatalog?.byId.get(id) ?? customEntries.get(id) ?? null
}

export function getCustomLutEntries(): LutEntry[] {
  return Array.from(customEntries.values())
}

/**
 * Expands packed RGB8 bytes into RGBA8 bytes suitable for WebGL2 gl.texImage3D.
 * Cached briefly per LUT id so switching back and forth is zero-allocation.
 */
export function getLutRgbaData(entry: LutEntry): Uint8Array | null {
  const cached = rgbaCache.get(entry.id)
  if (cached) return cached

  let rgb: Uint8Array
  if (entry.customRgb) {
    rgb = entry.customRgb
  } else if (cachedCatalog) {
    rgb = cachedCatalog.binary.subarray(entry.offset, entry.offset + entry.length)
  } else {
    return null
  }

  const voxelCount = entry.size * entry.size * entry.size
  if (rgb.length < voxelCount * 3) return null

  const rgba = new Uint8Array(voxelCount * 4)
  for (let i = 0; i < voxelCount; i++) {
    const s = i * 3
    const d = i * 4
    rgba[d] = rgb[s]
    rgba[d + 1] = rgb[s + 1]
    rgba[d + 2] = rgb[s + 2]
    rgba[d + 3] = 255
  }

  // Bound cache size so switching across all 296 LUTs stays tiny in RAM
  if (rgbaCache.size > 48) {
    const firstKey = rgbaCache.keys().next().value
    if (firstKey !== undefined) rgbaCache.delete(firstKey)
  }
  rgbaCache.set(entry.id, rgba)
  return rgba
}

function registerCustomEntry(entry: LutEntry): LutEntry {
  // Strictly one entry per id (replace on re-import; never prepend duplicates).
  customEntries.set(entry.id, entry)
  rgbaCache.delete(entry.id)

  if (cachedCatalog) {
    cachedCatalog.byId.set(entry.id, entry)
    const existingIdx = cachedCatalog.entries.findIndex((e) => e.id === entry.id)
    if (existingIdx >= 0) {
      const next = cachedCatalog.entries.slice()
      next[existingIdx] = entry
      cachedCatalog.entries = dedupeLutEntries(next)
    } else if (entry.category !== 'Custom') {
      // Non-custom custom-id entries (defensive) are appended once.
      cachedCatalog.entries = dedupeLutEntries([...cachedCatalog.entries, entry])
    }
    if (!cachedCatalog.categories.includes('Custom')) {
      cachedCatalog.categories = ['Custom', ...cachedCatalog.categories]
    }
  }
  return entry
}

/**
 * Parses an Adobe .cube 3D LUT file into a LutEntry stored in memory.
 */
export function parseCubeLut(text: string, fallbackName = 'Custom LUT'): LutEntry | null {
  let size = 0
  let title = fallbackName
  let domainMin: [number, number, number] = [0, 0, 0]
  let domainMax: [number, number, number] = [1, 1, 1]
  const values: number[] = []

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const upper = line.toUpperCase()

    if (upper.startsWith('TITLE')) {
      const m = line.match(/"([^"]+)"/)
      if (m?.[1]) title = m[1]
      continue
    }
    if (upper.startsWith('LUT_3D_SIZE')) {
      size = parseInt(line.split(/\s+/)[1] ?? '0', 10)
      if (!Number.isFinite(size) || size < 2 || size > 65) return null
      continue
    }
    if (upper.startsWith('DOMAIN_MIN')) {
      const p = line.split(/\s+/).slice(1, 4).map(Number)
      if (p.length === 3 && p.every(Number.isFinite)) domainMin = [p[0], p[1], p[2]]
      continue
    }
    if (upper.startsWith('DOMAIN_MAX')) {
      const p = line.split(/\s+/).slice(1, 4).map(Number)
      if (p.length === 3 && p.every(Number.isFinite)) domainMax = [p[0], p[1], p[2]]
      continue
    }
    if (upper.startsWith('LUT_1D_')) continue

    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    const r = Number(parts[0])
    const g = Number(parts[1])
    const b = Number(parts[2])
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue
    values.push(r, g, b)
  }

  const expected = size * size * size * 3
  if (size === 0 || values.length < expected) return null

  const rangeR = domainMax[0] - domainMin[0] || 1
  const rangeG = domainMax[1] - domainMin[1] || 1
  const rangeB = domainMax[2] - domainMin[2] || 1
  const rgb = new Uint8Array(expected)

  for (let i = 0; i < expected; i += 3) {
    const r = Math.max(0, Math.min(1, (values[i] - domainMin[0]) / rangeR))
    const g = Math.max(0, Math.min(1, (values[i + 1] - domainMin[1]) / rangeG))
    const b = Math.max(0, Math.min(1, (values[i + 2] - domainMin[2]) / rangeB))
    rgb[i] = Math.round(r * 255)
    rgb[i + 1] = Math.round(g * 255)
    rgb[i + 2] = Math.round(b * 255)
  }

  const id = `custom_${title.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${Date.now().toString(36)}`
  const entry: LutEntry = {
    id,
    name: title,
    category: 'Custom',
    size,
    offset: 0,
    length: expected,
    isBw: false,
    customRgb: rgb,
  }
  entry.isBw = isBwLut(entry) || detectRgbIsBw(rgb)
  return registerCustomEntry(entry)
}

/**
 * Registers a previously saved custom LUT (from IndexedDB) preserving its original id.
 */
export function registerCustomLut(stored: {
  id: string
  name: string
  category: string
  size: number
  rgb: Uint8Array
}): LutEntry | null {
  const expected = stored.size * stored.size * stored.size * 3
  if (!stored.id || stored.size < 2 || stored.size > 65 || stored.rgb.length < expected) {
    return null
  }
  const entry: LutEntry = {
    id: stored.id,
    name: stored.name || 'Custom LUT',
    category: stored.category || 'Custom',
    size: stored.size,
    offset: 0,
    length: expected,
    isBw: false,
    customRgb: stored.rgb,
  }
  entry.isBw = isBwLut(entry) || detectRgbIsBw(stored.rgb)
  return registerCustomEntry(entry)
}

export function getCuratedMatches(entries: LutEntry[]): LutEntry[] {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const picked: LutEntry[] = []
  for (const id of CURATED_LUT_IDS) {
    const exact = byId.get(id)
    if (exact) {
      picked.push(exact)
      continue
    }
    const partial = entries.find((e) => e.id.includes(id))
    if (partial && !picked.includes(partial)) picked.push(partial)
  }
  return picked.length > 0 ? picked : entries.slice(0, 16)
}
