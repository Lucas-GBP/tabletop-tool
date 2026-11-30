import type { AudioObjectDto } from "@/api";
import { RuntimeError } from "@/runtime";
import {
  decibelsToGain,
  microsecondsToSeconds,
  secondsToMicroseconds,
} from "./audioMath";
import { browserTimer } from "./types";
import type {
  PlaybackId,
  PlaybackInfo,
  PlaybackState,
  TimerDriver,
} from "./types";

export interface StreamingPlaybackInstanceOptions {
  id: PlaybackId;
  context: AudioContext;
  output: AudioNode;
  sourceUrl: string;
  expectedDurationUs: number;
  definition: AudioObjectDto;
  onFinished: (id: PlaybackId) => void;
  elementFactory?: () => HTMLAudioElement;
  timer?: TimerDriver;
}

interface MediaLane {
  readonly element: HTMLAudioElement;
  readonly source: MediaElementAudioSourceNode;
  readonly gain: GainNode;
  readonly onEnded: () => void;
  readonly onError: () => void;
  readonly onTimeUpdate: () => void;
}

type ResumeIntent = "playing" | "finishing";

const loopPollIntervalMs = 20;

export class StreamingPlaybackInstance {
  readonly id: PlaybackId;
  readonly definition: AudioObjectDto;
  readonly #context: AudioContext;
  readonly #gain: GainNode;
  readonly #lanes: readonly MediaLane[];
  readonly #onFinished: (id: PlaybackId) => void;
  readonly #expectedDurationUs: number;
  readonly #timer: TimerDriver;
  readonly #lifecycle = new AbortController();
  #state: PlaybackState = "playing";
  #resumeIntent: ResumeIntent = "playing";
  #activeLaneIndex = 0;
  #loopTimer: number | null = null;
  #transitionTimer: number | null = null;
  #terminalTimer: number | null = null;
  #actionTimer: number | null = null;
  #crossfading = false;
  #crossfadeAvailable = true;
  #disposed = false;

