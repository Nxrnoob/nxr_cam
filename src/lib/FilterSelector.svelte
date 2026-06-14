<script lang="ts">
  import type { FilterType } from './filterRenderer'

  export let filters: FilterType[] = []
  export let activeFilter: FilterType = 'original'
  export let onFilterChange: (filter: FilterType) => void = () => {}

  const filterLabels: Record<FilterType, string> = {
    original: 'Original',
    vhs: 'VHS',
    sepia: 'Sepia',
    hicontrast: 'B&W',
    noise: 'Grain',
  }
</script>

<div class="filter-strip" role="listbox" aria-label="Filter selection">
  {#each filters as filter}
    <button
      class="filter-item"
      class:active={filter === activeFilter}
      type="button"
      role="option"
      aria-selected={filter === activeFilter}
      onclick={() => onFilterChange(filter)}
    >
      <span class="filter-label">{filterLabels[filter]}</span>
    </button>
  {/each}
</div>

<style>
  .filter-strip {
    position: absolute;
    bottom: max(140px, calc(env(safe-area-inset-bottom) + 140px));
    left: 0;
    right: 0;
    z-index: 10;
    display: flex;
    gap: 8px;
    padding: 0 16px;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
  }

  .filter-strip::-webkit-scrollbar {
    display: none;
  }

  .filter-item {
    flex-shrink: 0;
    padding: 8px 16px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.03);
    color: rgba(255, 255, 255, 0.5);
    font-family: 'JetBrains Mono', monospace;
    font-size: 0.6rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    border-radius: 999px;
    cursor: pointer;
    transition: all 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .filter-item:active {
    transform: scale(0.94);
  }

  .filter-item:hover {
    border-color: rgba(255, 255, 255, 0.28);
    color: rgba(255, 255, 255, 0.8);
  }

  .filter-item.active {
    background: rgba(255, 255, 255, 0.95);
    color: #000;
    border-color: rgba(255, 255, 255, 0.95);
  }

  .filter-label {
    white-space: nowrap;
  }
</style>
