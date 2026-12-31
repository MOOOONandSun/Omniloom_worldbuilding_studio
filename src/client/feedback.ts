export type SoundCue = 'place' | 'link' | 'finish'
export type MotionPreference = 'system' | 'reduce' | 'no-decor'

export interface FeedbackPreferences {
  soundEnabled: boolean
  volume: number // 0..1, default 0.15
  motion: MotionPreference
}

const SOUND_KEY = 'omniloom.sound.enabled'
const VOLUME_KEY = 'omniloom.sound.volume'
const MOTION_KEY = 'omniloom.motion.mode'

const DEFAULT_VOLUME = 0.15
const MIN_CUE_INTERVAL_MS = 60

let audioCtx: AudioContext | null = null
let activeStopper: (() => void) | null = null
let lastCueAt = 0
let lifecycleBound = false
const playedRunIds = new Set<string>()
const listeners = new Set<() => void>()

function readStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(key, value)
  } catch {
    // Ignore storage quota or private mode failures
  }
}

function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_VOLUME
  return Math.max(0, Math.min(1, Math.round(v * 100) / 100))
}

function parseMotion(raw: string | null): MotionPreference {
  return raw === 'reduce' || raw === 'no-decor' ? raw : 'system'
}

let currentPrefs: FeedbackPreferences = {
  soundEnabled: readStorage(SOUND_KEY) === '1',
  volume: (() => {
    const raw = readStorage(VOLUME_KEY)
    if (raw === null) return DEFAULT_VOLUME
    const n = Number(raw)
    return Number.isFinite(n) ? clampVolume(n) : DEFAULT_VOLUME
  })(),
  motion: parseMotion(readStorage(MOTION_KEY)),
}

export function applyMotionPreference(mode: MotionPreference = currentPrefs.motion): void {
  if (typeof document === 'undefined') return
  if (mode === 'system') {
    delete document.documentElement.dataset.motion
  } else {
    document.documentElement.dataset.motion = mode
  }
}

export function prefersReducedMotion(): boolean {
  if (currentPrefs.motion === 'reduce') return true
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  }
  return false
}

export function prefersNoDecorMotion(): boolean {
  return currentPrefs.motion === 'no-decor' || prefersReducedMotion()
}

export function getFeedbackPreferences(): FeedbackPreferences {
  return { ...currentPrefs }
}

export function subscribeFeedbackPreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function emitPrefs(): void {
  for (const fn of listeners) fn()
}

export function setFeedbackPreferences(patch: Partial<FeedbackPreferences>): FeedbackPreferences {
  const next: FeedbackPreferences = {
    soundEnabled: patch.soundEnabled ?? currentPrefs.soundEnabled,
    volume: patch.volume !== undefined ? clampVolume(patch.volume) : currentPrefs.volume,
    motion: patch.motion ?? currentPrefs.motion,
  }
  currentPrefs = next
  writeStorage(SOUND_KEY, next.soundEnabled ? '1' : '0')
  writeStorage(VOLUME_KEY, String(next.volume))
  writeStorage(MOTION_KEY, next.motion)
  applyMotionPreference(next.motion)
  if (!next.soundEnabled || next.volume <= 0) stopAllAudio()
  emitPrefs()
  return { ...currentPrefs }
}

function bindLifecycle(): void {
  if (lifecycleBound || typeof window === 'undefined' || typeof document === 'undefined') return
  lifecycleBound = true
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopAllAudio()
  })
  window.addEventListener('pagehide', () => stopAllAudio())
  window.addEventListener('beforeunload', () => stopAllAudio())
}

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

function ensureAudioContext(fromGesture: boolean): AudioContext | null {
  bindLifecycle()
  if (audioCtx && audioCtx.state !== 'closed') {
    if (fromGesture && audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => undefined)
    }
    return audioCtx
  }
  if (!fromGesture) return null
  const Ctor = getAudioContextConstructor()
  if (!Ctor) return null
  try {
    audioCtx = new Ctor()
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => undefined)
    }
    return audioCtx
  } catch {
    return null
  }
}

export function stopAllAudio(): void {
  if (activeStopper) {
    try { activeStopper() } catch { /* ignore */ }
    activeStopper = null
  }
}

export function resetCueDeduplication(): void {
  playedRunIds.clear()
}

