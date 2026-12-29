import type { Mode } from './types'

export type GalleryItem = {
  id: string
  type: Mode
  blob: Blob
  url: string
  filename: string
  mime: string
  timestamp: number
  lutName?: string
  width?: number
  height?: number
  burstFrames?: number
}

// Single reactive source of truth for captures across App and GalleryView
export const galleryState = $state<{ items: GalleryItem[] }>({
  items: [],
})

function generateId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function addGalleryItem(
  type: Mode,
  blob: Blob,
  filename: string,
  mime: string,
  meta?: { lutName?: string; width?: number; height?: number; burstFrames?: number }
): GalleryItem {
  const item: GalleryItem = {
    id: generateId(),
    type,
    blob,
    url: URL.createObjectURL(blob),
    filename,
    mime,
    timestamp: Date.now(),
    ...meta,
  }
  galleryState.items = [item, ...galleryState.items]
  return item
}

export function removeGalleryItem(id: string) {
  const item = galleryState.items.find((i) => i.id === id)
  if (!item) return
  URL.revokeObjectURL(item.url)
  galleryState.items = galleryState.items.filter((i) => i.id !== id)
}

export function getGalleryItems(): GalleryItem[] {
  return galleryState.items
}

export function getGalleryCount(): number {
  return galleryState.items.length
}

export function getLatestItem(): GalleryItem | null {
  return galleryState.items[0] ?? null
}

export function clearGallery() {
  for (const item of galleryState.items) {
    URL.revokeObjectURL(item.url)
  }
  galleryState.items = []
}
