import {
  DEFAULT_GRADE,
  type GradeParams,
  type Mode,
  type StampDateFormat,
  type StampMode,
} from './types'
import {
  clearGalleryRecords,
  deleteGalleryRecord,
  estimateStorageUsage,
  loadGalleryRecords,
  saveGalleryRecord,
  type StorageUsageEstimate,
  type StoredGalleryRecord,
} from './storage'
import type { StorageResult as PersistResult } from './types'

export type { StorageUsageEstimate }

export type GalleryItem = {
  id: string
  type: Mode
  blob: Blob
  url: string
  filename: string
  mime: string
  timestamp: number
  lutName?: string
  lutId?: string | null
  width?: number
  height?: number
  duration?: number
  burstFrames?: number
  /** Original ungraded digital negative for non-destructive darkroom re-grading */
  rawBlob?: Blob
  /** Lazily created object URL for rawBlob; call ensureRawUrl() to obtain it */
  rawUrl?: string
  gradeSnapshot?: GradeParams
  stampMode?: StampMode
  stampDateFormat?: StampDateFormat
  ev?: number
  captureEv?: number
  isComposite?: boolean
  camera?: string
  deviceLabel?: string
}

export interface GalleryItemMeta {
  lutName?: string
  lutId?: string | null
  width?: number
  height?: number
  duration?: number
  burstFrames?: number
  rawBlob?: Blob
  gradeSnapshot?: GradeParams
  stampMode?: StampMode
  stampDateFormat?: StampDateFormat
  ev?: number
  captureEv?: number
  isComposite?: boolean
  camera?: string
  deviceLabel?: string
}

export interface GalleryItemPatch {
  blob: Blob
  mime?: string
  filename?: string
  width?: number
  height?: number
  gradeSnapshot?: GradeParams
  lutName?: string
  lutId?: string | null
  stampMode?: StampMode
  stampDateFormat?: StampDateFormat
  ev?: number
}

type PersistedGalleryRecord = StoredGalleryRecord & {
  stampDateFormat?: StampDateFormat
  deviceLabel?: string
}

const VALID_STAMP_MODES = new Set<StampMode>([
  'off',
  'date',
  'datetime',
  'timecode',
  'camcorder',
  'vhs',
  'filmframe',
  'cine',
])

const VALID_DATE_FORMATS = new Set<StampDateFormat>(['ymd', 'dmy', 'iso'])

// Single reactive source of truth for captures across App and GalleryView
export const galleryState = $state<{ items: GalleryItem[]; hydrated: boolean; lastStorageError: string | null }>({
  items: [],
  hydrated: false,
  lastStorageError: null,
})

let hydratePromise: Promise<void> | null = null
let hydrationEpoch = 0
const pendingDeletes = new Set<string>()

function generateId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function finiteOrUndefined(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function isBlob(val: unknown): val is Blob {
  return typeof Blob !== 'undefined' && val instanceof Blob
}

function isValidStampMode(val: unknown): val is StampMode {
  return typeof val === 'string' && VALID_STAMP_MODES.has(val as StampMode)
}

function isValidDateFormat(val: unknown): val is StampDateFormat {
  return typeof val === 'string' && VALID_DATE_FORMATS.has(val as StampDateFormat)
}

// Convert reactive Svelte $state proxies into plain objects before IndexedDB structuredClone.
function cloneGradeSnapshot(raw: unknown): GradeParams | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const num = (key: keyof GradeParams, fallback: number): number => {
    const v = src[key]
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
  }
  return {
    lutId: typeof src.lutId === 'string' || src.lutId === null ? src.lutId : DEFAULT_GRADE.lutId,
    lutIntensity: num('lutIntensity', DEFAULT_GRADE.lutIntensity),
    exposure: num('exposure', DEFAULT_GRADE.exposure),
    contrast: num('contrast', DEFAULT_GRADE.contrast),
    shadows: num('shadows', DEFAULT_GRADE.shadows),
    highlights: num('highlights', DEFAULT_GRADE.highlights),
    saturation: num('saturation', DEFAULT_GRADE.saturation),
    temperature: num('temperature', DEFAULT_GRADE.temperature),
    tint: num('tint', DEFAULT_GRADE.tint),
    grain: num('grain', DEFAULT_GRADE.grain),
    grainSize: num('grainSize', DEFAULT_GRADE.grainSize),
    halation: num('halation', DEFAULT_GRADE.halation),
    vignette: num('vignette', DEFAULT_GRADE.vignette),
    gateWeave: num('gateWeave', DEFAULT_GRADE.gateWeave ?? 0),
    vhsEffect: typeof src.vhsEffect === 'boolean' ? src.vhsEffect : DEFAULT_GRADE.vhsEffect,
  }
}

