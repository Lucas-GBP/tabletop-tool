import type {
  AudioDefinitions,
  AudioCueReference,
  PlaybackInfo,
} from "./types";
import { convertFileSrc } from "@tauri-apps/api/core";
import { RuntimeError, normalizeRuntimeError } from "@/runtime";
import { decibelsToGain } from "./audioMath";
import {
  audioBufferDurationUs,
  fitAudioObjectToDuration,
} from "./audioObjectTiming";
import { AudioBufferLoader } from "./AudioBufferLoader";
import { AudioListSelector } from "./AudioListSelector";
import { PlaybackInstance } from "./PlaybackInstance";
import {
  StreamingPlaybackInstance,
  type StreamingPlaybackInstanceOptions,
} from "./StreamingPlaybackInstance";
import { asPlaybackId } from "@/types";
import type { AudioListId, PlaybackId } from "@/types";

interface AudioMixerOptions {
  definitions: AudioDefinitions;
  masterVolumeDb: number;
  resolveFilePath: (assetPath: string) => Promise<string>;
  contextFactory?: () => AudioContext;
  random?: () => number;
  loaderFactory?: (context: AudioContext) => AudioBufferLoader;
  streamingPlaybackFactory?: (
    options: StreamingPlaybackInstanceOptions,
  ) => StartablePlayback;
  assetUrl?: (path: string) => string;
  supportsMediaType?: (mediaType: string) => boolean;
}

type ManagedPlayback = Pick<
  PlaybackInstance,
  "info" | "pause" | "resume" | "seek" | "stop" | "finish" | "dispose"
>;

type StartablePlayback = ManagedPlayback & { start(): Promise<void> };

