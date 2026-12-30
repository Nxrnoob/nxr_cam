/**
 * Clean media saving & sharing helpers.
 *
 * Security note: Browsers intentionally block websites from silently writing files
 * to Downloads/Photos without user interaction. Where available:
 * - File System Access API (`showDirectoryPicker`) lets the user pick a folder ONCE,
 *   then save captures directly to disk with zero repeated download prompts.
 * - Web Share API (`navigator.share`) on iOS/Android lets users send straight to
 *   Photos or WhatsApp using a clean base MIME type (no `;codecs=...` parameters).
 * - `<a download>` remains the universal fallback.
 */

export type SaveOutcome = 'folder' | 'download' | 'error'
export type ShareOutcome = 'shared' | 'canceled' | 'unsupported' | 'failed'
export type ActiveFolderSaveResult = { ok: true; folderName: string } | { ok: false; reason: string }

interface FileSystemWritableFileStreamLike {
  write(data: Blob): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}

interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableFileStreamLike>
}

interface FileSystemDirectoryHandleLike {
  readonly name: string
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandleLike>
  queryPermission?(opts: { mode: 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>
  requestPermission?(opts: { mode: 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>
}

let activeDirHandle: FileSystemDirectoryHandleLike | null = null

export function normalizeMediaMime(mime: string | undefined, fallback = 'application/octet-stream'): string {
  const base = (mime || '').split(';')[0]?.trim().toLowerCase() || ''
  if (base === 'image/jpg') return 'image/jpeg'
  if (base.startsWith('video/mp4')) return 'video/mp4'
  if (base.startsWith('video/webm')) return 'video/webm'
  if (base === 'image/jpeg' || base === 'image/png' || base === 'image/webp') return base
  return base || fallback
}

export function isFolderSaveSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  )
}

export function getSaveFolderName(): string | null {
  return activeDirHandle?.name ?? null
}

export async function pickSaveFolder(): Promise<string | null> {
  if (!isFolderSaveSupported()) return null
  try {
    const picker = (
      window as unknown as {
        showDirectoryPicker: (opts?: { mode?: 'readwrite' }) => Promise<FileSystemDirectoryHandleLike>
      }
    ).showDirectoryPicker
    const handle = await picker({ mode: 'readwrite' })
    activeDirHandle = handle
    return handle.name
  } catch {
    return null
  }
}

export function clearSaveFolder(): void {
  activeDirHandle = null
}

function triggerAnchorDownload(blob: Blob, filename: string, existingUrl?: string): void {
  const cleanMime = normalizeMediaMime(blob.type)
  const tempNeeded = !existingUrl || (blob.type !== cleanMime && cleanMime !== 'application/octet-stream')
  const url = tempNeeded
    ? URL.createObjectURL(blob.type === cleanMime ? blob : new Blob([blob], { type: cleanMime }))
    : existingUrl!

  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()

  if (tempNeeded) {
    window.setTimeout(() => URL.revokeObjectURL(url), 1500)
  }
}

export async function saveBlobToDisk(
  blob: Blob,
  filename: string,
  existingUrl?: string
): Promise<SaveOutcome> {
  const cleanMime = normalizeMediaMime(blob.type)
  const outBlob =
    blob.type === cleanMime || cleanMime === 'application/octet-stream'
      ? blob
      : new Blob([blob], { type: cleanMime })

  if (activeDirHandle) {
    let writable: FileSystemWritableFileStreamLike | null = null
    try {
      let granted = true
      if (typeof activeDirHandle.queryPermission === 'function') {
        const perm = await activeDirHandle.queryPermission({ mode: 'readwrite' })
        if (perm !== 'granted' && typeof activeDirHandle.requestPermission === 'function') {
          granted = (await activeDirHandle.requestPermission({ mode: 'readwrite' })) === 'granted'
        } else {
          granted = perm === 'granted'
        }
      }
      if (granted) {
        const fileHandle = await activeDirHandle.getFileHandle(filename, { create: true })
        writable = await fileHandle.createWritable()
        await writable.write(outBlob)
        await writable.close()
        return 'folder'
      }
    } catch (error) {
      try { await writable?.abort?.() } catch { /* Best effort cleanup. */ }
      const name = error instanceof DOMException ? error.name : ''
      if (name === 'NotAllowedError' || name === 'NotFoundError' || name === 'InvalidStateError') activeDirHandle = null
    }
  }

  try {
    triggerAnchorDownload(outBlob, filename, existingUrl)
    return 'download'
  } catch {
    return 'error'
  }
}

export async function shareMediaFile(
  blob: Blob,
  filename: string,
  mime?: string
): Promise<ShareOutcome> {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
    return 'unsupported'
  }
  const cleanMime = normalizeMediaMime(mime || blob.type)
  try {
    const file = new File([blob], filename, { type: cleanMime })
    if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [file] })) return 'unsupported'
    await navigator.share({ files: [file], title: filename })
    return 'shared'
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return 'canceled'
    return 'failed'
  }
}

export async function saveBlobToActiveFolder(blob: Blob, filename: string): Promise<ActiveFolderSaveResult> {
  const handle = activeDirHandle
  if (!handle) return { ok: false, reason: 'No save folder selected.' }
  let writable: FileSystemWritableFileStreamLike | null = null
  try {
    if (handle.queryPermission) {
      let permission = await handle.queryPermission({ mode: 'readwrite' })
      if (permission !== 'granted' && handle.requestPermission) permission = await handle.requestPermission({ mode: 'readwrite' })
      if (permission !== 'granted') return { ok: false, reason: 'Folder write permission was not granted.' }
    }
    const file = await handle.getFileHandle(filename, { create: true })
    writable = await file.createWritable()
    await writable.write(blob)
    await writable.close()
    return { ok: true, folderName: handle.name }
  } catch (error) {
    try { await writable?.abort?.() } catch { /* Best effort cleanup. */ }
    const name = error instanceof DOMException ? error.name : ''
    if (name === 'NotAllowedError' || name === 'NotFoundError' || name === 'InvalidStateError') activeDirHandle = null
    return { ok: false, reason: error instanceof Error ? error.message : 'Folder write failed.' }
  }
}
