<script lang="ts">
  import { tick } from 'svelte'
  import {
    getGalleryItems,
    removeGalleryItem,
    clearGallery,
    type GalleryItem,
  } from './gallery.svelte'

  let {
    open = false,
    onClose = () => {},
  }: {
    open: boolean
    onClose: () => void
  } = $props()

  let selected: GalleryItem | null = $state(null)
  let confirmClear = $state(false)
  let overlayEl: HTMLDivElement | null = $state(null)
  let closeBtnEl: HTMLButtonElement | null = $state(null)
  let backBtnEl: HTMLButtonElement | null = $state(null)
  let prevFocus: HTMLElement | null = null
  let wasOpen = false

  $effect(() => {
    const isOpen = open
    if (isOpen && !wasOpen) {
      prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      void tick().then(() => closeBtnEl?.focus())
    } else if (!isOpen && wasOpen) {
      selected = null
      confirmClear = false
      if (prevFocus && prevFocus.isConnected) {
        prevFocus.focus()
      }
      prevFocus = null
    }
    wasOpen = isOpen
  })

  function openItem(item: GalleryItem) {
    selected = item
    void tick().then(() => backBtnEl?.focus())
  }

  function closeItem() {
    selected = null
    void tick().then(() => closeBtnEl?.focus())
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
    if (!(navigator.canShare?.({ files: [file] }) ?? false)) return
    try {
      await navigator.share({ files: [file], title: item.filename })
    } catch {
      // canceled
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!open) return
    if (e.key === 'Escape') {
      if (selected) {
        closeItem()
        e.preventDefault()
      } else {
        onClose()
        e.preventDefault()
      }
      return
    }
    if (e.key === 'Tab' && overlayEl) {
      const focusables = Array.from(
        overlayEl.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], video[controls], [tabindex]:not([tabindex="-1"])'
        )
      )
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }

  function formatTime(ts: number) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div bind:this={overlayEl} class="gal-overlay" role="dialog" aria-modal="true" aria-label="Captures">
    <header class="gal-bar">
      <button bind:this={closeBtnEl} class="gal-icon" type="button" onclick={onClose} aria-label="Close">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>
      <span class="gal-title">Captures</span>
      <span class="gal-count">{String(getGalleryItems().length).padStart(2, '0')}</span>
      {#if getGalleryItems().length > 0}
        <button
          class="gal-btn"
          type="button"
          onclick={handleClear}
          aria-label={confirmClear ? 'Confirm clear all captures' : 'Clear all captures'}
        >
          {confirmClear ? 'Confirm' : 'Clear'}
        </button>
      {/if}
    </header>

    {#if selected}
      <div class="gal-preview">
        <div class="gal-media">
          {#if selected.type === 'photo'}
            <img src={selected.url} alt={selected.filename} />
          {:else}
            <!-- svelte-ignore a11y_media_has_caption -->
            <video src={selected.url} controls playsinline></video>
          {/if}
        </div>
        <div class="gal-meta">
          <span>{selected.lutName ?? 'Raw'}</span>
          {#if selected.width && selected.height}
            <span class="mono">{selected.width}×{selected.height}</span>
          {/if}
          {#if selected.burstFrames}
            <span class="mono">{selected.burstFrames}f</span>
          {/if}
          <span class="mono">{formatTime(selected.timestamp)}</span>
        </div>
        <div class="gal-actions">
          <button bind:this={backBtnEl} class="gal-btn" type="button" onclick={closeItem}>Back</button>
          <button class="gal-btn danger" type="button" onclick={() => deleteItem(selected!.id)}>Delete</button>
          <button class="gal-btn solid" type="button" onclick={() => downloadItem(selected!)}>Download</button>
          {#if typeof navigator.share === 'function'}
            <button class="gal-btn" type="button" onclick={() => shareItem(selected!)}>Share</button>
          {/if}
        </div>
      </div>
    {:else}
      <div class="gal-grid">
        {#if getGalleryItems().length === 0}
          <div class="gal-empty">
            <p>No captures yet</p>
            <span>Local only</span>
          </div>
        {:else}
          {#each getGalleryItems() as item (item.id)}
            <button
              class="gal-cell"
              type="button"
              onclick={() => openItem(item)}
              aria-label="View {item.filename}"
            >
              {#if item.type === 'photo'}
                <img src={item.url} alt={item.filename} loading="lazy" />
              {:else}
                <video src={item.url} muted preload="metadata"></video>
                <span class="gal-tag right">Video</span>
              {/if}
              {#if item.lutName && item.lutName !== 'Raw'}
                <span class="gal-tag left">{item.lutName}</span>
              {/if}
            </button>
          {/each}
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .gal-overlay {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: var(--ground);
    display: flex;
    flex-direction: column;
  }

  .gal-bar {
    display: flex;
    align-items: center;
    gap: 14px;
    height: calc(48px + env(safe-area-inset-top));
    padding: env(safe-area-inset-top) max(16px, env(safe-area-inset-right)) 0 max(16px, env(safe-area-inset-left));
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .gal-icon {
    width: 34px;
    height: 34px;
    border: 1px solid var(--rule);
    background: transparent;
    color: var(--ink);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .gal-icon:hover {
    border-color: var(--ink);
  }

  .gal-title {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 400;
    letter-spacing: 0.02em;
  }

  .gal-count {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
  }

  .gal-bar .gal-btn {
    margin-left: auto;
  }

  .gal-btn {
    height: 32px;
    padding: 0 14px;
    border: 1px solid var(--rule-strong);
    background: transparent;
    color: var(--ink);
    font-family: var(--font-mono);
    font-size: 11px;
    cursor: pointer;
  }

  .gal-btn:hover {
    border-color: var(--ink);
  }

  .gal-btn.solid {
    background: var(--ink);
    color: var(--ground);
    border-color: var(--ink);
  }

  .gal-btn.danger {
    color: var(--signal-text);
    border-color: var(--signal-border);
  }

  .gal-grid {
    flex: 1;
    overflow-y: auto;
    padding: 16px max(16px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 10px;
    align-content: start;
  }

  .gal-empty {
    grid-column: 1 / -1;
    padding: 120px 20px;
    text-align: center;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .gal-empty p {
    font-size: 15px;
    color: var(--ink);
  }

  .gal-empty span {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
  }

  .gal-cell {
    position: relative;
    aspect-ratio: 16 / 10;
    border: 1px solid var(--rule);
    background: var(--surface);
    padding: 0;
    overflow: hidden;
    cursor: pointer;
  }

  .gal-cell:hover {
    border-color: var(--ink);
  }

  .gal-cell img,
  .gal-cell video {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .gal-tag {
    position: absolute;
    padding: 2px 6px;
    background: var(--surface-scrim);
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--ink);
  }

  .gal-tag.right { top: 6px; right: 6px; }
  .gal-tag.left { bottom: 6px; left: 6px; max-width: calc(100% - 12px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .gal-preview {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .gal-media {
    flex: 1;
    min-height: 0;
    padding: 20px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .gal-media img,
  .gal-media video {
    max-width: 100%;
    max-height: 100%;
    border: 1px solid var(--rule);
  }

  .gal-meta {
    display: flex;
    justify-content: center;
    gap: 16px;
    padding: 8px 16px;
    font-size: 12px;
    color: var(--ink-2);
  }

  .gal-meta .mono {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
  }

  .gal-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    padding: 12px max(16px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
    border-top: 1px solid var(--rule);
  }

  @media (pointer: coarse), (max-width: 640px), (max-height: 500px) and (orientation: landscape) {
    .gal-bar {
      height: calc(56px + env(safe-area-inset-top));
    }

    .gal-icon {
      width: 44px;
      height: 44px;
    }

    .gal-btn {
      min-width: 44px;
      min-height: 44px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
  }

  @media (max-width: 640px) {
    .gal-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      padding: 10px max(10px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left));
    }
  }
</style>
