import type { StorageResult } from './types'

export interface StoredGalleryRecord {
  id: string
  kind: 'photo' | 'video'
  blob: Blob
  rawBlob?: Blob
  mime: string
  filename: string
  createdAt: number
  width?: number
  height?: number
  duration?: number
  lutName?: string
  lutId?: string | null
  ev?: number
  captureEv?: number
  isComposite?: boolean
  camera?: string
  stamp?: string
  burstFrames?: number
  gradeSnapshot?: Record<string, unknown>
}

export interface StoredCustomLut {
  id: string
  name: string
  category: string
  size: number
  rgb: Uint8Array
  createdAt?: number
}

export interface StorageUsageEstimate {
  usage: number
  quota: number
  percent: number
  supported: boolean
}

const DB_NAME = 'nxr-cam-db'
const DB_VERSION = 1
const GALLERY_STORE = 'gallery'
const LUTS_STORE = 'customLuts'

let dbPromise: Promise<IDBDatabase | null> | null = null

function hasIndexedDb(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null)
  if (dbPromise) return dbPromise

  let blocked = false
  let settled = false
  let failedSynchronously = false
  const pending = new Promise<IDBDatabase | null>((resolve) => {
    const fail = () => {
      if (!settled) { settled = true; resolve(null) }
      if (!dbPromise) failedSynchronously = true
      dbPromise = null
    }
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)

      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(GALLERY_STORE)) {
          const gallery = db.createObjectStore(GALLERY_STORE, { keyPath: 'id' })
          gallery.createIndex('createdAt', 'createdAt', { unique: false })
        }
        if (!db.objectStoreNames.contains(LUTS_STORE)) {
          db.createObjectStore(LUTS_STORE, { keyPath: 'id' })
        }
      }

      req.onsuccess = () => {
        const db = req.result
        if (blocked || settled) { db.close(); return }
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        db.onclose = () => {
          dbPromise = null
        }
        settled = true
        resolve(db)
      }

      req.onerror = () => {
        fail()
      }

      req.onblocked = () => {
        blocked = true
        fail()
      }
    } catch {
      fail()
    }
  })

  dbPromise = pending
  if (failedSynchronously) dbPromise = null
  return pending
}

function runTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>
): Promise<{ ok: true; value: T } | { ok: false }> {
  return openDatabase().then((db) => {
    if (!db) return { ok: false as const }

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const req = action(store)
        let result: T
        let reqSucceeded = false

        req.onsuccess = () => {
          result = req.result
          reqSucceeded = true
        }
        req.onerror = () => {
          resolve({ ok: false as const })
        }
        tx.oncomplete = () => {
          if (reqSucceeded) {
            resolve({ ok: true as const, value: result })
          } else {
            resolve({ ok: false as const })
          }
        }
        tx.onerror = () => {
          resolve({ ok: false as const })
        }
        tx.onabort = () => {
          resolve({ ok: false as const })
        }
      } catch {
        resolve({ ok: false as const })
      }
    })
  })
}

function storageResult(res: { ok: boolean }): StorageResult {
  return res.ok ? { ok: true } : { ok: false, reason: 'Browser storage is unavailable or the write failed.' }
}

export async function saveGalleryRecord(record: StoredGalleryRecord): Promise<StorageResult> {
  const res = await runTransaction(GALLERY_STORE, 'readwrite', (store) => store.put(record))
  return storageResult(res)
}

export async function loadGalleryRecords(): Promise<StoredGalleryRecord[]> {
  const res = await runTransaction<StoredGalleryRecord[]>(GALLERY_STORE, 'readonly', (store) =>
    store.getAll()
  )
  if (!res.ok || !Array.isArray(res.value)) return []
  return res.value.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
}

export async function deleteGalleryRecord(id: string): Promise<StorageResult> {
  const res = await runTransaction(GALLERY_STORE, 'readwrite', (store) => store.delete(id))
  return storageResult(res)
}

export async function clearGalleryRecords(): Promise<StorageResult> {
  const res = await runTransaction(GALLERY_STORE, 'readwrite', (store) => store.clear())
  return storageResult(res)
}

export async function saveCustomLut(lut: StoredCustomLut): Promise<StorageResult> {
  // Store a clean copy so detached/mutated buffers never corrupt IndexedDB.
  const copy: StoredCustomLut = {
    id: lut.id,
    name: lut.name,
    category: lut.category,
    size: lut.size,
    rgb: lut.rgb instanceof Uint8Array ? lut.rgb.slice() : new Uint8Array(lut.rgb),
    createdAt: lut.createdAt ?? Date.now(),
  }
  const res = await runTransaction(LUTS_STORE, 'readwrite', (store) => store.put(copy))
  return storageResult(res)
}

export async function loadCustomLuts(): Promise<StoredCustomLut[]> {
  const res = await runTransaction<StoredCustomLut[]>(LUTS_STORE, 'readonly', (store) =>
    store.getAll()
  )
  if (!res.ok || !Array.isArray(res.value)) return []

  return res.value
    .filter((entry) => entry && typeof entry.id === 'string' && entry.rgb)
    .map((entry) => ({
      ...entry,
      rgb: entry.rgb instanceof Uint8Array ? entry.rgb : new Uint8Array(entry.rgb),
    }))
}

export async function deleteCustomLut(id: string): Promise<StorageResult> {
  const res = await runTransaction(LUTS_STORE, 'readwrite', (store) => store.delete(id))
  return storageResult(res)
}

export async function estimateStorageUsage(): Promise<StorageUsageEstimate> {
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.estimate === 'function'
    ) {
      const est = await navigator.storage.estimate()
      const usage = est.usage ?? 0
      const quota = est.quota ?? 0
      const percent = quota > 0 ? Math.min(100, (usage / quota) * 100) : 0
      return { usage, quota, percent, supported: true }
    }
  } catch {
    // Degrade gracefully when storage estimation is unavailable.
  }
  return { usage: 0, quota: 0, percent: 0, supported: false }
}
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined') return false
    return (await navigator.storage?.persist?.()) ?? false
  } catch {
    return false
  }
}
