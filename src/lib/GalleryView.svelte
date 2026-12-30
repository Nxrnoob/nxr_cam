<script lang="ts">
  import { tick } from 'svelte'
  import {
    getGalleryItems,
    removeGalleryItem,
    clearGallery,
    getRawUrl,
    saveRegradedCopy,
    galleryState,
    ensureRawUrl,
    getStorageEstimate,
    type GalleryItem,
  } from './gallery.svelte'
  import { renderContactSheet, type ContactSheetItem } from './contactSheet'
  import { createSidecarJson } from './exifWriter'
  import { getSaveFolderName, saveBlobToDisk, shareMediaFile } from './fileSave'
  import RangeSlider from './RangeSlider.svelte'
  import {
    DEFAULT_GRADE,
    GRADE_LABELS,
    STAMP_LABELS,
    type GradeParams,
    type LutEntry,
    type StampDateFormat,
    type StampMode,
  } from './types'

  const STAMP_OPTIONS: Array<{ value: StampMode; label: string }> = [
    { value: 'off', label: STAMP_LABELS.off },
    { value: 'date', label: STAMP_LABELS.date },
    { value: 'datetime', label: STAMP_LABELS.datetime },
    { value: 'timecode', label: STAMP_LABELS.timecode },
    { value: 'camcorder', label: STAMP_LABELS.camcorder },
    { value: 'vhs', label: STAMP_LABELS.vhs },
    { value: 'filmframe', label: STAMP_LABELS.filmframe },
    { value: 'cine', label: STAMP_LABELS.cine },
  ]

  const DATE_FORMAT_OPTIONS: Array<{ value: StampDateFormat; label: string }> = [
    { value: 'ymd', label: "'YY MM DD" },
    { value: 'dmy', label: "DD MM 'YY" },
    { value: 'iso', label: 'YYYY.MM.DD' },
  ]

  let {
    open = false,
    onClose = () => {},
    initialId = null,
    luts = [],
    onRegrade,
    onPreviewRegrade,
    disabled = false,
    isRecording = false,
  }: {
    open: boolean
    onClose: () => void
    initialId?: string | null
    luts?: LutEntry[]
    disabled?: boolean
    isRecording?: boolean
    onPreviewRegrade?: (item: GalleryItem, grade: GradeParams, stamp: StampMode) => Promise<string | null>
    onRegrade?: (
      item: GalleryItem,
      opts: {
        grade: GradeParams
        stampMode: StampMode
        stampDateFormat: StampDateFormat
        lutName: string
      }
    ) => Promise<{ blob: Blob; width: number; height: number } | null>
  } = $props()

  let selectedId: string | null = $state(null)
  let confirmClear = $state(false)
  let renderingSheet = $state(false)
  let storageLabel = $state('')
  let statusMessage = $state('')
  let statusIsError = $state(false)
  let statusTimer: number | null = null

  // Non-destructive darkroom re-grade draft state
  let regrading = $state(false)
  let savingPrint = $state(false)
  let deleteConfirm = $state(false)
  let moreOpen = $state(false)
  let previewUrl = $state<string | null>(null)
  let previewVersion = 0
  let draftGrade: GradeParams = $state({ ...DEFAULT_GRADE })
  let draftStampMode: StampMode = $state('off')
  let draftDateFormat: StampDateFormat = $state('ymd')

  let overlayEl: HTMLDivElement | null = $state(null)
  let closeBtnEl: HTMLButtonElement | null = $state(null)
  let regradeSelectEl: HTMLSelectElement | null = $state(null)
  let prevFocus: HTMLElement | null = null
  let wasOpen = false

  const items = $derived(getGalleryItems())
  const selected = $derived(selectedId ? (items.find((i) => i.id === selectedId) ?? null) : null)
  const rawPreviewUrl = $derived(regrading && selected ? (getRawUrl(selected) ?? selected.url) : null)
  const hasSelectedLutInList = $derived(
    !draftGrade.lutId || luts.some((entry) => entry.id === draftGrade.lutId)
  )

  $effect(() => {
    const item = selected
    const grade = { ...draftGrade }
    const stamp = draftStampMode
    if (!regrading || !item || !onPreviewRegrade || disabled || isRecording) {
      previewVersion++
      if (previewUrl?.startsWith('blob:')) URL.revokeObjectURL(previewUrl)
      previewUrl = null
      return
    }
    const version = ++previewVersion
    void onPreviewRegrade(item, grade, stamp).then((url) => {
      if (version !== previewVersion || !regrading) {
        if (url?.startsWith('blob:')) URL.revokeObjectURL(url)
        return
      }
      if (previewUrl?.startsWith('blob:')) URL.revokeObjectURL(previewUrl)
      previewUrl = url
    }).catch(() => {})
  })

  function showStatus(msg: string, isError = false) {
    statusMessage = msg
    statusIsError = isError
    if (statusTimer !== null) window.clearTimeout(statusTimer)
    statusTimer = window.setTimeout(() => {
      statusMessage = ''
      statusIsError = false
      statusTimer = null
    }, 3200)
  }

  function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB'
    if (bytes < 1024 * 1024) {
      return `${Math.max(1, Math.round(bytes / 1024))} KB`
    }
    if (bytes >= 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  async function refreshStorageEstimate() {
    try {
      const est = await getStorageEstimate()
      if (!est.supported) {
        storageLabel = ''
        return
      }
      storageLabel = formatBytes(est.usage)
    } catch {
      storageLabel = ''
    }
  }

  function clonePlainGrade(src?: GradeParams | null, fallbackLutId?: string | null): GradeParams {
    return {
      lutId: src?.lutId !== undefined ? src.lutId : (fallbackLutId ?? DEFAULT_GRADE.lutId),
      lutIntensity: src?.lutIntensity ?? DEFAULT_GRADE.lutIntensity,
      exposure: src?.exposure ?? DEFAULT_GRADE.exposure,
      contrast: src?.contrast ?? DEFAULT_GRADE.contrast,
      shadows: src?.shadows ?? DEFAULT_GRADE.shadows,
      highlights: src?.highlights ?? DEFAULT_GRADE.highlights,
      saturation: src?.saturation ?? DEFAULT_GRADE.saturation,
      temperature: src?.temperature ?? DEFAULT_GRADE.temperature,
      tint: src?.tint ?? DEFAULT_GRADE.tint,
      grain: src?.grain ?? DEFAULT_GRADE.grain,
      grainSize: src?.grainSize ?? DEFAULT_GRADE.grainSize,
      halation: src?.halation ?? DEFAULT_GRADE.halation,
      vignette: src?.vignette ?? DEFAULT_GRADE.vignette,
      gateWeave: src?.gateWeave ?? DEFAULT_GRADE.gateWeave ?? 0,
      vhsEffect: src?.vhsEffect ?? DEFAULT_GRADE.vhsEffect,
    }
  }

  $effect(() => {
    const isOpen = open
    if (isOpen && !wasOpen) {
      prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      void refreshStorageEstimate()
      if (initialId && getGalleryItems().some((i) => i.id === initialId)) {
        selectedId = initialId
        void tick().then(() => closeBtnEl?.focus())
      } else {
        selectedId = null
        void tick().then(() => closeBtnEl?.focus())
      }
    } else if (!isOpen && wasOpen) {
      selectedId = null
      regrading = false
      if (previewUrl?.startsWith('blob:')) URL.revokeObjectURL(previewUrl)
      previewUrl = null
      savingPrint = false
      confirmClear = false
      statusMessage = ''
      statusIsError = false
      if (statusTimer !== null) {
        window.clearTimeout(statusTimer)
        statusTimer = null
      }
      if (prevFocus && prevFocus.isConnected) {
        prevFocus.focus()
      }
      prevFocus = null
    }
    wasOpen = isOpen
  })

  function openItem(item: GalleryItem) {
    selectedId = item.id
    regrading = false
    void tick().then(() => closeBtnEl?.focus())
  }

  function closeItem() {
    regrading = false
    selectedId = null
    void tick().then(() => closeBtnEl?.focus())
  }

  function deleteItem(id: string) {
    void removeGalleryItem(id)
    deleteConfirm = false
    if (selectedId === id) {
      regrading = false
      selectedId = null
      void tick().then(() => closeBtnEl?.focus())
    }
    void refreshStorageEstimate()
  }

  function handleClear() {
    if (!confirmClear) {
      confirmClear = true
      setTimeout(() => { confirmClear = false }, 3000)
      return
    }
    void clearGallery()
    regrading = false
    selectedId = null
    confirmClear = false
    void refreshStorageEstimate()
  }

  function triggerBlobDownload(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.append(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function downloadItem(item: GalleryItem) {
    const outcome = await saveBlobToDisk(item.blob, item.filename, item.url)
    if (outcome === 'folder') {
      showStatus(`Saved to ${getSaveFolderName() ?? 'folder'}`)
    } else if (outcome === 'download') {
      showStatus('Download started')
    } else if (outcome === 'error') {
      showStatus('Save failed', true)
    }
  }

  function downloadSidecar(item: GalleryItem) {
    const blob = createSidecarJson({
      stock: item.lutName ?? 'Raw',
      lutId: item.lutId ?? null,
      ev: item.ev,
      stamp: item.stampMode ?? 'off',
      width: item.width,
      height: item.height,
      capturedAt: item.timestamp,
      camera: item.deviceLabel || undefined,
    })
    const base = item.filename.replace(/\.[^.]+$/, '') || `nxr-${item.id}`
    triggerBlobDownload(blob, `${base}.json`)
    showStatus('Sidecar JSON saved')
  }

  async function handleExportContactSheet() {
    if (renderingSheet) return
    const current = getGalleryItems()
    if (current.length === 0) {
      showStatus('No captures to export', true)
      return
    }
    renderingSheet = true
    try {
      const sheetItems: ContactSheetItem[] = current.map((item) => ({
        id: item.id,
        url: item.url,
        kind: item.type,
        createdAt: item.timestamp,
        label: item.lutName,
        ev: item.ev,
      }))
      const blob = await renderContactSheet(sheetItems, {
        rollName: `ROLL ${String(current.length).padStart(2, '0')}`,
        filmStock: current[0]?.lutName ?? 'NXR SAFETY',
        format: 'image/jpeg',
        quality: 0.92,
      })
      triggerBlobDownload(blob, `nxr-contact-sheet-${Date.now()}.jpg`)
      showStatus('Contact sheet exported')
    } catch {
      showStatus('Contact sheet failed', true)
    } finally {
      renderingSheet = false
    }
  }

  async function shareItem(item: GalleryItem) {
    const outcome = await shareMediaFile(item.blob, item.filename, item.mime)
    showStatus(outcome === 'shared' ? 'Shared' : outcome === 'canceled' ? 'Share canceled' : outcome === 'failed' ? 'Share failed' : 'Sharing unavailable — use Download', outcome === 'failed' || outcome === 'unsupported')
  }

  function openRegrade(item: GalleryItem) {
    if (!item.rawBlob || disabled || isRecording) return
    if (regrading) {
      closeRegrade()
      return
    }
    ensureRawUrl(item)
    draftGrade = clonePlainGrade(item.gradeSnapshot, item.lutId ?? null)
    draftStampMode = item.stampMode ?? 'off'
    draftDateFormat = item.stampDateFormat ?? 'ymd'
    regrading = true
    void tick().then(() => regradeSelectEl?.focus())
  }

  function closeRegrade() {
    regrading = false
    if (previewUrl?.startsWith('blob:')) URL.revokeObjectURL(previewUrl)
    previewUrl = null
    void tick().then(() => closeBtnEl?.focus())
  }

  function resetDraft() {
    draftGrade = { ...DEFAULT_GRADE }
    draftStampMode = 'off'
    draftDateFormat = 'ymd'
  }

  function resolveLutName(lutId: string | null, item: GalleryItem): string {
    if (!lutId) return 'Raw'
    const matched = luts.find((entry) => entry.id === lutId)
    if (matched) return matched.name
    if (lutId === item.lutId && item.lutName) return item.lutName
    return lutId
  }

  async function handleSavePrint() {
    if (!selected || !selected.rawBlob || !onRegrade || savingPrint) return
    savingPrint = true
    const plainGrade = clonePlainGrade(draftGrade)
    const lutName = resolveLutName(plainGrade.lutId, selected)
    try {
      const result = await onRegrade(selected, {
        grade: plainGrade,
        stampMode: draftStampMode,
        stampDateFormat: draftDateFormat,
        lutName,
      })
      if (!result) {
        showStatus('Re-grade failed', true)
        return
      }
      const copy = await saveRegradedCopy(selected.id, {
        blob: result.blob,
        width: result.width,
        height: result.height,
        gradeSnapshot: plainGrade,
        lutName,
        lutId: plainGrade.lutId,
        stampMode: draftStampMode,
        stampDateFormat: draftDateFormat,
        ev: plainGrade.exposure,
      })
      if (!copy) { showStatus('Could not save copy', true); return }
      regrading = false
      showStatus(galleryState.lastStorageError ? 'Copy created; browser storage failed' : 'Copy saved')
      void refreshStorageEstimate()
      void tick().then(() => closeBtnEl?.focus())
    } catch {
      showStatus('Re-grade failed', true)
    } finally {
      savingPrint = false
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!open) return
    if (e.key === 'Escape') {
      if (regrading) {
        closeRegrade()
        e.preventDefault()
      } else if (selected) {
        closeItem()
        e.preventDefault()
      } else {
        onClose()
        e.preventDefault()
      }
      return
    }
    if (selected && !regrading && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && items.length > 1) {
      const index = items.findIndex((item) => item.id === selected.id)
      selectedId = items[(index + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length].id
      e.preventDefault()
      return
    }
    if (e.key === 'Tab' && overlayEl) {
      const focusables = Array.from(
        overlayEl.querySelectorAll<HTMLElement>(
          'button:not([disabled]), select:not([disabled]), [href], video[controls], [tabindex]:not([tabindex="-1"])'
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

  function formatEv(ev: number) {
    const rounded = Math.abs(ev) < 0.005 ? 0 : ev
    return `EV ${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}`
  }

  function formatPct(v: number) {
    return `${Math.round(v * 100)}%`
  }

  function formatSignedPct(v: number) {
    const pct = Math.round(v * 100)
    return `${pct > 0 ? '+' : ''}${pct}%`
  }

  function formatEvSlider(v: number) {
    const rounded = Math.abs(v) < 0.005 ? 0 : v
    return `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)} EV`
  }

  function formatStampLabel(mode: StampMode) {
    return STAMP_LABELS[mode]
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
      <span class="gal-count">{String(items.length).padStart(2, '0')}</span>
      {#if storageLabel}
        <span class="gal-storage" aria-label="Estimated storage used">{storageLabel}</span>
      {/if}
      <div class="gal-bar-actions">
        <button
          class="gal-btn"
          type="button"
          onclick={handleExportContactSheet}
          disabled={renderingSheet || items.length === 0}
          aria-busy={renderingSheet}
          aria-label={renderingSheet ? 'Rendering contact sheet' : 'Export 35mm contact sheet'}
        >
          {#if renderingSheet}
            Rendering…
          {:else}
            <span class="label-full">Contact Sheet</span>
            <span class="label-short">Sheet</span>
          {/if}
        </button>
        {#if items.length > 0}
          <button
            class="gal-btn"
            type="button"
            onclick={handleClear}
            aria-label={confirmClear ? 'Confirm clear all captures' : 'Clear all captures'}
          >
            {confirmClear ? 'Confirm' : 'Clear'}
          </button>
        {/if}
      </div>
    </header>

    {#if statusMessage}
      <div class="gal-status" class:error={statusIsError} role="status" aria-live="polite">
        {statusMessage}
      </div>
    {/if}
    {#if galleryState.lastStorageError}
      <div class="gal-storage-error" role="status">Storage: {galleryState.lastStorageError}</div>
    {/if}

    {#if selected}
      <div class="gal-preview">
        <div class="gal-body" class:regrading>
          <div class="gal-media">
            {#if selected.type === 'photo'}
              <img
                src={regrading ? (previewUrl ?? rawPreviewUrl ?? selected.url) : selected.url}
                alt={regrading ? `${selected.filename} re-grade preview` : selected.filename}
              />
              {#if regrading}
                <span class="gal-neg-badge">ORIGINAL</span>
                {#if !onPreviewRegrade}<span class="rg-hint">Live preview unavailable</span>{/if}
                {#if disabled || isRecording}<span class="rg-hint">Re-Grade unavailable while recording</span>{/if}
              {/if}
            {:else}
              <!-- svelte-ignore a11y_media_has_caption -->
              <video src={selected.url} controls playsinline></video>
            {/if}
          </div>

          {#if regrading && selected.rawBlob}
            <aside class="gal-regrade" aria-label="Darkroom Re-Grade">
              <div class="rg-head">
                <span class="rg-title">Darkroom</span>
                <button class="gal-btn rg-reset" type="button" onclick={resetDraft}>Reset</button>
              </div>

              <div class="rg-scroll">
                <label class="rg-field">
                  <span class="rg-label">Film stock</span>
                  <select
                    bind:this={regradeSelectEl}
                    class="rg-select"
                    value={draftGrade.lutId ?? ''}
                    onchange={(e) => {
                      const val = e.currentTarget.value
                      draftGrade.lutId = val === '' ? null : val
                    }}
                  >
                    <option value="">Original</option>
                    {#if !hasSelectedLutInList && draftGrade.lutId}
                      <option value={draftGrade.lutId}>
                        {selected.lutName ?? draftGrade.lutId}
                      </option>
                    {/if}
                    {#each luts as entry (entry.id)}
                      <option value={entry.id}>{entry.name}</option>
                    {/each}
                  </select>
                </label>

                <div class="rg-sliders">
                  <RangeSlider
                    label={GRADE_LABELS.exposure}
                    bind:value={draftGrade.exposure}
                    min={-2}
                    max={2}
                    step={0.05}
                    bipolar={true}
                    formatValue={formatEvSlider}
                  />
                  <RangeSlider label={GRADE_LABELS.shadows} bind:value={draftGrade.shadows} min={-0.25} max={0.25} step={0.01} bipolar formatValue={formatSignedPct} />
                  <RangeSlider label={GRADE_LABELS.highlights} bind:value={draftGrade.highlights} min={-0.5} max={0.5} step={0.02} bipolar formatValue={formatSignedPct} />
                  <RangeSlider
                    label="Contrast"
                    bind:value={draftGrade.contrast}
                    min={-0.5}
                    max={0.5}
                    step={0.02}
                    bipolar={true}
                    formatValue={formatSignedPct}
                  />
                  <RangeSlider
                    label="Saturation"
                    bind:value={draftGrade.saturation}
                    min={-1}
                    max={1}
                    step={0.02}
                    bipolar={true}
                    formatValue={formatSignedPct}
                  />
                  <RangeSlider
                    label={GRADE_LABELS.temperature}
                    bind:value={draftGrade.temperature}
                    min={-1}
                    max={1}
                    step={0.02}
                    bipolar={true}
                    formatValue={formatSignedPct}
                  />
                  <RangeSlider label={GRADE_LABELS.grainSize} bind:value={draftGrade.grainSize} min={0.5} max={3} step={0.05} formatValue={(v) => `${v.toFixed(2)} px`} />
                  <RangeSlider
                    label="Tint"
                    bind:value={draftGrade.tint}
                    min={-1}
                    max={1}
                    step={0.02}
                    bipolar={true}
                    formatValue={formatSignedPct}
                  />
                  <RangeSlider
                    label="Grain"
                    bind:value={draftGrade.grain}
                    min={0}
                    max={1}
                    step={0.02}
                    formatValue={formatPct}
                  />
                  <RangeSlider
                    label="Halation"
                    bind:value={draftGrade.halation}
                    min={0}
                    max={1}
                    step={0.02}
                    formatValue={formatPct}
                  />
                  <RangeSlider
                    label="Vignette"
                    bind:value={draftGrade.vignette}
                    min={0}
                    max={1}
                    step={0.02}
                    formatValue={formatPct}
                  />
                  <RangeSlider
                    label={GRADE_LABELS.lutIntensity}
                    bind:value={draftGrade.lutIntensity}
                    min={0}
                    max={1.5}
                    step={0.02}
                    formatValue={formatPct}
                  />
                  <RangeSlider label={GRADE_LABELS.vhsEffect} value={draftGrade.vhsEffect ? 1 : 0} min={0} max={1} step={1} formatValue={(v) => v ? 'On' : 'Off'} onChange={(v) => { draftGrade.vhsEffect = v >= 0.5 }} />
                  <RangeSlider
                    label={GRADE_LABELS.gateWeave}
                    value={draftGrade.gateWeave ?? 0}
                    min={0}
                    max={1}
                    step={0.02}
                    formatValue={formatPct}
                    onChange={(v) => {
                      draftGrade.gateWeave = v
                    }}
                  />
                </div>

                <div class="rg-group">
                  <span class="rg-label">Stamp</span>
                  <div class="rg-chips" role="group" aria-label="Stamp mode">
                    {#each STAMP_OPTIONS as opt (opt.value)}
                      <button
                        class="rg-chip"
                        class:active={draftStampMode === opt.value}
                        type="button"
                        aria-pressed={draftStampMode === opt.value}
                        onclick={() => {
                          draftStampMode = opt.value
                        }}
                      >
                        {STAMP_LABELS[opt.value]}
                      </button>
                    {/each}
                  </div>
                </div>

                <div class="rg-group">
                  <span class="rg-label">Date format</span>
                  <div class="rg-chips" role="group" aria-label="Date format">
                    {#each DATE_FORMAT_OPTIONS as opt (opt.value)}
                      <button
                        class="rg-chip"
                        class:active={draftDateFormat === opt.value}
                        type="button"
                        aria-pressed={draftDateFormat === opt.value}
                        onclick={() => {
                          draftDateFormat = opt.value
                        }}
                      >
                        {opt.label}
                      </button>
                    {/each}
                  </div>
                </div>
              </div>

              <div class="rg-foot">
                <button class="gal-btn" type="button" onclick={closeRegrade} disabled={savingPrint}>
                  Cancel
                </button>
                <button
                  class="gal-btn solid"
                  type="button"
                  onclick={handleSavePrint}
                  disabled={!onRegrade || savingPrint || disabled || isRecording}
                  aria-busy={savingPrint}
                >
                  {savingPrint ? 'Saving…' : 'Save Copy'}
                </button>
              </div>
            </aside>
          {/if}
        </div>

        {#if !regrading}
        <div class="gal-meta" aria-label="Capture metadata">
          <span>{selected.lutName ?? 'Original'}</span>
          {#if typeof selected.ev === 'number' && Number.isFinite(selected.ev)}
            <span>{formatEv(selected.ev)}</span>
          {/if}
          {#if selected.stampMode && selected.stampMode !== 'off'}
            <span>{formatStampLabel(selected.stampMode)}</span>
          {/if}
          {#if selected.width && selected.height}
            <span>{selected.width}×{selected.height}</span>
          {/if}
          <span>{formatTime(selected.timestamp)}</span>
        </div>

        <div class="gal-actions">
          {#if selected.type === 'photo'}
            <button
              class="gal-btn"
              class:active={regrading}
              type="button"
              onclick={() => openRegrade(selected!)}
              disabled={!selected.rawBlob || disabled || isRecording}
              aria-pressed={regrading}
              title={!selected.rawBlob ? 'No original saved for this shot' : undefined}
            >
              Re-Grade
            </button>
            {#if !selected.rawBlob}<span class="rg-availability">No original saved for this shot</span>{/if}
            {#if isRecording || disabled}<span class="rg-availability">Re-Grade is unavailable while recording</span>{/if}
          {/if}
          <button class="gal-btn danger" type="button" onclick={() => deleteConfirm ? deleteItem(selected!.id) : (deleteConfirm = true)}>{deleteConfirm ? 'Confirm delete' : 'Delete'}</button>
          <button class="gal-btn solid" type="button" onclick={() => downloadItem(selected!)}>Download</button>
          {#if typeof navigator.share === 'function'}
            <button class="gal-btn" type="button" onclick={() => shareItem(selected!)}>Share</button>
          {/if}
          {#if items.length > 1}
            <button class="gal-btn" type="button" onclick={() => { const i = items.findIndex((v) => v.id === selected!.id); selectedId = items[(i - 1 + items.length) % items.length].id }} aria-label="Previous capture">‹ Prev</button>
            <button class="gal-btn" type="button" onclick={() => { const i = items.findIndex((v) => v.id === selected!.id); selectedId = items[(i + 1) % items.length].id }} aria-label="Next capture">Next ›</button>
          {/if}
          <button class="gal-btn" type="button" aria-expanded={moreOpen} onclick={() => moreOpen = !moreOpen}>More</button>
          {#if moreOpen}<button class="gal-btn" type="button" onclick={() => downloadSidecar(selected!)}>JSON sidecar</button>{/if}
        </div>
        {/if}
      </div>
    {:else}
      <div class="gal-grid">
        {#if items.length === 0}
          <div class="gal-empty">
            <p>No captures yet</p>
            <span>Local only</span>
          </div>
        {:else}
          {#each items as item (item.id)}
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
              {#if item.rawBlob}
                <span class="gal-tag top-left">ORIGINAL</span>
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
    animation: gal-enter 180ms ease-out both;
  }

  @keyframes gal-enter { from { opacity: 0; transform: translateY(4px) } to { opacity: 1; transform: translateY(0) } }
  @media (prefers-reduced-motion: reduce) { .gal-overlay { animation: none; } }

  .gal-bar {
    display: flex;
    align-items: center;
    gap: 12px;
    height: calc(48px + env(safe-area-inset-top));
    padding: env(safe-area-inset-top) max(16px, env(safe-area-inset-right)) 0 max(16px, env(safe-area-inset-left));
    border-bottom: 1px solid var(--rule);
    background: var(--ground);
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
    flex-shrink: 0;
  }

  .gal-icon:hover {
    border-color: var(--ink);
  }

  .gal-title {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 400;
    letter-spacing: 0.02em;
    flex-shrink: 0;
  }

  .gal-count {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }

  .gal-storage {
    padding: 3px 7px;
    border: 1px solid var(--rule);
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--ink-2);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .gal-bar-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .gal-status {
    padding: 6px max(16px, env(safe-area-inset-right)) 6px max(16px, env(safe-area-inset-left));
    border-bottom: 1px solid var(--rule);
    background: var(--surface);
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--ink-2);
    flex-shrink: 0;
  }

  .gal-status.error {
    color: var(--signal-text);
    border-bottom-color: var(--signal-border);
  }

  .gal-storage-error {
    padding: 7px 16px;
    color: var(--signal-text);
    background: var(--surface);
    border-bottom: 1px solid var(--signal-border);
    font-size: 12px;
    flex-shrink: 0;
  }

  .gal-btn {
    height: 32px;
    padding: 0 12px;
    border: 1px solid var(--rule-strong);
    background: transparent;
    color: var(--ink);
    font-family: var(--font-mono);
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }

  .gal-btn:hover:not(:disabled) {
    border-color: var(--ink);
  }

  .gal-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .gal-btn.active {
    border-color: var(--ink);
    background: var(--surface-2);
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
    border: 1px solid var(--rule);
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--ink);
    line-height: 1.2;
  }

  .gal-tag.top-left {
    top: 6px;
    left: 6px;
    letter-spacing: 0.06em;
  }

  .gal-tag.right {
    top: 6px;
    right: 6px;
  }

  .gal-tag.left {
    bottom: 6px;
    left: 6px;
    max-width: calc(100% - 12px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .gal-preview {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .gal-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: row;
  }

  .gal-media {
    position: relative;
    flex: 1;
    min-width: 0;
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
    display: block;
  }

  .gal-neg-badge {
    position: absolute;
    top: 28px;
    left: 28px;
    padding: 3px 7px;
    border: 1px solid var(--amber);
    background: var(--surface-scrim);
    font-family: var(--font-mono);
    font-size: 10px;
    letter-spacing: 0.08em;
    color: var(--ink);
  }

  .gal-regrade {
    width: 320px;
    flex-shrink: 0;
    border-left: 1px solid var(--rule);
    background: var(--surface);
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding-right: env(safe-area-inset-right);
  }

  .rg-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 14px;
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .rg-title {
    font-family: var(--font-display);
    font-size: 16px;
    letter-spacing: 0.03em;
    color: var(--ink);
  }

  .rg-reset {
    height: 28px;
    padding: 0 10px;
    font-size: 10px;
  }

  .rg-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .rg-field,
  .rg-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .rg-label {
    font-size: 12px;
    color: var(--muted);
  }

  .rg-hint { position: absolute; top: 52px; left: 28px; color: var(--muted); font-size: 11px; background: var(--surface-scrim); padding: 4px 7px; }
  .rg-availability { align-self: center; color: var(--muted); font-size: 11px; }

  .rg-select {
    width: 100%;
    height: 34px;
    padding: 0 8px;
    border: 1px solid var(--rule-strong);
    background: var(--ground);
    color: var(--ink);
    font-family: var(--font-mono);
    font-size: 11px;
  }

  .rg-sliders {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .rg-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .rg-chip {
    height: 28px;
    padding: 0 9px;
    border: 1px solid var(--rule);
    background: transparent;
    color: var(--ink-2);
    font-family: var(--font-mono);
    font-size: 10px;
    cursor: pointer;
  }

  .rg-chip:hover {
    border-color: var(--ink-2);
    color: var(--ink);
  }

  .rg-chip.active {
    background: var(--ink);
    color: var(--ground);
    border-color: var(--ink);
  }

  .rg-foot {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    padding: 10px 14px;
    border-top: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .gal-meta {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0;
    padding: 8px max(16px, env(safe-area-inset-right)) 8px max(16px, env(safe-area-inset-left));
    border-top: 1px solid var(--rule);
    background: var(--ground);
    flex-shrink: 0;
  }

  .gal-meta span { color: var(--ink-2); font-size: 11px; }
  .gal-meta span + span::before { content: ' · '; color: var(--muted); white-space: pre; }

  .gal-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    padding: 12px max(16px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
    border-top: 1px solid var(--rule);
    background: var(--ground);
    flex-shrink: 0;
  }

  @media (max-width: 820px) {
    .gal-body.regrading {
      flex-direction: column;
    }

    .gal-body.regrading .gal-media {
      flex: 0 0 38%;
      padding: 12px;
    }

    .gal-regrade {
      width: 100%;
      flex: 1;
      border-left: none;
      border-top: 1px solid var(--rule);
      padding-left: env(safe-area-inset-left);
      padding-right: env(safe-area-inset-right);
    }
  }

  @media (pointer: coarse), (max-width: 640px), (max-height: 500px) and (orientation: landscape) {
    .gal-bar {
      height: calc(56px + env(safe-area-inset-top));
      gap: 8px;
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

    .rg-reset {
      min-width: 44px;
      min-height: 44px;
    }

    .rg-select {
      min-height: 44px;
    }

    .rg-chip {
      min-width: 44px;
      min-height: 44px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
  }

  .label-short {
    display: none;
  }

  @media (max-width: 640px) {
    .label-full {
      display: none;
    }

    .label-short {
      display: inline;
    }

    .gal-bar {
      padding-left: max(10px, env(safe-area-inset-left));
      padding-right: max(10px, env(safe-area-inset-right));
      gap: 6px;
    }

    .gal-title {
      font-size: 16px;
    }

    .gal-storage {
      padding: 2px 5px;
      font-size: 9px;
    }

    .gal-bar-actions {
      gap: 4px;
    }

    .gal-btn {
      padding: 0 9px;
      font-size: 10px;
    }

    .gal-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      padding: 10px max(10px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left));
    }
  }
</style>
