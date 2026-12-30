<script lang="ts">
  import type { LutEntry } from './types'

  let {
    luts = [],
    activeLutId = null,
    favorites = [],
    thumbUrls = {},
    onSelect = () => {},
    onToggleFavorite = () => {},
  }: {
    luts: LutEntry[]
    activeLutId: string | null
    favorites: string[]
    thumbUrls: Record<string, string>
    onSelect: (id: string | null) => void
    onToggleFavorite: (id: string) => void
  } = $props()
  let isMobileStrip = $state(false)

  $effect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia('(max-width: 640px)')
    const sync = () => { isMobileStrip = mq.matches }
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  })
</script>

<div class="stock-strip-wrap">
  <div
    class="stock-grid"
    role="listbox"
    aria-label="Film stock selection"
    aria-orientation={isMobileStrip ? 'horizontal' : undefined}
  >
    <div class="stock-item" role="none">
      <button
        class="stock-cell"
        class:active={activeLutId === null}
        type="button"
        role="option"
        aria-selected={activeLutId === null}
        onclick={() => onSelect(null)}
      >
        <div class="stock-img">
          {#if thumbUrls['__raw__']}
            <img src={thumbUrls['__raw__']} alt="Original (Raw)" decoding="async" draggable="false" />
          {:else}
            <span class="stock-ph">raw</span>
          {/if}
        </div>
          <span class="stock-name">Original · Raw</span>
      </button>
    </div>

    {#each luts as lut (lut.id)}
      {@const isFav = favorites.includes(lut.id)}
      {@const isActive = lut.id === activeLutId}
      <div class="stock-item" class:active={isActive} role="none">
        <button
          class="stock-cell"
          class:active={isActive}
          type="button"
          role="option"
          aria-selected={isActive}
          onclick={() => onSelect(lut.id)}
          ondblclick={() => onToggleFavorite(lut.id)}
          title={lut.name}
        >
          <div class="stock-img">
            {#if thumbUrls[lut.id]}
              <img src={thumbUrls[lut.id]} alt={lut.name} decoding="async" draggable="false" />
            {:else if thumbUrls['__raw__']}
              <img class="ungraded" src={thumbUrls['__raw__']} alt={lut.name} decoding="async" draggable="false" />
            {:else}
              <span class="stock-ph">lut</span>
            {/if}
          </div>
          <span class="stock-name">{lut.name}</span>
        </button>

        <button
          class="stock-star"
          class:fav={isFav}
          type="button"
          aria-pressed={isFav}
          aria-label={isFav ? `Unstar ${lut.name}` : `Star ${lut.name}`}
          title={isFav ? 'Remove from favorites' : 'Add to favorites'}
          onclick={() => onToggleFavorite(lut.id)}
        >
          <span class="star-glyph" aria-hidden="true">{isFav ? '★' : '☆'}</span>
        </button>
      </div>
    {/each}
  </div>
</div>

<style>
  .stock-strip-wrap {
    position: relative;
  }

  .stock-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    padding-bottom: 12px;
  }

  .stock-item {
    position: relative;
    min-width: 0;
    content-visibility: auto;
    contain-intrinsic-size: 96px;
  }

  .stock-cell {
    display: flex;
    flex-direction: column;
    gap: 5px;
    width: 100%;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--ink-2);
    text-align: left;
    cursor: pointer;
    min-width: 0;
  }

  .stock-cell:focus-visible { outline: 2px solid var(--ink); outline-offset: 3px; }

  .stock-cell:hover .stock-img {
    border-color: var(--ink-2);
  }

  .stock-cell.active .stock-img {
    border-color: var(--ink);
  }

  .stock-cell.active .stock-name {
    color: var(--ink);
    font-weight: 500;
  }

  .stock-img {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    background: var(--surface-2);
    border: 1px solid var(--rule);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: border-color 140ms var(--ease-out);
  }

  .stock-img img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    pointer-events: none;
  }

  .stock-img img.ungraded {
    opacity: 1;
    filter: none;
  }

  .stock-ph {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--muted);
  }

  .stock-star {
    position: absolute;
    top: 0;
    right: 0;
    width: 28px;
    height: 28px;
    padding: 3px;
    border: none;
    background: transparent;
    cursor: pointer;
    display: flex;
    align-items: flex-start;
    justify-content: flex-end;
    opacity: 0.55;
    transition: opacity 140ms var(--ease-out);
  }

  .stock-item:hover .stock-star,
  .stock-item.active .stock-star,
  .stock-star.fav,
  .stock-star:focus-visible {
    opacity: 1;
  }

  .star-glyph {
    width: 18px;
    height: 18px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    line-height: 1;
    color: var(--ink-2);
    background: var(--surface-scrim);
    border: 1px solid var(--rule);
  }

  .stock-star.fav .star-glyph {
    color: var(--ground);
    background: var(--ink);
    border-color: var(--ink);
  }

  .stock-name {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  @media (pointer: coarse), (max-width: 640px), (max-height: 500px) and (orientation: landscape) {
    .stock-star {
      width: 44px;
      height: 44px;
      opacity: 0.85;
    }
  }

  /* Mobile bottom sheet: compact horizontal film strip so live face stays visible above! */
  @media (max-width: 640px) {
    .stock-strip-wrap::after {
      content: '';
      position: absolute;
      top: 0;
      right: 0;
      bottom: 0;
      width: 28px;
      background: linear-gradient(to left, var(--surface), transparent);
      pointer-events: none;
    }

    .stock-grid {
      display: flex;
      flex-direction: row;
      gap: 10px;
      overflow-x: auto;
      padding: 4px 24px 8px 0;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
    }
    .stock-grid::-webkit-scrollbar {
      display: none;
    }
    .stock-item {
      flex: 0 0 118px;
      content-visibility: visible;
    }
  }
</style>