function revokeItemUrls(item: GalleryItem) {
  if (item.url) {
    try {
      URL.revokeObjectURL(item.url)
    } catch {
      // Ignore invalid or already-revoked object URLs.
    }
  }
  if (item.rawUrl) {
    try {
      URL.revokeObjectURL(item.rawUrl)
    } catch {
      // Ignore invalid or already-revoked object URLs.
    }
    item.rawUrl = undefined
  }
}

function extForMime(kind: Mode, mime: string): string {
  const lower = mime.toLowerCase()
  if (kind === 'video') return lower.includes('webm') ? 'webm' : 'mp4'
  if (lower.includes('png')) return 'png'
  if (lower.includes('webp')) return 'webp'
  return 'jpg'
}

function toStoredRecord(item: GalleryItem): PersistedGalleryRecord {
  const gradeSnapshot = cloneGradeSnapshot(item.gradeSnapshot)
  const rec: PersistedGalleryRecord = {
    id: item.id,
    kind: item.type,
    blob: item.blob,
    mime: item.mime,
    filename: item.filename,
    createdAt: item.timestamp,
  }
  if (item.rawBlob) rec.rawBlob = item.rawBlob
  if (item.width !== undefined) rec.width = item.width
  if (item.height !== undefined) rec.height = item.height
  if (item.duration !== undefined) rec.duration = item.duration
  if (item.lutName !== undefined) rec.lutName = item.lutName
  if (item.lutId !== undefined) rec.lutId = item.lutId
  if (item.ev !== undefined) rec.ev = item.ev
  if (item.captureEv !== undefined) rec.captureEv = item.captureEv
  if (item.isComposite !== undefined) rec.isComposite = item.isComposite
  if (item.camera !== undefined) rec.camera = item.camera
  if (item.stampMode !== undefined) rec.stamp = item.stampMode
  if (item.stampDateFormat !== undefined) rec.stampDateFormat = item.stampDateFormat
  if (item.burstFrames !== undefined) rec.burstFrames = item.burstFrames
  if (item.deviceLabel !== undefined) rec.deviceLabel = item.deviceLabel
  if (gradeSnapshot) rec.gradeSnapshot = gradeSnapshot as unknown as Record<string, unknown>
  return rec
}

function recordToGalleryItem(raw: unknown): GalleryItem | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Partial<PersistedGalleryRecord>
  if (typeof rec.id !== 'string' || rec.id.length === 0) return null
  if (rec.kind !== 'photo' && rec.kind !== 'video') return null
  if (!isBlob(rec.blob) || rec.blob.size === 0) return null

  let url: string
  try {
    url = URL.createObjectURL(rec.blob)
  } catch {
    return null
  }

  const mime =
    typeof rec.mime === 'string' && rec.mime.length > 0
      ? rec.mime
      : rec.blob.type || (rec.kind === 'video' ? 'video/mp4' : 'image/jpeg')
  const timestamp = finiteOrUndefined(rec.createdAt) ?? Date.now()
  const filename =
    typeof rec.filename === 'string' && rec.filename.length > 0
      ? rec.filename
      : `nxr-${rec.id}.${extForMime(rec.kind, mime)}`

  const item: GalleryItem = {
    id: rec.id,
    type: rec.kind,
    blob: rec.blob,
    url,
    filename,
    mime,
    timestamp,
  }

  if (isBlob(rec.rawBlob) && rec.rawBlob.size > 0) item.rawBlob = rec.rawBlob
  if (typeof rec.lutName === 'string') item.lutName = rec.lutName
  if (typeof rec.lutId === 'string' || rec.lutId === null) item.lutId = rec.lutId
  const width = finiteOrUndefined(rec.width)
  if (width !== undefined) item.width = width
  const height = finiteOrUndefined(rec.height)
  if (height !== undefined) item.height = height
  const duration = finiteOrUndefined(rec.duration)
  if (duration !== undefined) item.duration = duration
  const burstFrames = finiteOrUndefined(rec.burstFrames)
  if (burstFrames !== undefined) item.burstFrames = burstFrames
  const ev = finiteOrUndefined(rec.ev)
  if (ev !== undefined) item.ev = ev
  const captureEv = finiteOrUndefined(rec.captureEv)
  if (captureEv !== undefined) item.captureEv = captureEv
  if (typeof rec.isComposite === 'boolean') item.isComposite = rec.isComposite
  if (typeof rec.camera === 'string') item.camera = rec.camera
  if (isValidStampMode(rec.stamp)) item.stampMode = rec.stamp
  if (isValidDateFormat(rec.stampDateFormat)) item.stampDateFormat = rec.stampDateFormat
  if (typeof rec.deviceLabel === 'string') item.deviceLabel = rec.deviceLabel
  const gradeSnapshot = cloneGradeSnapshot(rec.gradeSnapshot)
  if (gradeSnapshot) item.gradeSnapshot = gradeSnapshot

  return item
}

