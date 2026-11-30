import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioObjectDto } from "@/api";
import { testId } from "@/test/ids";
import { StreamingPlaybackInstance } from "./StreamingPlaybackInstance";

class FakeAudioElement extends EventTarget {
  preload = "";
  src = "";
  currentTime = 0;
  paused = true;
  readonly readyState = 1;
  readonly duration = 600;
  readonly play = vi.fn(() => {
    this.paused = false;
    return Promise.resolve();
  });
  readonly pause = vi.fn(() => {
    this.paused = true;
  });
  readonly load = vi.fn();
  readonly removeAttribute = vi.fn();
}

describe("StreamingPlaybackInstance", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps transport controls and releases the media graph", async () => {
    vi.useFakeTimers();
    const { playback, elements, sources, gains, onFinished } = fixture();
    const element = elements[0]!;

    await playback.start();
    expect(element.play).toHaveBeenCalledOnce();
    expect(element.currentTime).toBe(2);

    playback.pause();
    await vi.advanceTimersByTimeAsync(100);
    expect(playback.state).toBe("paused");
    expect(element.pause).toHaveBeenCalledOnce();

    playback.seek(5_000_000);
    playback.resume();
    await Promise.resolve();
    expect(element.currentTime).toBe(5);
    expect(element.play).toHaveBeenCalledTimes(2);

    playback.dispose();
    expect(sources[0]?.disconnect).toHaveBeenCalledOnce();
    expect(
      gains.every(({ disconnect }) => disconnect.mock.calls.length === 1),
    ).toBe(true);
    expect(element.removeAttribute).toHaveBeenCalledWith("src");
    expect(onFinished).toHaveBeenCalledWith("stream-1");
  });

  it("restarts a streamed loop at its configured start", async () => {
    vi.useFakeTimers();
    const { playback, elements, onFinished } = fixture({
      definition: audioObject({
        startLoopTimeUs: 10_000_000,
        endLoopTimeUs: 20_000_000,
      }),
    });
    const element = elements[0]!;

    await playback.start();
    element.currentTime = 20;
    await vi.advanceTimersByTimeAsync(20);

    expect(element.currentTime).toBe(10);
    expect(playback.state).toBe("playing");
    expect(onFinished).not.toHaveBeenCalled();
  });

  it("crossfades between streamed lanes and plays the outro when finished", async () => {
    vi.useFakeTimers();
    const { playback, elements, laneGains, onFinished } = fixture({
      definition: audioObject({
        startLoopTimeUs: 10_000_000,
        endLoopTimeUs: 20_000_000,
        loopCrossfadeDurationUs: 2_000_000,
      }),
    });
    const outgoing = elements[0]!;
    const incoming = elements[1]!;

    await playback.start();
    outgoing.currentTime = 18;
    await vi.advanceTimersByTimeAsync(20);

    expect(incoming.currentTime).toBe(10);
    expect(incoming.play).toHaveBeenCalledOnce();
    expect(laneGains[0]?.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
      0,
      2,
    );
    expect(laneGains[1]?.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
      1,
      2,
    );

    await vi.advanceTimersByTimeAsync(2_000);
    expect(outgoing.pause).toHaveBeenCalledOnce();

    incoming.currentTime = 20;
    playback.finish();
    expect(playback.state).toBe("finishing");
    await vi.advanceTimersByTimeAsync(20);
    expect(incoming.currentTime).toBe(20);

    incoming.currentTime = 600;
    incoming.dispatchEvent(new Event("timeupdate"));
    expect(playback.state).toBe("finished");
    expect(onFinished).toHaveBeenCalledOnce();
  });
});

function fixture(options: { definition?: AudioObjectDto } = {}) {
  const definition = options.definition ?? audioObject();
  const elements = Array.from(
    { length: definition.loopCrossfadeDurationUs ? 2 : 1 },
    () => new FakeAudioElement(),
  );
  const sources: Array<{
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const gains: ReturnType<typeof gainNode>[] = [];
  const context = {
    currentTime: 0,
    createGain: vi.fn(() => {
      const gain = gainNode();
      gains.push(gain);
      return gain;
    }),
    createMediaElementSource: vi.fn(() => {
      const source = { connect: vi.fn(), disconnect: vi.fn() };
      sources.push(source);
      return source;
    }),
  } as unknown as AudioContext;
  const onFinished = vi.fn();
  let nextElement = 0;
  const playback = new StreamingPlaybackInstance({
    id: testId.playback("stream-1"),
    context,
    output: {} as AudioNode,
    sourceUrl: "asset://music/theme.mp3",
    expectedDurationUs: 600_000_000,
    definition,
    onFinished,
    elementFactory: () =>
      elements[nextElement++]! as unknown as HTMLAudioElement,
  });
  return {
    playback,
    elements,
    sources,
    gains,
    masterGain: gains[0]!,
    laneGains: gains.slice(1),
    onFinished,
  };
}

function gainNode() {
  return {
    gain: {
      value: 1,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
}

function audioObject(overrides: Partial<AudioObjectDto> = {}): AudioObjectDto {
  return {
    id: testId.audioObject("audio-1"),
    name: "Theme",
    assetPath: "music/theme.mp3",
    volumeDb: -3,
    startTimeUs: 2_000_000,
    endTimeUs: 600_000_000,
    startLoopTimeUs: null,
    endLoopTimeUs: null,
    fadeInDurationUs: 100_000,
    fadeOutDurationUs: 100_000,
    loopCrossfadeDurationUs: null,
    ...overrides,
  };
}
