<script lang="ts">
  let {
    label,
    value = $bindable(0),
    min = 0,
    max = 1,
    step = 0.01,
    bipolar = false,
    formatValue = (v: number) => `${Math.round(v * 100)}%`,
    tag = '',
    onTagClick,
    onChange,
  }: {
    label: string
    value: number
    min?: number
    max?: number
    step?: number
    bipolar?: boolean
    formatValue?: (v: number) => string
    tag?: string
    onTagClick?: () => void
    onChange?: (v: number) => void
  } = $props()

  let trackEl: HTMLDivElement | null = $state(null)
  let dragging = $state(false)

  const pct = $derived(Math.max(0, Math.min(100, ((value - min) / (max - min || 1)) * 100)))
  const fillLeft = $derived(bipolar ? Math.min(50, pct) : 0)
  const fillWidth = $derived(bipolar ? Math.abs(pct - 50) : pct)

  function snap(raw: number): number {
    const clamped = Math.max(min, Math.min(max, raw))
    const stepped = Math.round((clamped - min) / step) * step + min
    return Number(stepped.toFixed(6))
  }

  function updateFromPointer(clientX: number) {
    if (!trackEl) return
    const rect = trackEl.getBoundingClientRect()
    const t = Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)))
    const next = snap(min + t * (max - min))
    if (next !== value) {
      value = next
      onChange?.(next)
    }
  }

  function handlePointerDown(e: PointerEvent) {
    if (!trackEl) return
    dragging = true
    trackEl.setPointerCapture(e.pointerId)
    updateFromPointer(e.clientX)
  }

  function handlePointerMove(e: PointerEvent) {
    if (!dragging) return
    updateFromPointer(e.clientX)
  }

  function handlePointerUp(e: PointerEvent) {
    if (!dragging) return
    dragging = false
    trackEl?.releasePointerCapture(e.pointerId)
  }

  function handleReset() {
    const center = bipolar ? (min + max) / 2 : min
    value = snap(center)
    onChange?.(value)
  }

  function handleKeydown(e: KeyboardEvent) {
    let next: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      next = snap(value + step)
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      next = snap(value - step)
    } else if (e.key === 'PageUp') {
      next = snap(value + step * 10)
    } else if (e.key === 'PageDown') {
      next = snap(value - step * 10)
    } else if (e.key === 'Home') {
      next = snap(min)
    } else if (e.key === 'End') {
      next = snap(max)
    }
    if (next === null) return
    e.preventDefault()
    e.stopPropagation()
    if (next !== value) {
      value = next
      onChange?.(next)
    }
  }
</script>

<div class="range-row" class:dragging>
  <div class="range-head">
    <span class="range-label">
      {label}
      {#if tag}
        {#if onTagClick}
          <button class="range-tag" type="button" onclick={onTagClick}>{tag}</button>
        {:else}
          <span class="range-tag">{tag}</span>
        {/if}
      {/if}
    </span>
    <span class="range-val">{formatValue(value)}</span>
  </div>

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={trackEl}
    class="range-track"
    role="slider"
    tabindex="0"
    aria-label={label}
    aria-valuemin={min}
    aria-valuemax={max}
    aria-valuenow={value}
    aria-valuetext={formatValue(value)}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    ondblclick={handleReset}
    onkeydown={handleKeydown}
  >
    <span class="range-rail"></span>
    {#if bipolar}
      <span class="range-zero"></span>
    {/if}
    <span class="range-fill" style:left={`${fillLeft}%`} style:width={`${fillWidth}%`}></span>
    <span class="range-thumb" style:left={`${pct}%`}></span>
  </div>
</div>

<style>
  .range-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
    user-select: none;
    touch-action: none;
  }

  .range-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .range-label {
    font-size: 12px;
    color: var(--ink-2);
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .range-val {
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
  }

  .range-tag {
    border: 1px solid var(--rule-strong);
    background: transparent;
    color: var(--ink-2);
    font-family: var(--font-mono);
    font-size: 10px;
    padding: 1px 5px;
    cursor: pointer;
  }

  .range-tag:hover {
    border-color: var(--ink);
    color: var(--ink);
  }

  .range-track {
    position: relative;
    height: 18px;
    margin: 0 3px;
    cursor: ew-resize;
    outline: none;
    display: flex;
    align-items: center;
  }

  .range-track::before {
    content: '';
    position: absolute;
    inset: -13px 0;
    min-height: 44px;
  }

  .range-track:focus-visible {
    outline: none;
    box-shadow: 0 0 0 2px var(--ground), 0 0 0 3px var(--ink);
  }

  .range-rail {
    position: absolute;
    left: 0;
    right: 0;
    height: 1px;
    background: var(--rule-strong);
  }

  .range-zero {
    position: absolute;
    left: 50%;
    width: 1px;
    height: 9px;
    background: var(--muted);
    transform: translateX(-0.5px);
    pointer-events: none;
  }

  .range-fill {
    position: absolute;
    height: 2px;
    background: var(--ink);
    pointer-events: none;
  }

  .range-thumb {
    position: absolute;
    width: 3px;
    height: 13px;
    background: var(--ink);
    transform: translateX(-50%);
    pointer-events: none;
    transition: transform 140ms var(--ease-out);
  }

  .dragging .range-thumb {
    transform: translateX(-50%) scaleY(1.25);
  }

  @media (pointer: coarse), (max-width: 640px), (max-height: 500px) and (orientation: landscape) {
    .range-tag {
      min-width: 44px;
      min-height: 44px;
      padding: 0 10px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
  }
</style>