async function persistItem(item: GalleryItem): Promise<PersistResult> {
  try {
    const result = await saveGalleryRecord(toStoredRecord(item))
    galleryState.lastStorageError = result.ok ? null : result.reason
    return result
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Could not save to browser storage.'
    galleryState.lastStorageError = reason
    return { ok: false, reason }
  }
}

export function getLastStorageError(): string | null { return galleryState.lastStorageError }

export function hydrateGallery(): Promise<void> {
  if (galleryState.hydrated) return Promise.resolve()
  if (hydratePromise) return hydratePromise

  const epoch = hydrationEpoch
  hydratePromise = loadGalleryRecords()
    .then((records) => {
      if (epoch !== hydrationEpoch) return

      const existingIds = new Set(galleryState.items.map((i) => i.id))
      const loaded: GalleryItem[] = []
      for (const rec of records) {
        if (!rec || typeof rec.id !== 'string') continue
        if (existingIds.has(rec.id) || pendingDeletes.has(rec.id)) continue
        const item = recordToGalleryItem(rec)
        if (!item) continue
        existingIds.add(item.id)
        loaded.push(item)
      }

      if (epoch !== hydrationEpoch) {
        for (const item of loaded) revokeItemUrls(item)
        return
      }

      if (loaded.length > 0) {
        galleryState.items = [...galleryState.items, ...loaded].sort(
          (a, b) => b.timestamp - a.timestamp
        )
      }
      galleryState.hydrated = true
    })
    .catch(() => {
      galleryState.hydrated = true
    })
    .finally(() => {
      pendingDeletes.clear()
      hydratePromise = null
    })

  return hydratePromise
}

export function addGalleryItem(
  type: Mode,
  blob: Blob,
  filename: string,
  mime: string,
  meta?: GalleryItemMeta
): GalleryItem {
  const gradeSnapshot = meta?.gradeSnapshot ? cloneGradeSnapshot(meta.gradeSnapshot) : undefined
  const item: GalleryItem = {
    id: generateId(),
    type,
    blob,
    url: URL.createObjectURL(blob),
    filename,
    mime,
    timestamp: Date.now(),
    ...(meta ?? {}),
    ...(gradeSnapshot ? { gradeSnapshot } : {}),
  }
  galleryState.items = [item, ...galleryState.items]
  persistItem(item)
  return item
}

/**
 * Update a gallery item in place (e.g. saving a fresh darkroom re-grade).
 * Keeps rawBlob and rawUrl intact for non-destructive future edits.
 */
export function updateGalleryItem(id: string, patch: GalleryItemPatch): GalleryItem | null {
  const idx = galleryState.items.findIndex((i) => i.id === id)
  if (idx === -1) return null

  const existing = galleryState.items[idx]
  const oldUrl = existing.url
  const nextUrl = URL.createObjectURL(patch.blob)
  const nextGrade =
    patch.gradeSnapshot !== undefined
      ? cloneGradeSnapshot(patch.gradeSnapshot)
      : existing.gradeSnapshot

  const updated: GalleryItem = {
    ...existing,
    blob: patch.blob,
    url: nextUrl,
    mime: patch.mime ?? (patch.blob.type || existing.mime),
    filename: patch.filename ?? existing.filename,
    width: patch.width ?? existing.width,
    height: patch.height ?? existing.height,
    lutName: patch.lutName !== undefined ? patch.lutName : existing.lutName,
    lutId: patch.lutId !== undefined ? patch.lutId : existing.lutId,
    stampMode: patch.stampMode !== undefined ? patch.stampMode : existing.stampMode,
    stampDateFormat:
      patch.stampDateFormat !== undefined ? patch.stampDateFormat : existing.stampDateFormat,
    ev: patch.ev !== undefined ? patch.ev : existing.ev,
    gradeSnapshot: nextGrade,
  }

  const nextItems = galleryState.items.slice()
  nextItems[idx] = updated
  galleryState.items = nextItems

  if (oldUrl && oldUrl !== nextUrl) {
    try {
      URL.revokeObjectURL(oldUrl)
    } catch {
      // Ignore invalid or already-revoked object URLs.
    }
  }

  persistItem(updated)
  return updated
}

