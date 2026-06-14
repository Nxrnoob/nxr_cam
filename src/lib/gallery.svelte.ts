export type GalleryMode = 'photo' | 'video'

export type GalleryItem = {
  id: string
  type: GalleryMode
  blob: Blob
  url: string
  filename: string
  mime: string
  timestamp: number
}

let items: GalleryItem[] = $state([])
let listeners: Set<() => void> = new Set()

function generateId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function addGalleryItem(type: GalleryMode, blob: Blob, filename: string, mime: string): GalleryItem {
  const item: GalleryItem = {
    id: generateId(),
    type,
    blob,
    url: URL.createObjectURL(blob),
    filename,
    mime,
    timestamp: Date.now(),
  }
  items = [item, ...items]
  notify()
  return item
}

export function removeGalleryItem(id: string) {
  const item = items.find((i) => i.id === id)
  if (item) {
    URL.revokeObjectURL(item.url)
    items = items.filter((i) => i.id !== id)
    notify()
  }
}

export function getGalleryItems(): GalleryItem[] {
  return items
}

export function getGalleryCount(): number {
  return items.length
}

export function getLatestItem(): GalleryItem | null {
  return items[0] ?? null
}

export function clearGallery() {
  for (const item of items) {
    URL.revokeObjectURL(item.url)
  }
  items = []
  notify()
}

export function onGalleryChange(callback: () => void): () => void {
  listeners.add(callback)
  return () => listeners.delete(callback)
}

function notify() {
  for (const cb of listeners) cb()
}
