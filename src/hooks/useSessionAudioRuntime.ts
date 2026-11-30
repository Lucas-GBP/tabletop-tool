import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AudioLibraryDto,
  SceneAudioConfigurationDto,
  SceneDto,
  SceneLevelAudioConfigurationDto,
  SessionDto,
} from "@/api";
import { api } from "@/api";
import { normalizeRuntimeError, RuntimeError } from "@/runtime";
import { AudioMixer, SceneAudioRuntime } from "@/tools/audio-mixer";
import type {
  AudioCueReference,
  PlaybackInfo,
  SceneAudioRuntimeSnapshot,
} from "@/tools/audio-mixer";
import type {
  CompositionLayerId,
  PlaybackId,
  SceneId,
  SceneLevelId,
} from "@/types";

interface LoadedAudio {
  library: AudioLibraryDto;
  scenes: Map<SceneId, SceneAudioConfigurationDto>;
  levels: Map<SceneLevelId, SceneLevelAudioConfigurationDto>;
}

export function useSessionAudioRuntime(
  session: SessionDto,
  scenes: readonly SceneDto[],
  currentSceneId: SceneId | undefined,
  currentLevelId: SceneLevelId | undefined,
) {
  const [loaded, setLoaded] = useState<LoadedAudio | null>(null);
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState<SceneAudioRuntimeSnapshot | null>(
    null,
  );
  const [playbacks, setPlaybacks] = useState<readonly PlaybackInfo[]>([]);
  const [error, setError] = useState<RuntimeError | null>(null);
  const [diagnostics, setDiagnostics] = useState<RuntimeError[]>([]);
  const [masterVolumeDb, setMasterVolumeDb] = useState(0);
  const [persistedMasterVolumeDb, setPersistedMasterVolumeDb] = useState(0);
  const mixerRef = useRef<AudioMixer | null>(null);
  const mixerDefinitionsRef = useRef<AudioLibraryDto | null>(null);
  const sceneRuntimeRef = useRef<SceneAudioRuntime | null>(null);
  const startedRef = useRef(false);
  const mountedRef = useRef(true);
  const sceneIds = useMemo(
    () => session.scenes.map((association) => association.sceneId),
    [session.scenes],
  );
  const definitionIdentity = sceneIds.join(":");

  const report = useCallback(
    (
      cause: unknown,
      fallback: ConstructorParameters<typeof RuntimeError>[0],
    ) => {
      const runtimeError = normalizeRuntimeError(cause, fallback);
      if (!mountedRef.current) return runtimeError;
      setError(runtimeError);
      setDiagnostics((current) => [...current.slice(-19), runtimeError]);
      return runtimeError;
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    window.queueMicrotask(() => {
      if (!cancelled) setLoading(true);
    });
    const sessionScenes = scenes.filter((scene) => sceneIds.includes(scene.id));
    const levels = sessionScenes.flatMap((scene) => scene.levels);
    void Promise.all([
      api.listAudioLibrary(),
      Promise.allSettled(
        sessionScenes.map((scene) => api.getSceneAudioConfiguration(scene.id)),
      ),
      Promise.allSettled(
        levels.map((level) => api.getSceneLevelAudioConfiguration(level.id)),
      ),
    ])
      .then(([library, sceneResults, levelResults]) => {
        if (cancelled) return;
        const hadPartialFailures =
          sceneResults.some((result) => result.status === "rejected") ||
          levelResults.some((result) => result.status === "rejected");
        const sceneConfigurations = sceneResults.map((result, index) => {
          const scene = sessionScenes[index]!;
          if (result.status === "fulfilled") return result.value;
          report(result.reason, {
            code: "AUDIO_SCENE_CONFIGURATION_LOAD_FAILED",
            message: `O áudio de ${scene.name} não pôde ser carregado.`,
            operation: "load_scene_audio_configuration",
            entityId: scene.id,
            recoverable: true,
          });
          return emptySceneConfiguration(scene.id);
        });
        const levelConfigurations = levelResults.map((result, index) => {
          const level = levels[index]!;
          if (result.status === "fulfilled") return result.value;
          report(result.reason, {
            code: "AUDIO_LEVEL_CONFIGURATION_LOAD_FAILED",
            message: `O áudio do nível ${level.name} não pôde ser carregado.`,
            operation: "load_scene_level_audio_configuration",
            entityId: level.id,
            recoverable: true,
          });
          return {
            sceneLevelId: level.id,
            disabledLayerIds: [],
          };
        });
        setLoaded({
          library,
          scenes: new Map(
            sceneConfigurations.map((item) => [item.sceneId, item]),
          ),
          levels: new Map(
            levelConfigurations.map((item) => [item.sceneLevelId, item]),
          ),
        });
        setMasterVolumeDb(library.settings.masterVolumeDb);
        setPersistedMasterVolumeDb(library.settings.masterVolumeDb);
        if (!hadPartialFailures) setError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        sceneRuntimeRef.current?.dispose();
        mixerRef.current?.dispose();
        sceneRuntimeRef.current = null;
        mixerRef.current = null;
        mixerDefinitionsRef.current = null;
        setLoaded(null);
        report(cause, {
          code: "AUDIO_CONFIGURATION_LOAD_FAILED",
          message: "Não foi possível carregar o áudio desta sessão.",
          operation: "load_session_audio",
          entityId: session.id,
          recoverable: true,
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, definitionIdentity, sceneIds, scenes, report]);

  useEffect(() => {
    if (!loaded || !currentSceneId || !currentLevelId) return;
    let mixer = mixerRef.current;
    if (mixer && mixerDefinitionsRef.current !== loaded.library) {
      sceneRuntimeRef.current?.dispose();
      mixer.dispose();
      sceneRuntimeRef.current = null;
      mixerRef.current = null;
      mixer = null;
    }
    if (!mixer) {
      mixer = new AudioMixer({
        definitions: loaded.library,
        masterVolumeDb: loaded.library.settings.masterVolumeDb,
        resolveFilePath: api.resolveAssetPath,
      });
      mixerRef.current = mixer;
      mixerDefinitionsRef.current = loaded.library;
    }

    let sceneRuntime = sceneRuntimeRef.current;
    if (sceneRuntime?.sceneId !== currentSceneId) {
      sceneRuntime?.dispose();
      const sceneConfiguration = loaded.scenes.get(currentSceneId);
      const scene = scenes.find((candidate) => candidate.id === currentSceneId);
      if (!sceneConfiguration || !scene) {
        report(new Error("Missing scene audio definition."), {
          code: "AUDIO_SCENE_CONFIGURATION_NOT_FOUND",
          message: "A configuração de áudio da cena não está disponível.",
          operation: "enter_scene_audio",
          entityId: currentSceneId,
          recoverable: true,
        });
        sceneRuntimeRef.current = null;
        window.queueMicrotask(() => {
          if (mountedRef.current) setSnapshot(null);
        });
        return;
      }
      sceneRuntime = new SceneAudioRuntime({
        definition: {
          scene: sceneConfiguration,
          levels: scene.levels.map(
            (level) =>
              loaded.levels.get(level.id) ?? {
                sceneLevelId: level.id,
                disabledLayerIds: [],
              },
          ),
          definitions: loaded.library,
        },
        mixer,
        onError: (runtimeError) =>
          report(runtimeError, {
            code: "SCENE_AUDIO_FAILED",
            message: "Uma operação de áudio da cena falhou.",
            operation: "run_scene_audio",
            entityId: currentSceneId,
            recoverable: true,
          }),
      });
      sceneRuntimeRef.current = sceneRuntime;
      if (startedRef.current) sceneRuntime.start(currentLevelId);
      else sceneRuntime.switchLevel(currentLevelId);
    } else if (sceneRuntime.snapshot.currentLevelId !== currentLevelId) {
      try {
        sceneRuntime.switchLevel(currentLevelId);
      } catch (cause) {
        report(cause, {
          code: "AUDIO_LEVEL_SWITCH_FAILED",
          message: "O áudio não acompanhou a troca de nível.",
          operation: "switch_scene_audio_level",
          entityId: currentLevelId,
          recoverable: true,
        });
      }
    }
    const nextSnapshot = sceneRuntime.snapshot;
    window.queueMicrotask(() => {
      if (mountedRef.current) setSnapshot(nextSnapshot);
    });
  }, [loaded, currentSceneId, currentLevelId, scenes, report]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const mixer = mixerRef.current;
      const sceneRuntime = sceneRuntimeRef.current;
      if (mixer) setPlaybacks(mixer.activePlaybacks);
      if (sceneRuntime) setSnapshot(sceneRuntime.snapshot);
    }, 120);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!loaded || masterVolumeDb === persistedMasterVolumeDb) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .updateAudioMixerSettings(masterVolumeDb)
        .then((library) => {
          if (cancelled || !mountedRef.current) return;
          setPersistedMasterVolumeDb(library.settings.masterVolumeDb);
          setLoaded((current) =>
            current
              ? {
                  ...current,
                  library: {
                    ...current.library,
                    settings: library.settings,
                  },
                }
              : current,
          );
        })
        .catch((cause: unknown) => {
          if (cancelled) return;
          report(cause, {
            code: "AUDIO_SETTINGS_SAVE_FAILED",
            message: "Não foi possível salvar o volume geral.",
            operation: "save_master_volume",
            entityId: session.id,
            recoverable: true,
          });
        });
    }, 500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [loaded, masterVolumeDb, persistedMasterVolumeDb, report, session.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sceneRuntimeRef.current?.dispose();
      mixerRef.current?.dispose();
      sceneRuntimeRef.current = null;
      mixerRef.current = null;
      mixerDefinitionsRef.current = null;
      startedRef.current = false;
    };
  }, []);

  function execute(
    operation: string,
    entityId: string,
    action: (sceneRuntime: SceneAudioRuntime, mixer: AudioMixer) => void,
  ) {
    const sceneRuntime = sceneRuntimeRef.current;
    const mixer = mixerRef.current;
    if (!sceneRuntime || !mixer) return false;
    try {
      action(sceneRuntime, mixer);
      setSnapshot(sceneRuntime.snapshot);
      setPlaybacks(mixer.activePlaybacks);
      setError(null);
      return true;
    } catch (cause) {
      report(cause, {
        code: "AUDIO_RUNTIME_OPERATION_FAILED",
        message: "A operação de áudio falhou.",
        operation,
        entityId,
        recoverable: true,
      });
      return false;
    }
  }

  async function activate() {
    const mixer = mixerRef.current;
    const sceneRuntime = sceneRuntimeRef.current;
    if (!mixer || !sceneRuntime || !currentLevelId) return false;
    try {
      await mixer.activate();
      if (!startedRef.current) {
        startedRef.current = true;
        sceneRuntime.start(currentLevelId);
      }
      setSnapshot(sceneRuntime.snapshot);
      setError(null);
      return true;
    } catch (cause) {
      report(cause, {
        code: "AUDIO_ACTIVATION_FAILED",
        message: "Não foi possível ativar o áudio.",
        operation: "activate_session_audio",
        entityId: session.id,
        recoverable: true,
      });
      return false;
    }
  }

  async function playCue(cue: AudioCueReference) {
    if (!startedRef.current && !(await activate())) return false;
    const sceneRuntime = sceneRuntimeRef.current;
    if (!sceneRuntime) return false;
    try {
      await sceneRuntime.playCue(cue);
      setPlaybacks(mixerRef.current?.activePlaybacks ?? []);
      return true;
    } catch {
      return false;
    }
  }

  return {
    library: loaded?.library ?? null,
    loading,
    snapshot,
    playbacks,
    error,
    diagnostics,
    masterVolumeDb,
    persistedMasterVolumeDb,
    activate,
    playCue,
    changeMasterVolume: (value: number) => {
      setMasterVolumeDb(value);
      return execute(
        "change_runtime_master_volume",
        session.id,
        (_sceneRuntime, mixer) => mixer.setMasterVolumeDb(value),
      );
    },
    setLayerOverride: (layerId: CompositionLayerId, enabled: boolean | null) =>
      execute("set_audio_layer_override", layerId, (sceneRuntime) =>
        sceneRuntime.setLayerOverride(layerId, enabled),
      ),
    pause: (id: PlaybackId) =>
      execute("pause_playback", id, (_sceneRuntime, mixer) => mixer.pause(id)),
    resume: (id: PlaybackId) =>
      execute("resume_playback", id, (_sceneRuntime, mixer) =>
        mixer.resume(id),
      ),
    stop: (id: PlaybackId) =>
      execute("stop_playback", id, (_sceneRuntime, mixer) => mixer.stop(id)),
    finish: (id: PlaybackId) =>
      execute("finish_playback", id, (_sceneRuntime, mixer) =>
        mixer.finish(id),
      ),
    pauseAll: () =>
      execute("pause_all_audio", session.id, (_sceneRuntime, mixer) =>
        mixer.pauseAll(),
      ),
    resumeAll: () =>
      execute("resume_all_audio", session.id, (_sceneRuntime, mixer) =>
        mixer.resumeAll(),
      ),
    stopAll: () =>
      execute("stop_all_audio", session.id, (_sceneRuntime, mixer) =>
        mixer.stopAll(),
      ),
  };
}

export type SessionAudioRuntimeController = ReturnType<
  typeof useSessionAudioRuntime
>;

function emptySceneConfiguration(sceneId: SceneId): SceneAudioConfigurationDto {
  return {
    sceneId,
    audioObjectIds: [],
    audioListIds: [],
    audioCompositionIds: [],
  };
}