  constructor({
    id,
    context,
    output,
    sourceUrl,
    expectedDurationUs,
    definition,
    onFinished,
    elementFactory = () => new Audio(),
    timer = browserTimer,
  }: StreamingPlaybackInstanceOptions) {
    this.id = id;
    this.definition = definition;
    this.#context = context;
    this.#onFinished = onFinished;
    this.#expectedDurationUs = expectedDurationUs;
    this.#timer = timer;
    this.#gain = context.createGain();
    this.#gain.connect(output);

    const laneCount = this.#loopCrossfadeSeconds() > 0 ? 2 : 1;
    this.#lanes = Array.from({ length: laneCount }, (_, index) => {
      const element = elementFactory();
      element.preload = "auto";
      element.src = sourceUrl;
      const gain = context.createGain();
      gain.gain.value = index === 0 ? 1 : 0;
      const source = context.createMediaElementSource(element);
      source.connect(gain);
      gain.connect(this.#gain);
      const lane: MediaLane = {
        element,
        source,
        gain,
        onEnded: () => this.#handleEnded(index),
        onError: () => this.#finishNow(),
        onTimeUpdate: () => this.#finishAtRegionEnd(index),
      };
      element.addEventListener("ended", lane.onEnded);
      element.addEventListener("error", lane.onError);
      element.addEventListener("timeupdate", lane.onTimeUpdate);
      return lane;
    });
  }

  get state() {
    return this.#state;
  }

  get info(): PlaybackInfo {
    return {
      id: this.id,
      audioObjectId: this.definition.id,
      name: this.definition.name,
      state: this.#state,
      positionUs: secondsToMicroseconds(this.#activeLane.element.currentTime),
    };
  }

  async start() {
    this.#ensureActive("start_streaming_playback");
    try {
      await Promise.all(
        this.#lanes.map(({ element }) => this.#loadMetadata(element)),
      );
      this.#ensureActive("start_streaming_playback");
      this.#assertDuration();
      this.#activeLane.element.currentTime = microsecondsToSeconds(
        this.definition.startTimeUs,
      );
      this.#state = "playing";
      this.#resumeIntent = "playing";
      this.#resetLaneGains();
      this.#fadeIn();
      await this.#activeLane.element.play();
      this.#ensureActive("start_streaming_playback");
      this.#scheduleForIntent(true);
    } catch (cause) {
      this.#finishNow();
      if (cause instanceof RuntimeError) throw cause;
      throw new RuntimeError({
        code: "AUDIO_STREAM_FAILED",
        message: "Não foi possível iniciar a reprodução deste arquivo.",
        operation: "start_streaming_playback",
        entityId: this.definition.assetPath,
        details: cause instanceof Error ? cause.message : String(cause),
        recoverable: true,
      });
    }
  }

  pause() {
    this.#ensureActive("pause_streaming_playback");
    if (this.#state !== "playing" && this.#state !== "finishing") return;
    this.#resumeIntent = this.#state === "finishing" ? "finishing" : "playing";
    this.#state = "pausing";
    this.#clearPlaybackTimers();
    this.#cancelCrossfade();
    const duration = microsecondsToSeconds(this.definition.fadeOutDurationUs);
    this.#fadeToZero(duration);
    this.#actionTimer = this.#timer.set(
      () => {
        this.#actionTimer = null;
        if (this.#disposed || this.#state !== "pausing") return;
        this.#pauseAllLanes();
        this.#state = "paused";
      },
      Math.max(1, duration * 1_000),
    );
  }

  resume() {
    this.#ensureActive("resume_streaming_playback");
    if (this.#state !== "paused") return;
    this.#state = this.#resumeIntent;
    if (this.#resumeIntent === "playing") {
      this.#activeLane.element.currentTime = this.#normalizeLoopPosition(
        this.#activeLane.element.currentTime,
      );
    }
    this.#fadeIn();
    void this.#activeLane.element
      .play()
      .then(() => this.#scheduleForIntent(true))
      .catch(() => this.#finishNow());
  }

  seek(positionUs: number) {
    this.#ensureActive("seek_streaming_playback");
    if (this.#state === "pausing" || this.#state === "stopping") return;
    this.#clearPlaybackTimers();
    this.#cancelCrossfade();
    this.#activeLane.element.currentTime = this.#clampSeekPosition(
      microsecondsToSeconds(positionUs),
    );
    if (this.#state !== "paused") this.#scheduleForIntent();
  }

  stop() {
    this.#ensureActive("stop_streaming_playback");
    if (this.#state === "paused") {
      this.#finishNow();
      return;
    }
    if (this.#state === "stopping") return;
    this.#state = "stopping";
    this.#clearPlaybackTimers();
    this.#cancelCrossfade();
    const duration = microsecondsToSeconds(this.definition.fadeOutDurationUs);
    this.#fadeToZero(duration);
    this.#actionTimer = this.#timer.set(
      () => this.#finishNow(),
      Math.max(1, duration * 1_000),
    );
  }

  finish() {
    this.#ensureActive("finish_streaming_playback");
    if (this.#state === "paused") {
      this.#finishNow();
      return;
    }
    if (this.#state === "finishing") return;
    this.#state = "finishing";
    this.#resumeIntent = "finishing";
    this.#clearPlaybackTimers();
    this.#cancelCrossfade();
    this.#scheduleTerminalEnd();
  }

  dispose() {
    this.#finishNow();
  }

  get #activeLane() {
    return this.#lanes[this.#activeLaneIndex]!;
  }

  #scheduleForIntent(preserveGainSchedule = false) {
    if (this.#state === "playing" && this.#hasLoop()) {
      this.#scheduleLoopPoll();
      return;
    }
    this.#scheduleTerminalEnd(preserveGainSchedule);
  }

  #scheduleLoopPoll() {
    this.#clearLoopTimer();
    this.#loopTimer = this.#timer.set(() => {
      this.#loopTimer = null;
      if (this.#disposed || this.#state !== "playing") return;
      this.#inspectLoopBoundary();
      this.#scheduleLoopPoll();
    }, loopPollIntervalMs);
  }

  #inspectLoopBoundary() {
    if (this.#crossfading) return;
    const position = this.#activeLane.element.currentTime;
    const loopEnd = microsecondsToSeconds(this.definition.endLoopTimeUs!);
    const crossfade = this.#loopCrossfadeSeconds();
    if (position >= loopEnd) {
      this.#restartLoopImmediately();
      return;
    }
    if (
      this.#crossfadeAvailable &&
      crossfade > 0 &&
      position >= loopEnd - crossfade
    ) {
      void this.#beginCrossfade();
    }
  }

  async #beginCrossfade() {
    if (this.#crossfading || this.#lanes.length < 2) return;
    this.#crossfading = true;
    const outgoing = this.#activeLane;
    const incomingIndex = this.#activeLaneIndex === 0 ? 1 : 0;
    const incoming = this.#lanes[incomingIndex]!;
    const loopEnd = microsecondsToSeconds(this.definition.endLoopTimeUs!);
    incoming.element.currentTime = microsecondsToSeconds(
      this.definition.startLoopTimeUs!,
    );
    const now = this.#context.currentTime;
    outgoing.gain.gain.cancelScheduledValues(now);
    incoming.gain.gain.cancelScheduledValues(now);
    outgoing.gain.gain.setValueAtTime(1, now);
    incoming.gain.gain.setValueAtTime(0, now);

    try {
      await incoming.element.play();
    } catch {
      this.#crossfading = false;
      this.#crossfadeAvailable = false;
      incoming.element.pause();
      if (outgoing.element.currentTime >= loopEnd) {
        this.#restartLoopImmediately();
      }
      return;
    }
    if (this.#disposed || this.#state !== "playing" || !this.#crossfading) {
      incoming.element.pause();
      return;
    }

    const transitionStart = this.#context.currentTime;
    const duration = Math.min(
      this.#loopCrossfadeSeconds(),
      Math.max(0, loopEnd - outgoing.element.currentTime),
    );
    if (duration <= 0) {
      this.#completeCrossfade(incomingIndex);
      return;
    }
    outgoing.gain.gain.linearRampToValueAtTime(0, transitionStart + duration);
    incoming.gain.gain.linearRampToValueAtTime(1, transitionStart + duration);
    this.#transitionTimer = this.#timer.set(
      () => {
        this.#transitionTimer = null;
        this.#completeCrossfade(incomingIndex);
      },
      Math.max(1, duration * 1_000),
    );
  }

  #completeCrossfade(incomingIndex: number) {
    if (this.#disposed || this.#state !== "playing" || !this.#crossfading)
      return;
    const outgoing = this.#activeLane;
    const incoming = this.#lanes[incomingIndex]!;
    outgoing.element.pause();
    outgoing.element.currentTime = microsecondsToSeconds(
      this.definition.startLoopTimeUs!,
    );
    outgoing.gain.gain.value = 0;
    incoming.gain.gain.value = 1;
    this.#activeLaneIndex = incomingIndex;
    this.#crossfading = false;
  }

  #restartLoopImmediately() {
    const lane = this.#activeLane;
    this.#crossfadeAvailable = true;
    lane.element.currentTime = microsecondsToSeconds(
      this.definition.startLoopTimeUs!,
    );
    if (lane.element.paused) {
      void lane.element.play().catch(() => this.#finishNow());
    }
  }

  #cancelCrossfade() {
    this.#clearTransitionTimer();
    const now = this.#context.currentTime;
    for (const [index, lane] of this.#lanes.entries()) {
      lane.gain.gain.cancelScheduledValues(now);
      lane.gain.gain.setValueAtTime(
        index === this.#activeLaneIndex ? 1 : 0,
        now,
      );
      if (index !== this.#activeLaneIndex) lane.element.pause();
    }
    this.#crossfading = false;
  }

  #scheduleTerminalEnd(preserveGainSchedule = false) {
    this.#clearTerminalTimer();
    const remaining = Math.max(
      0,
      microsecondsToSeconds(this.definition.endTimeUs) -
        this.#activeLane.element.currentTime,
    );
    const fade = Math.min(
      remaining,
      microsecondsToSeconds(this.definition.fadeOutDurationUs),
    );
    const now = this.#context.currentTime;
    const fadeAt = now + remaining - fade;
    const target = decibelsToGain(this.definition.volumeDb);
    if (!preserveGainSchedule) {
      this.#gain.gain.cancelScheduledValues(now);
      this.#gain.gain.setValueAtTime(this.#gain.gain.value, now);
    }
    this.#gain.gain.setValueAtTime(target, Math.max(now, fadeAt));
    this.#gain.gain.linearRampToValueAtTime(0, now + remaining);
    this.#terminalTimer = this.#timer.set(
      () => this.#finishNow(),
      Math.max(1, remaining * 1_000),
    );
  }

  #fadeIn() {
    const now = this.#context.currentTime;
    this.#gain.gain.cancelScheduledValues(now);
    this.#gain.gain.setValueAtTime(0, now);
    this.#gain.gain.linearRampToValueAtTime(
      decibelsToGain(this.definition.volumeDb),
      now + microsecondsToSeconds(this.definition.fadeInDurationUs),
    );
  }

  #fadeToZero(duration: number) {
    const now = this.#context.currentTime;
    this.#gain.gain.cancelScheduledValues(now);
    this.#gain.gain.setValueAtTime(this.#gain.gain.value, now);
    this.#gain.gain.linearRampToValueAtTime(0, now + duration);
  }

  #finishAtRegionEnd(index: number) {
    if (index !== this.#activeLaneIndex || this.#disposed) return;
    if (
      this.#state !== "playing" &&
      this.#activeLane.element.currentTime >=
        microsecondsToSeconds(this.definition.endTimeUs)
    ) {
      this.#finishNow();
    }
  }

  #handleEnded(index: number) {
    if (index !== this.#activeLaneIndex || this.#disposed) return;
    if (this.#state === "playing" && this.#hasLoop()) {
      this.#restartLoopImmediately();
      return;
    }
    this.#finishNow();
  }

  #finishNow = () => {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#state = "finished";
    this.#lifecycle.abort();
    this.#clearAllTimers();
    for (const lane of this.#lanes) {
      lane.element.pause();
      lane.element.removeEventListener("ended", lane.onEnded);
      lane.element.removeEventListener("error", lane.onError);
      lane.element.removeEventListener("timeupdate", lane.onTimeUpdate);
      lane.source.disconnect();
      lane.gain.disconnect();
      lane.element.removeAttribute("src");
      lane.element.load();
    }
    this.#gain.disconnect();
    this.#onFinished(this.id);
  };

  #clearPlaybackTimers() {
    this.#clearLoopTimer();
    this.#clearTransitionTimer();
    this.#clearTerminalTimer();
  }

  #clearAllTimers() {
    this.#clearPlaybackTimers();
    if (this.#actionTimer !== null) this.#timer.clear(this.#actionTimer);
    this.#actionTimer = null;
  }

  #clearLoopTimer() {
    if (this.#loopTimer !== null) this.#timer.clear(this.#loopTimer);
    this.#loopTimer = null;
  }

  #clearTransitionTimer() {
    if (this.#transitionTimer !== null)
      this.#timer.clear(this.#transitionTimer);
    this.#transitionTimer = null;
  }

  #clearTerminalTimer() {
    if (this.#terminalTimer !== null) this.#timer.clear(this.#terminalTimer);
    this.#terminalTimer = null;
  }

  #pauseAllLanes() {
    for (const lane of this.#lanes) lane.element.pause();
  }

  #resetLaneGains() {
    const now = this.#context.currentTime;
    for (const [index, lane] of this.#lanes.entries()) {
      lane.gain.gain.setValueAtTime(
        index === this.#activeLaneIndex ? 1 : 0,
        now,
      );
    }
  }

  #hasLoop() {
    return (
      this.definition.startLoopTimeUs !== null &&
      this.definition.endLoopTimeUs !== null
    );
  }

  #loopCrossfadeSeconds() {
    return microsecondsToSeconds(this.definition.loopCrossfadeDurationUs ?? 0);
  }

  #normalizeLoopPosition(position: number) {
    if (!this.#hasLoop()) return position;
    const loopStart = microsecondsToSeconds(this.definition.startLoopTimeUs!);
    const loopEnd = microsecondsToSeconds(this.definition.endLoopTimeUs!);
    if (position < loopEnd) return position;
    const cycle = Math.max(
      0.000_001,
      loopEnd - loopStart - this.#loopCrossfadeSeconds(),
    );
    return loopStart + ((position - loopStart) % cycle);
  }

  #clampSeekPosition(position: number) {
    const start = microsecondsToSeconds(this.definition.startTimeUs);
    const configuredEnd =
      this.#resumeIntent === "playing" && this.#hasLoop()
        ? microsecondsToSeconds(this.definition.endLoopTimeUs!)
        : microsecondsToSeconds(this.definition.endTimeUs);
    const end = Math.max(start, configuredEnd - 0.000_001);
    return this.#normalizeLoopPosition(
      Math.min(end, Math.max(start, position)),
    );
  }

  #ensureActive(operation: string) {
    if (this.#disposed) {
      throw new RuntimeError({
        code: "PLAYBACK_NOT_FOUND",
        message: "A reprodução selecionada já foi encerrada.",
        operation,
        entityId: this.id,
        recoverable: true,
      });
    }
  }

  async #loadMetadata(element: HTMLAudioElement) {
    if (element.readyState >= 1) return;
    await new Promise<void>((resolve, reject) => {
      const options = { once: true, signal: this.#lifecycle.signal };
      element.addEventListener("loadedmetadata", () => resolve(), options);
      element.addEventListener(
        "error",
        () => reject(new Error("Media metadata could not be loaded.")),
        options,
      );
      this.#lifecycle.signal.addEventListener(
        "abort",
        () => reject(new Error("Media loading was cancelled.")),
        { once: true },
      );
      element.load();
    });
  }

  #assertDuration() {
    const durationUs = Math.floor(
      this.#activeLane.element.duration * 1_000_000,
    );
    const toleranceUs = 50_000;
    if (
      !Number.isFinite(durationUs) ||
      Math.abs(this.#expectedDurationUs - durationUs) > toleranceUs ||
      this.definition.endTimeUs - durationUs > toleranceUs
    ) {
      throw new RuntimeError({
        code: "AUDIO_ASSET_CHANGED",
        message: `O arquivo ${this.definition.name} mudou e não corresponde mais à configuração salva.`,
        operation: "start_streaming_playback",
        entityId: this.definition.assetPath,
        details: `Scanned duration: ${this.#expectedDurationUs} µs; media duration: ${durationUs} µs; configured end: ${this.definition.endTimeUs} µs.`,
        recoverable: true,
      });
    }
  }
}