export class AudioMixer {
  readonly #definitions: AudioDefinitions;
  readonly #resolveFilePath: (assetPath: string) => Promise<string>;
  readonly #contextFactory: () => AudioContext;
  readonly #selector: AudioListSelector;
  readonly #loaderFactory:
    ((context: AudioContext) => AudioBufferLoader) | undefined;
  readonly #playbacks = new Map<PlaybackId, ManagedPlayback>();
  readonly #streamingPlaybackFactory: (
    options: StreamingPlaybackInstanceOptions,
  ) => StartablePlayback;
  readonly #assetUrl: (path: string) => string;
  readonly #supportsMediaType: (mediaType: string) => boolean;
  #context: AudioContext | null = null;
  #masterGain: GainNode | null = null;
  #loader: AudioBufferLoader | null = null;
  #masterVolumeDb: number;
  #disposed = false;

  constructor({
    definitions,
    masterVolumeDb,
    resolveFilePath,
    contextFactory = defaultContextFactory,
    random,
    loaderFactory,
    streamingPlaybackFactory = (options) =>
      new StreamingPlaybackInstance(options),
    assetUrl = convertFileSrc,
    supportsMediaType = browserSupportsMediaType,
  }: AudioMixerOptions) {
    this.#definitions = definitions;
    this.#masterVolumeDb = masterVolumeDb;
    this.#resolveFilePath = resolveFilePath;
    this.#contextFactory = contextFactory;
    this.#selector = new AudioListSelector(random);
    this.#loaderFactory = loaderFactory;
    this.#streamingPlaybackFactory = streamingPlaybackFactory;
    this.#assetUrl = assetUrl;
    this.#supportsMediaType = supportsMediaType;
  }

  get activated() {
    return this.#context !== null;
  }

  get activePlaybacks(): readonly PlaybackInfo[] {
    return [...this.#playbacks.values()].map((playback) => playback.info);
  }

  hasPlayback(id: PlaybackId) {
    return this.#playbacks.has(id);
  }

  async activate() {
    this.#ensureActive("activate_audio");
    const context = this.#getContext();
    if (context.state === "suspended") await context.resume();
  }

  async play(cue: AudioCueReference) {
    this.#ensureActive("play_audio_cue");
    try {
      await this.activate();
      const object = this.#resolveCue(cue);
      const file = this.#definitions.files.find(
        (candidate) => candidate.relativePath === object.assetPath,
      );
      if (!file) {
        throw new RuntimeError({
          code: "AUDIO_FILE_NOT_FOUND",
          message: "O arquivo usado por este áudio não está disponível.",
          operation: "play_audio_cue",
          entityId: object.assetPath,
          recoverable: true,
        });
      }
      if (!this.#supportsMediaType(file.mediaType)) {
        throw new RuntimeError({
          code: "AUDIO_FORMAT_UNSUPPORTED",
          message:
            "Este formato de áudio não é compatível com o sistema atual.",
          operation: "play_audio_cue",
          entityId: file.relativePath,
          recoverable: true,
        });
      }
      if (shouldStream(file)) {
        return await this.#playStreaming(file, object);
      }
      const lease = await this.#loader!.acquire(file);
      if (this.#disposed) {
        lease.release();
        throw disposedError("play_audio_cue");
      }
      const buffer = lease.buffer;
      const id = asPlaybackId(crypto.randomUUID());
      try {
        const decodedDurationUs = audioBufferDurationUs(buffer);
        assertAssetDuration(file, object.endTimeUs, decodedDurationUs);
        const playback = new PlaybackInstance({
          id,
          context: this.#context!,
          output: this.#masterGain!,
          buffer,
          definition: fitAudioObjectToDuration(object, decodedDurationUs),
          onFinished: (finishedId) => {
            this.#playbacks.delete(finishedId);
            lease.release();
          },
        });
        this.#playbacks.set(id, playback);
        playback.start();
        return id;
      } catch (cause) {
        this.#playbacks.delete(id);
        lease.release();
        throw cause;
      }
    } catch (cause) {
      throw normalizeRuntimeError(cause, {
        code: "PLAYBACK_FAILED",
        message: "Não foi possível iniciar a reprodução.",
        operation: "play_audio_cue",
        entityId: cue.id,
        recoverable: true,
      });
    }
  }

  pause(id: PlaybackId) {
    this.#playback(id, "pause_playback").pause();
  }

  resume(id: PlaybackId) {
    this.#playback(id, "resume_playback").resume();
  }

  seek(id: PlaybackId, positionUs: number) {
    this.#playback(id, "seek_playback").seek(positionUs);
  }

  stop(id: PlaybackId) {
    this.#playback(id, "stop_playback").stop();
  }

  finish(id: PlaybackId) {
    this.#playback(id, "finish_playback").finish();
  }

  pauseAll() {
    for (const playback of this.#playbacks.values()) playback.pause();
  }

  resumeAll() {
    for (const playback of this.#playbacks.values()) playback.resume();
  }

  stopAll() {
    for (const playback of [...this.#playbacks.values()]) playback.stop();
  }

  setMasterVolumeDb(value: number) {
    if (!Number.isFinite(value)) {
      throw new RuntimeError({
        code: "AUDIO_INVALID_VOLUME",
        message: "O volume geral não é válido.",
        operation: "set_master_volume",
        recoverable: true,
      });
    }
    this.#masterVolumeDb = value;
    if (this.#masterGain && this.#context) {
      this.#masterGain.gain.setValueAtTime(
        decibelsToGain(value),
        this.#context.currentTime,
      );
    }
  }

  resetListCursors(listIds?: Iterable<AudioListId>) {
    this.#selector.reset(listIds);
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const playback of [...this.#playbacks.values()]) playback.dispose();
    this.#playbacks.clear();
    this.#loader?.dispose();
    this.#masterGain?.disconnect();
    if (this.#context) void this.#context.close();
  }

  async #playStreaming(
    file: AudioDefinitions["files"][number],
    object: AudioDefinitions["objects"][number],
  ) {
    const path = await this.#resolveFilePath(file.relativePath);
    if (this.#disposed) throw disposedError("play_audio_cue");
    const id = asPlaybackId(crypto.randomUUID());
    const playback = this.#streamingPlaybackFactory({
      id,
      context: this.#context!,
      output: this.#masterGain!,
      sourceUrl: this.#assetUrl(path),
      expectedDurationUs: file.durationUs,
      definition: object,
      onFinished: (finishedId) => this.#playbacks.delete(finishedId),
    });
    this.#playbacks.set(id, playback);
    try {
      await playback.start();
      if (this.#disposed) {
        playback.dispose();
        throw disposedError("play_audio_cue");
      }
      return id;
    } catch (cause) {
      this.#playbacks.delete(id);
      playback.dispose();
      if (this.#disposed) throw disposedError("play_audio_cue");
      throw cause;
    }
  }

  #resolveCue(cue: AudioCueReference) {
    if (cue.kind === "audioObject") {
      const object = this.#definitions.objects.find(
        (candidate) => candidate.id === cue.id,
      );
      if (object) return object;
    } else {
      const list = this.#definitions.lists.find(
        (candidate) => candidate.id === cue.id,
      );
      if (list) {
        const objectId = this.#selector.select(list);
        const object = this.#definitions.objects.find(
          (candidate) => candidate.id === objectId,
        );
        if (object) return object;
      }
    }
    throw new RuntimeError({
      code: "AUDIO_CUE_NOT_FOUND",
      message: "O áudio selecionado não está disponível.",
      operation: "resolve_audio_cue",
      entityId: cue.id,
      recoverable: true,
    });
  }

  #playback(id: PlaybackId, operation: string) {
    this.#ensureActive(operation);
    const playback = this.#playbacks.get(id);
    if (!playback) {
      throw new RuntimeError({
        code: "PLAYBACK_NOT_FOUND",
        message: "A reprodução selecionada já foi encerrada.",
        operation,
        entityId: id,
        recoverable: true,
      });
    }
    return playback;
  }

  #getContext() {
    if (this.#context) return this.#context;
    try {
      this.#context = this.#contextFactory();
      this.#masterGain = this.#context.createGain();
      this.#masterGain.gain.value = decibelsToGain(this.#masterVolumeDb);
      this.#masterGain.connect(this.#context.destination);
      this.#loader = this.#loaderFactory
        ? this.#loaderFactory(this.#context)
        : new AudioBufferLoader({
            context: this.#context,
            resolvePath: this.#resolveFilePath,
          });
      return this.#context;
    } catch (cause) {
      throw normalizeRuntimeError(cause, {
        code: "AUDIO_CONTEXT_UNAVAILABLE",
        message: "O sistema de áudio não está disponível.",
        operation: "create_audio_context",
        recoverable: false,
      });
    }
  }

  #ensureActive(operation: string) {
    if (this.#disposed) {
      throw new RuntimeError({
        code: "AUDIO_MIXER_DISPOSED",
        message: "O sistema de áudio já foi encerrado.",
        operation,
        recoverable: false,
      });
    }
  }
}