export function unlockAudio(): boolean {
  const ctx = ensureAudioContext(true)
  return !!ctx
}

function synthesizeCue(ctx: AudioContext, cue: SoundCue, gainScale: number): boolean {
  if (ctx.state === 'closed') return false
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => undefined)
  }
  stopAllAudio()

  const now = ctx.currentTime
  const master = ctx.createGain()
  master.gain.setValueAtTime(Math.max(0.0001, Math.min(0.6, gainScale)), now)
  master.connect(ctx.destination)

  const oscs: OscillatorNode[] = []
  let endTime = now + 0.12

  if (cue === 'place') {
    // Soft wooden click: short triangle pitch drop, 85ms
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    osc.type = 'triangle'
    osc.frequency.setValueAtTime(420, now)
    osc.frequency.exponentialRampToValueAtTime(175, now + 0.08)
    env.gain.setValueAtTime(0.0001, now)
    env.gain.linearRampToValueAtTime(0.9, now + 0.006)
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.085)
    osc.connect(env)
    env.connect(master)
    osc.start(now)
    osc.stop(now + 0.092)
    oscs.push(osc)
    endTime = now + 0.095
  } else if (cue === 'link') {
    // Gentle 3:2 fifth dual-sine pluck, 170ms
    const freqs = [330, 495]
    freqs.forEach((freq, idx) => {
      const start = now + idx * 0.032
      const osc = ctx.createOscillator()
      const env = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, start)
      env.gain.setValueAtTime(0.0001, start)
      env.gain.linearRampToValueAtTime(idx === 0 ? 0.65 : 0.48, start + 0.01)
      env.gain.exponentialRampToValueAtTime(0.0001, start + 0.14)
      osc.connect(env)
      env.connect(master)
      osc.start(start)
      osc.stop(start + 0.148)
      oscs.push(osc)
    })
    endTime = now + 0.185
  } else {
    // Warm low fundamental + soft overtone, quieter than place/link, 300ms
    const notes: [number, number][] = [[220, 0.5], [330, 0.22]]
    notes.forEach(([freq, peak]) => {
      const osc = ctx.createOscillator()
      const env = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, now)
      env.gain.setValueAtTime(0.0001, now)
      env.gain.linearRampToValueAtTime(peak, now + 0.025)
      env.gain.exponentialRampToValueAtTime(0.0001, now + 0.30)
      osc.connect(env)
      env.connect(master)
      osc.start(now)
      osc.stop(now + 0.31)
      oscs.push(osc)
    })
    endTime = now + 0.32
  }

  let cleaned = false
  let timer: number | undefined
  const wrappedCleanup = () => {
    if (cleaned) return
    cleaned = true
    if (timer !== undefined && typeof window !== 'undefined') window.clearTimeout(timer)
    for (const osc of oscs) {
      try { osc.stop() } catch { /* already stopped */ }
      try { osc.disconnect() } catch { /* ignore */ }
    }
    try { master.disconnect() } catch { /* ignore */ }
    if (activeStopper === wrappedCleanup) activeStopper = null
  }
  activeStopper = wrappedCleanup

  const ms = Math.max(20, Math.ceil((endTime - now) * 1000) + 20)
  timer = typeof window !== 'undefined' ? window.setTimeout(wrappedCleanup, ms) : undefined
  return true
}

export function playCue(cue: SoundCue, dedupKey?: string): boolean {
  if (!currentPrefs.soundEnabled || currentPrefs.volume <= 0) return false
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
  if (dedupKey) {
    const token = `${cue}:${dedupKey}`
    if (playedRunIds.has(token)) return false
    playedRunIds.add(token)
  }
  const nowMs = Date.now()
  if (nowMs - lastCueAt < MIN_CUE_INTERVAL_MS) return false
  lastCueAt = nowMs

  const ctx = ensureAudioContext(true)
  if (!ctx) return false
  return synthesizeCue(ctx, cue, currentPrefs.volume * 0.45)
}

export function auditionCue(cue: SoundCue): boolean {
  const ctx = ensureAudioContext(true)
  if (!ctx) return false
  const vol = currentPrefs.volume > 0 ? currentPrefs.volume : DEFAULT_VOLUME
  return synthesizeCue(ctx, cue, vol * 0.45)
}

// Initialize document attribute on module load
applyMotionPreference(currentPrefs.motion)
