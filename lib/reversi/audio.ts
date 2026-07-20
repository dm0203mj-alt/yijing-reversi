/**
 * Small, lazy Web Audio sound engine.
 *
 * No AudioContext is created at module load. Call installAudioLifecycle() from a
 * client-side effect so the first trusted pointer/keyboard gesture can unlock
 * audio on iOS Safari and other autoplay-restricted browsers.
 */

export type ReversiSound = "place" | "flip" | "win" | "lose";

export interface AudioPreferences {
  muted: boolean;
  volume: number;
}

export interface AudioEngineState extends AudioPreferences {
  available: boolean;
  initialized: boolean;
  contextState: AudioContextState | "unavailable";
}

type AudioContextConstructor = new (contextOptions?: AudioContextOptions) => AudioContext;

interface WebkitAudioWindow extends Window {
  webkitAudioContext?: AudioContextConstructor;
}

const DEFAULT_VOLUME = 0.72;
const MIN_AUDIBLE_GAIN = 0.0001;

let context: AudioContext | null = null;
let masterGain: GainNode | null = null;
let impactBuffers: Partial<Record<"place" | "flip", AudioBuffer>> = {};
let preferences: AudioPreferences = {
  muted: false,
  volume: DEFAULT_VOLUME,
};
let lifecycleCleanup: (() => void) | null = null;
let pendingUnlock: Promise<boolean> | null = null;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function getAudioConstructor(): AudioContextConstructor | null {
  if (typeof window === "undefined") return null;
  const audioWindow = window as WebkitAudioWindow;
  return window.AudioContext ?? audioWindow.webkitAudioContext ?? null;
}

function applyMasterGain(immediate = false): void {
  if (!context || !masterGain) return;
  const target = preferences.muted ? 0 : preferences.volume;
  try {
    masterGain.gain.cancelScheduledValues(context.currentTime);
    if (immediate) {
      masterGain.gain.setValueAtTime(target, context.currentTime);
    } else {
      masterGain.gain.setTargetAtTime(target, context.currentTime, 0.018);
    }
  } catch {
    // Audio failures are cosmetic and must not affect game input.
  }
}

function ensureContext(): AudioContext | null {
  if (context && context.state !== "closed") return context;

  const AudioContextClass = getAudioConstructor();
  if (!AudioContextClass) return null;

  try {
    context = new AudioContextClass({ latencyHint: "interactive" });
    masterGain = context.createGain();
    masterGain.connect(context.destination);
    impactBuffers = {};
    applyMasterGain(true);
    return context;
  } catch {
    context = null;
    masterGain = null;
    impactBuffers = {};
    return null;
  }
}

/** Deterministic pseudo-random noise so generated buffers are stable per load. */
function nextNoise(seed: { value: number }): number {
  seed.value = (Math.imul(seed.value, 1_664_525) + 1_013_904_223) >>> 0;
  return (seed.value / 0xffff_ffff) * 2 - 1;
}

function createImpactBuffer(
  audioContext: AudioContext,
  kind: "place" | "flip",
): AudioBuffer {
  const duration = kind === "place" ? 0.105 : 0.18;
  const frameCount = Math.max(1, Math.floor(audioContext.sampleRate * duration));
  const buffer = audioContext.createBuffer(1, frameCount, audioContext.sampleRate);
  const data = buffer.getChannelData(0);
  const seed = { value: kind === "place" ? 0x1a2b3c4d : 0x5e6f7788 };
  const baseFrequency = kind === "place" ? 238 : 186;
  const decay = kind === "place" ? 38 : 22;

  for (let index = 0; index < frameCount; index += 1) {
    const time = index / audioContext.sampleRate;
    const envelope = Math.exp(-decay * time);
    const body = Math.sin(2 * Math.PI * baseFrequency * time) * 0.64;
    const overtone =
      Math.sin(2 * Math.PI * baseFrequency * 2.72 * time) * 0.18;
    const noise = nextNoise(seed) * (kind === "place" ? 0.22 : 0.3);
    data[index] = clamp((body + overtone + noise) * envelope, -1, 1);
  }

  return buffer;
}

function getImpactBuffer(kind: "place" | "flip"): AudioBuffer | null {
  if (!context) return null;
  if (!impactBuffers[kind]) {
    try {
      impactBuffers[kind] = createImpactBuffer(context, kind);
    } catch {
      return null;
    }
  }
  return impactBuffers[kind] ?? null;
}

function prewarmBuffers(): void {
  getImpactBuffer("place");
  getImpactBuffer("flip");
}

/**
 * Create/resume Web Audio. Invoke this directly inside a trusted user gesture;
 * installAudioLifecycle() wires that gesture automatically.
 */
export function unlockAudio(): Promise<boolean> {
  if (pendingUnlock) return pendingUnlock;

  pendingUnlock = (async () => {
    const audioContext = ensureContext();
    if (!audioContext) return false;

    try {
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }
      if (audioContext.state !== "running") return false;
      prewarmBuffers();
      applyMasterGain(true);
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    pendingUnlock = null;
  });

  return pendingUnlock;
}

async function resumeExistingContext(): Promise<boolean> {
  if (!context || context.state === "closed") return false;
  if (context.state === "running") return true;
  try {
    await context.resume();
    // resume() mutates state asynchronously; TypeScript's pre-await narrowing
    // does not model that browser-side transition.
    return (context.state as AudioContextState) === "running";
  } catch {
    return false;
  }
}