const maxBufferedDecodedBytes = 64 * 1024 * 1024;
const assumedDecodedBytesPerSecond =
  48_000 * 2 * Float32Array.BYTES_PER_ELEMENT;

function shouldStream(file: AudioDefinitions["files"][number]) {
  return isLargeDecodedAsset(file);
}

function isLargeDecodedAsset(file: AudioDefinitions["files"][number]) {
  const estimatedDecodedBytes =
    (file.durationUs / 1_000_000) * assumedDecodedBytesPerSecond;
  return estimatedDecodedBytes > maxBufferedDecodedBytes;
}

function browserSupportsMediaType(mediaType: string) {
  if (typeof document === "undefined") return true;
  const audio = document.createElement("audio");
  return audio.canPlayType(mediaType) !== "";
}

function disposedError(operation: string) {
  return new RuntimeError({
    code: "AUDIO_MIXER_DISPOSED",
    message: "O sistema de áudio já foi encerrado.",
    operation,
    recoverable: false,
  });
}

const assetDurationToleranceUs = 50_000;

function assertAssetDuration(
  file: AudioDefinitions["files"][number],
  configuredEndUs: number,
  decodedDurationUs: number,
) {
  const scannerMismatch =
    Math.abs(file.durationUs - decodedDurationUs) > assetDurationToleranceUs;
  const configuredRegionMissing =
    configuredEndUs - decodedDurationUs > assetDurationToleranceUs;
  if (!scannerMismatch && !configuredRegionMissing) return;

  throw new RuntimeError({
    code: "AUDIO_ASSET_CHANGED",
    message: `O arquivo ${file.name} mudou e não corresponde mais à configuração salva.`,
    operation: "play_audio_cue",
    entityId: file.relativePath,
    details: `Scanned duration: ${file.durationUs} µs; decoded duration: ${decodedDurationUs} µs; configured end: ${configuredEndUs} µs.`,
    recoverable: true,
  });
}

function defaultContextFactory() {
  if (typeof AudioContext === "undefined") {
    throw new Error("AudioContext is unavailable.");
  }
  return new AudioContext();
}
