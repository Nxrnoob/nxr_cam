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
</script>

<div class="stock-grid" role="listbox" aria-label="Film stock selection">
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
        <img src={thumbUrls['__raw__']} alt="Raw" decoding="async" draggable="false" />
      {:else}
        <span class="stock-ph">raw</span>
      {/if}
    </div>
    <span class="stock-name">Raw</span>
  </button>

  {#each luts as lut (lut.id)}
    <button
      class="stock-cell"
      class:active={lut.id === activeLutId}
      type="button"
      role="option"
      aria-selected={lut.id === activeLutId}
      onclick={() => onSelect(lut.id)}
      ondblclick={() => onToggleFavorite(lut.id)}
      title="{lut.name} — double-click to star"
    >
      <div class="stock-img">
        {#if thumbUrls[lut.id]}
          <img src={thumbUrls[lut.id]} alt={lut.name} decoding="async" draggable="false" />
        {:else if thumbUrls['__raw__']}
          <img class="ungraded" src={thumbUrls['__raw__']} alt={lut.name} decoding="async" draggable="false" />
        {:else}
          <span class="stock-ph">lut</span>
        {/if}
        {#if favorites.includes(lut.id)}
          <span class="star-mark" aria-hidden="true">★</span>
        {/if}
      </div>
      <span class="stock-name">{lut.name}</span>
    </button>
  {/each}
</div>

<style>
  .stock-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    padding-bottom: 12px;
  }

  .stock-cell {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--ink-2);
    text-align: left;
    cursor: pointer;
    min-width: 0;
    content-visibility: auto;
    contain-intrinsic-size: 96px;
  }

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
    opacity: 0.36;
    filter: grayscale(0.5);
  }

  .stock-ph {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--muted);
  }

  .star-mark {
    position: absolute;
    top: 4px;
    right: 4px;
    font-size: 10px;
    color: var(--ink);
    background: var(--surface-scrim);
    padding: 0 3px;
  }

  .stock-name {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Mobile bottom sheet: compact horizontal film strip so live face stays visible above! */
  @media (max-width: 640px) {
    .stock-grid {
      display: flex;
      flex-direction: row;
      gap: 10px;
      overflow-x: auto;
      padding: 4px 0 8px;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
    }
    .stock-grid::-webkit-scrollbar {
      display: none;
    }
    .stock-cell {
      flex: 0 0 112px;
      content-visibility: visible;
    }
  }
</style>
