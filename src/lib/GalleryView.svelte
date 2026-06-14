<script lang="ts">
  import {
    getGalleryItems,
    removeGalleryItem,
    clearGallery,
    type GalleryItem,
  } from './gallery.svelte'

  let { open = false, onClose = () => {}, onSelect = (_item: GalleryItem) => {} }: { open: boolean; onClose: () => void; onSelect: (item: GalleryItem) => void } = $props()

  let selected: GalleryItem | null = $state(null)
  let confirmClear = $state(false)

  function selectItem(item: GalleryItem) {
    selected = item
  }

  function closePreview() {
    selected = null
  }

  function deleteItem(id: string) {
    removeGalleryItem(id)
    if (selected?.id === id) selected = null
  }

  function handleClear() {
    if (!confirmClear) {
      confirmClear = true
      setTimeout(() => { confirmClear = false }, 3000)
      return
    }
    clearGallery()
    selected = null
    confirmClear = false
  }

  function downloadItem(item: GalleryItem) {
    const link = document.createElement('a')
    link.href = item.url
    link.download = item.filename
    document.body.append(link)
    link.click()
    link.remove()
  }

  async function shareItem(item: GalleryItem) {
    if (!navigator.share) return
    const file = new File([item.blob], item.filename, { type: item.mime })
    const canShare = navigator.canShare?.({ files: [file] }) ?? false
    if (!canShare) return
    try {
      await navigator.share({ files: [file], title: item.filename })
    } catch {
      // user canceled
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      if (selected) { selected = null; e.preventDefault() }
      else if (open) { onClose(); e.preventDefault() }
    }
  }

  function formatTime(ts: number) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="gallery-overlay" class:open={open} role="dialog" aria-label="Gallery">
  <div class="gallery-header">
    <button class="gallery-back" type="button" onclick={onClose} aria-label="Close gallery">
      &larr;
    </button>
    <span class="gallery-title">Gallery</span>
    <span class="gallery-count">{getGalleryItems().length}</span>
    <button class="gallery-clear" type="button" onclick={handleClear} aria-label="Clear all">
      {confirmClear ? 'Confirm' : 'Clear'}
    </button>
  </div>

  {#if selected}
    <div class="gallery-preview">
      <div class="preview-media">
        {#if selected.type === 'photo'}
          <img src={selected.url} alt={selected.filename} />
        {:else}
          <!-- svelte-ignore a11y_media_has_caption -->
          <video src={selected.url} controls playsinline></video>
        {/if}
      </div>
      <div class="preview-info">
        <span class="preview-type">{selected.type}</span>
        <span class="preview-time">{formatTime(selected.timestamp)}</span>
      </div>
      <div class="preview-actions">
        <button class="preview-btn" type="button" onclick={closePreview}>Back</button>
        {#if selected}
          <button class="preview-btn" type="button" onclick={() => deleteItem(selected!.id)}>Delete</button>
          <button class="preview-btn primary" type="button" onclick={() => downloadItem(selected!)}>Download</button>
          {#if typeof navigator.share === 'function'}
            <button class="preview-btn" type="button" onclick={() => shareItem(selected!)}>Share</button>
          {/if}
        {/if}
      </div>
    </div>
  {:else}
    <div class="gallery-grid">
      {#if getGalleryItems().length === 0}
        <div class="gallery-empty">
          <span class="empty-icon">&#9634;</span>
          <p class="empty-text">No captures yet</p>
        </div>
      {:else}
        {#each getGalleryItems() as item (item.id)}
          <button class="gallery-thumb" type="button" onclick={() => selectItem(item)} aria-label="View {item.filename}">
            {#if item.type === 'photo'}
              <img src={item.url} alt={item.filename} loading="lazy" />
            {:else}
              <video src={item.url} muted preload="metadata"></video>
              <span class="video-badge">REC</span>
            {/if}
          </button>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .gallery-overlay {
    position: absolute;
    inset: 0;
    z-index: 25;
    background: var(--bg, #000);
    display: flex;
    flex-direction: column;
    opacity: 0;
    pointer-events: none;
    transition: opacity 200ms cubic-bezier(0.22, 1, 0.36, 1);
    overflow: hidden;
  }

  .gallery-overlay.open {
    opacity: 1;
    pointer-events: auto;
  }

  .gallery-header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: max(16px, env(safe-area-inset-top)) 16px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.12);
  }

  .gallery-back {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: transparent;
    color: inherit;
    font-size: 1rem;
    cursor: pointer;
    transition: all 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
    flex-shrink: 0;
  }

  .gallery-back:active {
    transform: scale(0.94);
  }

  .gallery-title {
    font-size: 0.7rem;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.5);
    font-family: 'JetBrains Mono', monospace;
  }

  .gallery-count {
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    color: rgba(255, 255, 255, 0.3);
    font-family: 'JetBrains Mono', monospace;
  }

  .gallery-clear {
    margin-left: auto;
    padding: 6px 14px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: transparent;
    color: inherit;
    font-family: 'JetBrains Mono', monospace;
    font-size: 0.55rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    border-radius: 999px;
    cursor: pointer;
    transition: all 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .gallery-clear:active {
    transform: scale(0.94);
  }

  .gallery-grid {
    flex: 1;
    overflow-y: auto;
    padding: 2px;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 2px;
    scrollbar-width: none;
  }

  .gallery-grid::-webkit-scrollbar {
    display: none;
  }

  .gallery-empty {
    grid-column: 1 / -1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 80px 0;
  }

  .empty-icon {
    font-size: 2rem;
    opacity: 0.15;
  }

  .empty-text {
    font-size: 0.65rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.3);
    font-family: 'JetBrains Mono', monospace;
  }

  .gallery-thumb {
    position: relative;
    aspect-ratio: 1;
    border: none;
    background: rgba(255, 255, 255, 0.03);
    overflow: hidden;
    cursor: pointer;
    padding: 0;
  }

  .gallery-thumb img,
  .gallery-thumb video {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .video-badge {
    position: absolute;
    top: 6px;
    right: 6px;
    font-size: 0.45rem;
    letter-spacing: 0.06em;
    padding: 2px 5px;
    background: rgba(255, 51, 51, 0.85);
    color: #fff;
    border-radius: 3px;
    font-family: 'JetBrains Mono', monospace;
  }

  .gallery-preview {
    flex: 1;
    display: flex;
    flex-direction: column;
  }

  .preview-media {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }

  .preview-media img,
  .preview-media video {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }

  .preview-info {
    display: flex;
    justify-content: center;
    gap: 16px;
    padding: 12px 16px;
    border-top: 1px solid rgba(255, 255, 255, 0.12);
  }

  .preview-type {
    font-size: 0.6rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.5);
    font-family: 'JetBrains Mono', monospace;
  }

  .preview-time {
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    color: rgba(255, 255, 255, 0.3);
    font-family: 'JetBrains Mono', monospace;
  }

  .preview-actions {
    display: flex;
    justify-content: center;
    gap: 12px;
    padding: 16px max(16px, env(safe-area-inset-bottom));
    border-top: 1px solid rgba(255, 255, 255, 0.12);
  }

  .preview-btn {
    padding: 10px 20px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: transparent;
    color: inherit;
    font-family: 'JetBrains Mono', monospace;
    font-size: 0.6rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    border-radius: 4px;
    cursor: pointer;
    transition: all 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .preview-btn:active {
    transform: scale(0.97);
  }

  .preview-btn.primary {
    background: rgba(255, 255, 255, 0.95);
    color: #000;
    border-color: rgba(255, 255, 255, 0.95);
  }
</style>