/**
 * Install trusted-gesture unlocking plus foreground/page-cache resume hooks.
 * Safe to call repeatedly; all calls share one listener set.
 */
export function installAudioLifecycle(): () => void {
  if (lifecycleCleanup) return lifecycleCleanup;
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => undefined;
  }

  const onTrustedGesture = (event: Event): void => {
    if (!event.isTrusted) return;
    void unlockAudio();
  };
  const onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") {
      void resumeExistingContext();
    }
  };
  const onPageShow = (): void => {
    void resumeExistingContext();
  };

  window.addEventListener("pointerdown", onTrustedGesture, {
    capture: true,
    passive: true,
  });
  window.addEventListener("keydown", onTrustedGesture, { capture: true });
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pageshow", onPageShow);

  lifecycleCleanup = () => {
    window.removeEventListener("pointerdown", onTrustedGesture, true);
    window.removeEventListener("keydown", onTrustedGesture, true);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pageshow", onPageShow);
    lifecycleCleanup = null;
  };

  return lifecycleCleanup;
}

export function setAudioMuted(muted: boolean): void {
  preferences = { ...preferences, muted };
  applyMasterGain();
}

export function toggleAudioMuted(): boolean {
  setAudioMuted(!preferences.muted);
  return preferences.muted;
}

export function setAudioVolume(volume: number): void {
  if (!Number.isFinite(volume)) return;
  preferences = { ...preferences, volume: clamp(volume, 0, 1) };
  applyMasterGain();
}

export function configureAudio(next: Partial<AudioPreferences>): void {
  if (typeof next.muted === "boolean") preferences.muted = next.muted;
  if (typeof next.volume === "number" && Number.isFinite(next.volume)) {
    preferences.volume = clamp(next.volume, 0, 1);
  }
  applyMasterGain();
}

export function getAudioState(): AudioEngineState {
  return {
    ...preferences,
    available: getAudioConstructor() !== null,
    initialized: context !== null && context.state !== "closed",
    contextState: context?.state ?? "unavailable",
  };
}

function playImpact(kind: "place" | "flip"): boolean {
  if (!context || !masterGain || context.state !== "running") return false;
  const buffer = getImpactBuffer(kind);
  if (!buffer) return false;

  try {
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = buffer;
    source.playbackRate.setValueAtTime(
      kind === "flip" ? 1.08 : 1,
      context.currentTime,
    );
    gain.gain.setValueAtTime(kind === "place" ? 0.52 : 0.4, context.currentTime);
    source.connect(gain);
    gain.connect(masterGain);
    source.start(context.currentTime);
    source.addEventListener(
      "ended",
      () => {
        source.disconnect();
        gain.disconnect();
      },
      { once: true },
    );
    return true;
  } catch {
    return false;
  }
}

interface ToneStep {
  frequency: number;
  offset: number;
  duration: number;
  gain: number;
}

function playToneSequence(kind: "win" | "lose"): boolean {
  if (!context || !masterGain || context.state !== "running") return false;
  const steps: ToneStep[] =
    kind === "win"
      ? [
          { frequency: 392, offset: 0, duration: 0.2, gain: 0.18 },
          { frequency: 523.25, offset: 0.14, duration: 0.24, gain: 0.2 },
          { frequency: 659.25, offset: 0.3, duration: 0.42, gain: 0.22 },
        ]
      : [
          { frequency: 329.63, offset: 0, duration: 0.25, gain: 0.16 },
          { frequency: 246.94, offset: 0.2, duration: 0.38, gain: 0.18 },
        ];

  try {
    const startAt = context.currentTime + 0.01;
    for (const step of steps) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const toneStart = startAt + step.offset;
      const toneEnd = toneStart + step.duration;

      oscillator.type = kind === "win" ? "sine" : "triangle";
      oscillator.frequency.setValueAtTime(step.frequency, toneStart);
      gain.gain.setValueAtTime(MIN_AUDIBLE_GAIN, toneStart);
      gain.gain.exponentialRampToValueAtTime(step.gain, toneStart + 0.025);
      gain.gain.exponentialRampToValueAtTime(MIN_AUDIBLE_GAIN, toneEnd);
      oscillator.connect(gain);
      gain.connect(masterGain);
      oscillator.start(toneStart);
      oscillator.stop(toneEnd + 0.02);
      oscillator.addEventListener(
        "ended",
        () => {
          oscillator.disconnect();
          gain.disconnect();
        },
        { once: true },
      );
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Schedule a sound without awaiting it. Returns false while locked, muted, or
 * unavailable; callers never need to branch game logic on audio success.
 */
export function playSound(sound: ReversiSound): boolean {
  if (preferences.muted || preferences.volume <= 0) return false;
  if (!context || context.state !== "running") return false;
  return sound === "place" || sound === "flip"
    ? playImpact(sound)
    : playToneSequence(sound);
}

/** Release browser resources, primarily for tests/HMR. */
export async function disposeAudio(): Promise<void> {
  lifecycleCleanup?.();
  pendingUnlock = null;
  impactBuffers = {};
  masterGain?.disconnect();
  masterGain = null;
  const closing = context;
  context = null;
  if (closing && closing.state !== "closed") {
    try {
      await closing.close();
    } catch {
      // Already closing/closed.
    }
  }
}