/**
 * Lazily create and cache an object URL for an item's rawBlob digital negative.
 */
export function ensureRawUrl(itemOrId: GalleryItem | string): string | undefined {
  const id = typeof itemOrId === 'string' ? itemOrId : itemOrId.id
  const item =
    galleryState.items.find((i) => i.id === id) ??
    (typeof itemOrId === 'string' ? undefined : itemOrId)
  if (!item || !item.rawBlob) return undefined
  if (item.rawUrl) return item.rawUrl
  try {
    const rawUrl = URL.createObjectURL(item.rawBlob)
    item.rawUrl = rawUrl
    return rawUrl
  } catch {
    return undefined
  }
}

/** Read an existing raw URL without creating or mutating reactive gallery state. */
export function getRawUrl(itemOrId: GalleryItem | string): string | undefined {
  const id = typeof itemOrId === 'string' ? itemOrId : itemOrId.id
  const item = galleryState.items.find((entry) => entry.id === id) ??
    (typeof itemOrId === 'string' ? undefined : itemOrId)
  return item?.rawUrl
}
export const ensureOriginalUrl = ensureRawUrl

export async function removeGalleryItem(id: string): Promise<PersistResult> {
  if (hydratePromise) pendingDeletes.add(id)
  const item = galleryState.items.find((i) => i.id === id)
  if (!item) return { ok: false, reason: 'Capture was not found.' }
  revokeItemUrls(item)
  galleryState.items = galleryState.items.filter((i) => i.id !== id)
  try {
    const result = await deleteGalleryRecord(id)
    galleryState.lastStorageError = result.ok ? null : result.reason
    return result
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Could not delete from browser storage.'
    galleryState.lastStorageError = reason
    return { ok: false, reason }
  }
}

export const deleteGalleryItem = removeGalleryItem

export function getGalleryItems(): GalleryItem[] {
  return galleryState.items
}

export function getGalleryCount(): number {
  return galleryState.items.length
}

export function getLatestItem(): GalleryItem | null {
  return galleryState.items[0] ?? null
}

export async function clearGallery(): Promise<PersistResult> {
  hydrationEpoch += 1
  pendingDeletes.clear()
  for (const item of galleryState.items) {
    revokeItemUrls(item)
  }
  galleryState.items = []
  try {
    const result = await clearGalleryRecords()
    galleryState.lastStorageError = result.ok ? null : result.reason
    return result
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Could not clear browser storage.'
    galleryState.lastStorageError = reason
    return { ok: false, reason }
  }
}

export async function saveRegradedCopy(id: string, patch: GalleryItemPatch): Promise<GalleryItem | null> {
  const original = galleryState.items.find((item) => item.id === id)
  if (!original) return null
  const mime = (patch.blob.type || patch.mime || original.mime).toLowerCase().split(';')[0]
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
  const base = original.filename.replace(/\.[^.]+$/, '') || `nxr-${original.id}`
  const copy: GalleryItem = {
    ...original,
    id: generateId(), blob: patch.blob, url: URL.createObjectURL(patch.blob),
    filename: `${base}-copy.${ext}`, mime,
    width: original.width, height: original.height,
    timestamp: original.timestamp,
    gradeSnapshot: patch.gradeSnapshot ? cloneGradeSnapshot(patch.gradeSnapshot) : original.gradeSnapshot,
    lutName: patch.lutName ?? original.lutName, lutId: patch.lutId ?? original.lutId,
    stampMode: patch.stampMode ?? original.stampMode,
    stampDateFormat: patch.stampDateFormat ?? original.stampDateFormat,
    ev: patch.ev ?? original.ev,
    captureEv: original.captureEv, isComposite: original.isComposite,
    camera: original.camera, deviceLabel: original.deviceLabel,
  }
  galleryState.items = [copy, ...galleryState.items]
  const result = await persistItem(copy)
  if (!result.ok) return copy // Keep the in-memory copy available and report the persistence error.
  return copy
}

export function getStorageEstimate(): Promise<StorageUsageEstimate> {
  return estimateStorageUsage()
}
