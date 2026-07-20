import assert from "node:assert/strict";
import test from "node:test";

import {
  disposeAudio,
  getAudioState,
  installAudioLifecycle,
  unlockAudio,
} from "../lib/reversi/audio";

type Listener = (event: { isTrusted: boolean }) => void;

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, isTrusted = true): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ isTrusted });
    }
  }
}

class FakeAudioParam {
  value = 1;

  cancelScheduledValues(): void {}

  setValueAtTime(value: number): void {
    this.value = value;
  }

  setTargetAtTime(value: number): void {
    this.value = value;
  }

  exponentialRampToValueAtTime(value: number): void {
    this.value = value;
  }
}

class FakeGainNode {
  readonly gain = new FakeAudioParam();

  connect(): void {}

  disconnect(): void {}
}

class FakeAudioBuffer {
  private readonly channel: Float32Array;

  constructor(frameCount: number) {
    this.channel = new Float32Array(frameCount);
  }

  getChannelData(): Float32Array {
    return this.channel;
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];

  readonly destination = {};
  readonly sampleRate = 8_000;
  readonly currentTime = 0;
  state: AudioContextState = "suspended";
  resumeCalls = 0;

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createGain(): FakeGainNode {
    return new FakeGainNode();
  }

  createBuffer(_channels: number, frameCount: number): FakeAudioBuffer {
    return new FakeAudioBuffer(frameCount);
  }

  async resume(): Promise<void> {
    this.resumeCalls += 1;
    this.state = "running";
  }

  async close(): Promise<void> {
    this.state = "closed";
  }
}

class FakeWindow extends FakeEventTarget {
  readonly AudioContext = FakeAudioContext;
}

class FakeDocument extends FakeEventTarget {
  visibilityState: DocumentVisibilityState = "visible";
}

function replaceGlobal(name: "window" | "document", value: unknown): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  };
}

test("trusted gesture unlocks once and visibility restoration resumes the same context", async () => {
  const fakeWindow = new FakeWindow();
  const fakeDocument = new FakeDocument();
  const restoreWindow = replaceGlobal("window", fakeWindow);
  const restoreDocument = replaceGlobal("document", fakeDocument);
  FakeAudioContext.instances = [];

  try {
    installAudioLifecycle();

    fakeWindow.dispatch("pointerdown");
    assert.equal(await unlockAudio(), true);
    assert.equal(FakeAudioContext.instances.length, 1);
    assert.equal(FakeAudioContext.instances[0]?.resumeCalls, 1);
    assert.equal(getAudioState().contextState, "running");

    fakeWindow.dispatch("pointerdown");
    assert.equal(await unlockAudio(), true);
    assert.equal(FakeAudioContext.instances.length, 1);
    assert.equal(FakeAudioContext.instances[0]?.resumeCalls, 1);

    const audioContext = FakeAudioContext.instances[0];
    assert.ok(audioContext);
    audioContext.state = "suspended";
    fakeDocument.visibilityState = "visible";
    fakeDocument.dispatch("visibilitychange");
    await Promise.resolve();

    assert.equal(audioContext.resumeCalls, 2);
    assert.equal(audioContext.state, "running");
  } finally {
    await disposeAudio();
    restoreDocument();
    restoreWindow();
  }
});
