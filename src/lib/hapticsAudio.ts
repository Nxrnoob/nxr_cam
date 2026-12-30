export type ShutterSoundKind = 'photo' | 'video-start' | 'video-stop' | 'lever' | 'detent'
export type HapticKind = 'tap' | 'shutter' | 'tick' | 'record'

let audioCtx: AudioContext | null = null
let masterGain: GainNode | null = null
let noiseBuffer: AudioBuffer | null = null

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null
  const w = window as Window & { webkitAudioContext?: typeof AudioContext }
  return window.AudioContext ?? w.webkitAudioContext ?? null
}

function ensureAudio(): { ctx: AudioContext; out: GainNode; noise: AudioBuffer } | null {
  const Ctor = getAudioContextCtor()
  if (!Ctor) return null

  let createdCtx: AudioContext | null = null
  try {
    if (!audioCtx || audioCtx.state === 'closed') {
      const ctx = new Ctor()
      createdCtx = ctx
      const gain = ctx.createGain()
      gain.gain.value = 0.55
      gain.connect(ctx.destination)
      const noise = createNoiseBuffer(ctx, 0.12)
      // Assign only after the whole graph built successfully so a partial
      // initialization never leaves dangling globals.
      audioCtx = ctx
      masterGain = gain
      noiseBuffer = noise
    }

    if (audioCtx.state === 'suspended') {
      // Ignore autoplay rejection; next user gesture will retry.
      void audioCtx.resume().catch(() => {})
    }

    if (!masterGain || !noiseBuffer) return null
    return { ctx: audioCtx, out: masterGain, noise: noiseBuffer }
  } catch {
    if (createdCtx) {
      try {
        if (createdCtx.state !== 'closed') void createdCtx.close().catch(() => {})
      } catch {
        // ignore
      }
      if (audioCtx === createdCtx) {
        audioCtx = null
        masterGain = null
        noiseBuffer = null
      }
    }
    return null
  }
}

function createNoiseBuffer(ctx: AudioContext, durationSec: number): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec))
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
  const data = buffer.getChannelData(0)
  let last = 0
  for (let i = 0; i < length; i++) {
    // Slightly shaped white noise reduces harsh digital hiss.
    const white = Math.random() * 2 - 1
    last = 0.85 * white + 0.15 * last
    data[i] = last
  }
  return buffer
}

function triggerNoiseBurst(
  ctx: AudioContext,
  out: AudioNode,
  buffer: AudioBuffer,
  startTime: number,
  duration: number,
  filterType: BiquadFilterType,
  freq: number,
  q: number,
  peakGain: number
) {
  const src = ctx.createBufferSource()
  src.buffer = buffer

  const filter = ctx.createBiquadFilter()
  filter.type = filterType
  filter.frequency.setValueAtTime(freq, startTime)
  filter.Q.setValueAtTime(q, startTime)

  const env = ctx.createGain()
  env.gain.setValueAtTime(0.0001, startTime)
  env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peakGain), startTime + 0.0018)
  env.gain.exponentialRampToValueAtTime(0.0001, startTime + duration)

  src.connect(filter)
  filter.connect(env)
  env.connect(out)

  src.start(startTime)
  src.stop(startTime + duration + 0.005)
}

function triggerBodyClick(
  ctx: AudioContext,
  out: AudioNode,
  startTime: number,
  duration: number,
  startFreq: number,
  endFreq: number,
  peakGain: number,
  wave: OscillatorType = 'triangle'
) {
  const osc = ctx.createOscillator()
  osc.type = wave
  osc.frequency.setValueAtTime(startFreq, startTime)
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), startTime + duration)

  const env = ctx.createGain()
  env.gain.setValueAtTime(0.0001, startTime)
  env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peakGain), startTime + 0.0012)
  env.gain.exponentialRampToValueAtTime(0.0001, startTime + duration)

  osc.connect(env)
  env.connect(out)

  osc.start(startTime)
  osc.stop(startTime + duration + 0.005)
}

/** Lazy-unlock the shared Web Audio context during a user gesture. */
export function unlockAudio(): void {
  ensureAudio()
}

/** Synthesize mechanical camera shutter, lever, and detent sounds with zero audio files. */
export function playShutter(kind: ShutterSoundKind, enabled = true): void {
  if (!enabled) return
  const engine = ensureAudio()
  if (!engine) return

  const { ctx, out, noise } = engine
  const t = ctx.currentTime + 0.002

  switch (kind) {
    case 'photo': {
      // First curtain: crisp body impulse + cloth bandpass burst + metallic latch snap
      triggerBodyClick(ctx, out, t, 0.026, 195, 68, 0.42, 'triangle')
      triggerNoiseBurst(ctx, out, noise, t, 0.02, 'bandpass', 2400, 1.35, 0.62)
      triggerNoiseBurst(ctx, out, noise, t, 0.009, 'highpass', 4800, 0.8, 0.24)

      // Second curtain (~45ms later): slightly softer/lower tail
      const t2 = t + 0.045
      triggerBodyClick(ctx, out, t2, 0.024, 145, 52, 0.26, 'triangle')
      triggerNoiseBurst(ctx, out, noise, t2, 0.022, 'bandpass', 1650, 1.55, 0.38)
      break
    }

    case 'video-start': {
      // Quiet double-click camcorder mechanical detent (ascending)
      triggerBodyClick(ctx, out, t, 0.014, 980, 560, 0.14, 'sine')
      triggerNoiseBurst(ctx, out, noise, t, 0.008, 'bandpass', 3200, 2.2, 0.16)
      triggerBodyClick(ctx, out, t + 0.032, 0.016, 1320, 780, 0.18, 'sine')
      triggerNoiseBurst(ctx, out, noise, t + 0.032, 0.008, 'bandpass', 3900, 2.0, 0.14)
      break
    }

    case 'video-stop': {
      // Quiet double-click camcorder mechanical detent (descending)
      triggerBodyClick(ctx, out, t, 0.014, 1180, 680, 0.16, 'sine')
      triggerNoiseBurst(ctx, out, noise, t, 0.008, 'bandpass', 3400, 2.0, 0.14)
      triggerBodyClick(ctx, out, t + 0.034, 0.018, 760, 420, 0.14, 'sine')
      triggerNoiseBurst(ctx, out, noise, t + 0.034, 0.01, 'bandpass', 2200, 1.8, 0.16)
      break
    }

    case 'lever': {
      // Film-advance / LUT-wheel micro click
      triggerBodyClick(ctx, out, t, 0.015, 360, 140, 0.16, 'triangle')
      triggerNoiseBurst(ctx, out, noise, t, 0.014, 'bandpass', 2100, 2.4, 0.28)
      break
    }

    case 'detent': {
      // Tiny dial / lens switch tick
      triggerBodyClick(ctx, out, t, 0.007, 680, 260, 0.07, 'triangle')
      triggerNoiseBurst(ctx, out, noise, t, 0.007, 'highpass', 3100, 1.4, 0.14)
      break
    }
  }
}

/** Safe vibration guard (automatically no-ops on iOS Safari and unsupported browsers). */
export function haptic(kind: HapticKind, enabled = true): void {
  if (!enabled) return
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return

  try {
    switch (kind) {
      case 'tap':
        navigator.vibrate(8)
        break
      case 'tick':
        navigator.vibrate(4)
        break
      case 'shutter':
        navigator.vibrate([14, 28, 8])
        break
      case 'record':
        navigator.vibrate([16, 24, 16])
        break
    }
  } catch {
    // Ignore blocked/unsupported vibration calls.
  }
}
