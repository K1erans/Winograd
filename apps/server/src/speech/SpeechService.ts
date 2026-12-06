import {
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechModelDownload,
  type EnvironmentSpeechStatus,
  type SpeechAcceleration,
  type SpeechModelUnloadTimeout,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

import * as ServerSettings from "../serverSettings.ts";
import {
  createSpeechTextCorrector,
  normalizeSpeechCustomWords,
  speechRecognitionWords,
} from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import {
  DEFAULT_SPEECH_MODEL_ID,
  effectiveSpeechLanguage,
  getSpeechModel,
  SPEECH_MODELS,
  type SpeechModel,
} from "./model.ts";
import { listNativeSpeechGpuDevices, loadNativeSpeechModel } from "./native.ts";
import { nativeSpeechLanguage } from "./nativeLanguage.ts";
import { SILERO_VAD } from "./silero.ts";
import { isSpeechPlatformSupported } from "./platform.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

const SAMPLE_RATE = 16_000;
const MAX_SPEECH_DURATION_SECONDS = 5 * 60;

export const MAX_SPEECH_BYTES =
  SAMPLE_RATE * Float32Array.BYTES_PER_ELEMENT * MAX_SPEECH_DURATION_SECONDS;

export class SpeechInvalidAudioError extends Schema.TaggedError<SpeechInvalidAudioError>()(
  "SpeechInvalidAudioError",
  { byteLength: Schema.Number, message: Schema.String },
) {}

export function decodeSpeechPcm(pcmBytes: Uint8Array): Float32Array {
  if (
    pcmBytes.byteLength === 0 ||
    pcmBytes.byteLength > MAX_SPEECH_BYTES ||
    pcmBytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0
  ) {
    throw new SpeechInvalidAudioError({
      byteLength: pcmBytes.byteLength,
      message: "audio must contain at most five minutes of 16 kHz mono Float32 PCM",
    });
  }

  // WebSocket frames can be pooled Node Buffers whose backing storage is larger
  // than the frame. Copy the view so only the received bytes are decoded.
  const pcm = new Float32Array(Uint8Array.from(pcmBytes).buffer);

  for (const sample of pcm) {
    if (!Number.isFinite(sample) || sample < -1 || sample > 1) {
      throw new SpeechInvalidAudioError({
        byteLength: pcmBytes.byteLength,
        message: "audio contains an invalid PCM sample",
      });
    }
  }

  return pcm;
}

export class SpeechOperationError extends Schema.TaggedError<SpeechOperationError>()(
  "SpeechOperationError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Environment speech ${this.operation} failed.`;
  }
}

export class SpeechUnsupportedPlatformError extends Schema.TaggedError<SpeechUnsupportedPlatformError>()(
  "SpeechUnsupportedPlatformError",
  { platform: Schema.String, architecture: Schema.String },
) {}

export class SpeechBusyError extends Schema.TaggedError<SpeechBusyError>()("SpeechBusyError", {
  operation: Schema.String,
}) {}

export class SpeechModelNotFoundError extends Schema.TaggedError<SpeechModelNotFoundError>()(
  "SpeechModelNotFoundError",
  { modelId: Schema.String },
) {}

export class SpeechDownloadCancelledError extends Schema.TaggedError<SpeechDownloadCancelledError>()(
  "SpeechDownloadCancelledError",
  { modelId: Schema.String },
) {}

export type SpeechError =
  | SpeechOperationError
  | SpeechInvalidAudioError
  | SpeechUnsupportedPlatformError
  | SpeechModelNotFoundError
  | SpeechDownloadCancelledError
  | SpeechBusyError;

const isSpeechError = Schema.is(
  Schema.Union([
    SpeechInvalidAudioError,
    SpeechUnsupportedPlatformError,
    SpeechBusyError,
    SpeechModelNotFoundError,
    SpeechDownloadCancelledError,
    SpeechOperationError,
  ]),
);

type LoadedModel = Awaited<ReturnType<typeof loadNativeSpeechModel>>;

type SpeechModels = { readonly models: ReadonlyArray<EnvironmentSpeechModel> };

export type SpeechStream = {
  readonly feed: (
    pcm: Uint8Array,
  ) => Effect.Effect<Awaited<ReturnType<LoadedModel["feed"]>>, SpeechError>;
  readonly finish: Effect.Effect<string, SpeechError>;
};

export class SpeechService extends Context.Service<
  SpeechService,
  {
    readonly status: Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly models: (includeBenchmarks: boolean) => Effect.Effect<SpeechModels, SpeechError>;
    readonly downloadModel: (
      modelId: string,
    ) => Effect.Effect<Required<EnvironmentSpeechModelDownload>, SpeechError>;
    readonly selectModel: (modelId: string) => Effect.Effect<SpeechModels, SpeechError>;
    readonly cancelDownload: (modelId: string) => Effect.Effect<SpeechModels, SpeechError>;
    readonly removeModel: (modelId: string) => Effect.Effect<SpeechModels, SpeechError>;
    /** Uses catalog model files already on this machine, from a file or folder path. */
    readonly linkModels: (source: string) => Effect.Effect<SpeechModels, SpeechError>;
    readonly prepareModel: Effect.Effect<void, SpeechError>;
    readonly unloadModel: () => Effect.Effect<void, SpeechError>;
    readonly transcribe: (
      pcmBytes: Uint8Array,
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<string, SpeechError>;
    readonly startStream: (
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<SpeechStream, SpeechError, Scope.Scope>;
    readonly updateAcceleration: (
      acceleration: SpeechAcceleration,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly updateModelUnloadTimeout: (
      timeout: SpeechModelUnloadTimeout,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
  }
>()("wino/speech/SpeechService") {}

const UNLOAD_MILLISECONDS: Record<Exclude<SpeechModelUnloadTimeout, "never">, number> = {
  immediately: 0,
  min_2: 2 * 60_000,
  min_5: 5 * 60_000,
  min_10: 10 * 60_000,
  min_15: 15 * 60_000,
  hour_1: 60 * 60_000,
};

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const store = yield* SpeechModelStore.SpeechModelStore;
  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const libc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;

  const unsupportedReason = isSpeechPlatformSupported(platform, architecture, libc)
    ? null
    : `voice transcription is not available on ${platform}-${architecture}`;

  interface LoadedModelEntry {
    readonly model: LoadedModel;
    readonly modelId: string;
    readonly acceleration: string;
  }

  type ModelSlotState =
    | { readonly phase: "Unloaded" }
    | {
        readonly phase: "Loading";
        readonly modelId: string;
        readonly acceleration: string;
        readonly promise: Promise<LoadedModel>;
      }
    | { readonly phase: "Ready"; readonly entry: LoadedModelEntry };

  interface DownloadTransfer {
    readonly modelId: string;
    downloaded: number;
    verifying: boolean;
    readonly fiber: Deferred.Deferred<Fiber.Fiber<string, SpeechError>>;
  }

  type ServiceActivityState =
    | { readonly phase: "Idle" }
    | {
        readonly phase: "InUse";
        readonly operation: string;
        transcribing: boolean;
        readonly done: Promise<void>;
      }
    | { readonly phase: "Unloading"; readonly done: Promise<void> }
    | { readonly phase: "Closing"; readonly done: Promise<void> };

  let modelSlot: ModelSlotState = { phase: "Unloaded" };
  let serviceActivity: ServiceActivityState = { phase: "Idle" };
  // Separate from serviceActivity: installed models keep working while another downloads.
  let activeDownload: DownloadTransfer | undefined;
  // Read through a call so awaits between checks don't leave TypeScript's narrowing stale.
  const serviceClosing = () => serviceActivity.phase === "Closing";
  let autoCpuModel: string | undefined;

  const discoverGpuDevices = yield* Effect.tryPromise({
    try: () => listNativeSpeechGpuDevices(),
    catch: (cause) => new SpeechOperationError({ operation: "discover GPU devices", cause }),
  }).pipe(Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Duration.infinity : "1 minute")));

  // @effect-diagnostics-next-line abortControllerInEffect:off - Cached native workers must also stop on service shutdown.
  const lifetime = new AbortController();
  let unloadTimeout: SpeechModelUnloadTimeout = "min_15";

  // Deadlines are absolute: the consumer fiber registers its sleep a few scheduler
  // hops after the request, so a relative delay would drift.
  const unloadRequests = yield* Queue.sliding<{ deadline: number } | null>(1);
  const clearUnloadTimer = () => Queue.offerUnsafe(unloadRequests, null);

  const scheduleUnload = (minimumDelayMs = 0) => {
    clearUnloadTimer();

    if (
      modelSlot.phase !== "Ready" ||
      serviceActivity.phase === "Closing" ||
      unloadTimeout === "never"
    )
      return;
    Queue.offerUnsafe(unloadRequests, {
      deadline: now() + Math.max(minimumDelayMs, UNLOAD_MILLISECONDS[unloadTimeout]),
    });
  };

  const forgetModel = (target: LoadedModel) => {
    if (modelSlot.phase !== "Ready" || modelSlot.entry.model !== target) return;
    modelSlot = { phase: "Unloaded" };
  };

  const disposeModel = async () => {
    if (modelSlot.phase !== "Ready") return;
    const target = modelSlot.entry.model;
    modelSlot = { phase: "Unloaded" };
    await target.dispose();
  };

  // Stops the isolated process without waiting for native work to settle.
  const dropModel = (target: LoadedModel) => {
    forgetModel(target);
    void Promise.resolve()
      .then(() => target.dispose())
      .catch(() => undefined);
  };

  // Auto placement may land on a GPU the native engine cannot actually run; one retry on
  // this host's CPU recovers it. A GPU the person chose, and CPU itself, report the error.
  const canRetryOnCpu = (acceleration: SpeechAcceleration, loaded: LoadedModel) =>
    acceleration === "auto" && loaded.backend.toLowerCase() !== "cpu";

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      if (serviceActivity.phase === "Closing") {
        await serviceActivity.done;

        return;
      }

      const previousActivity = serviceActivity;
      const inFlightLoad = modelSlot.phase === "Loading" ? modelSlot.promise : undefined;
      const gate = Promise.withResolvers<void>();
      serviceActivity = { phase: "Closing", done: gate.promise };

      try {
        clearUnloadTimer();
        lifetime.abort();

        if (previousActivity.phase === "Unloading") {
          await previousActivity.done.catch(() => undefined);
        }

        await inFlightLoad?.catch(() => undefined);
        await disposeModel();
      } finally {
        gate.resolve();
      }
    }),
  );

  yield* Stream.fromQueue(unloadRequests).pipe(
    Stream.switchMap((request) =>
      request === null
        ? Stream.empty
        : Stream.fromEffect(
            Effect.gen(function* () {
              yield* Effect.sleep(Math.max(0, request.deadline - now()));

              if (serviceActivity.phase === "Closing") return;

              if (serviceActivity.phase !== "Idle" || modelSlot.phase === "Loading") {
                scheduleUnload(1000);

                return;
              }

              if (modelSlot.phase !== "Ready") return;
              const gate = Promise.withResolvers<void>();
              const unloadPhase: ServiceActivityState = { phase: "Unloading", done: gate.promise };
              serviceActivity = unloadPhase;

              yield* Effect.promise(() =>
                disposeModel()
                  .catch(() => undefined)
                  .finally(() => {
                    if (serviceActivity === unloadPhase) serviceActivity = { phase: "Idle" };
                    gate.resolve();
                  }),
              ).pipe(Effect.uninterruptible);
            }),
          ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );

  type SettingsSnapshot = Effect.Success<
    ServerSettings.ServerSettingsService["Service"]["getSettings"]
  >;

  const selectedModel = (settings: SettingsSnapshot): SpeechModel =>
    getSpeechModel(settings.speechModelId) ?? getSpeechModel(DEFAULT_SPEECH_MODEL_ID)!;

  let silenceRetryAt = 0;

  const acquireSilenceModel = Effect.fn("SpeechService.acquireSilenceModel")(function* (
    purpose: "installation" | "recording",
  ) {
    if (purpose === "recording" && now() < silenceRetryAt) return undefined;

    // A model download already fetches Silero; avoid racing on the shared .part file.
    if (purpose === "recording" && activeDownload) return yield* store.installedPath(SILERO_VAD);

    const path = yield* store.download(SILERO_VAD).pipe(
      Effect.timeout(purpose === "recording" ? "15 seconds" : "2 minutes"),
      Effect.orElseSucceed(() => undefined),
    );

    if (path !== undefined) {
      silenceRetryAt = 0;

      return path;
    }

    silenceRetryAt = now() + 10 * 60_000;
    yield* Effect.logWarning("Silero unavailable; using raw audio with bounded ASR processing.");
  });

  // Publish the reservation before forking: a cached transfer can finish before forkIn returns.
  const downloadFiber = Effect.fn("SpeechService.downloadFiber")(function* (modelId: string) {
    const definition = getSpeechModel(modelId);

    if (!definition) return yield* new SpeechModelNotFoundError({ modelId });

    while (serviceActivity.phase === "Unloading") {
      const done = serviceActivity.done;
      yield* Effect.promise(() => done);
    }

    if (
      serviceActivity.phase === "Closing" ||
      (activeDownload ? activeDownload.modelId !== modelId : serviceActivity.phase === "InUse")
    ) {
      return yield* new SpeechBusyError({ operation: "model download" });
    }

    if (activeDownload) return yield* Deferred.await(activeDownload.fiber);

    const transfer: DownloadTransfer = {
      modelId,
      downloaded: 0,
      verifying: false,
      fiber: Deferred.makeUnsafe<Fiber.Fiber<string, SpeechError>>(),
    };

    activeDownload = transfer;

    const fiber = yield* store
      .download(definition, {
        onProgress: (downloaded) => {
          transfer.downloaded = downloaded;
          transfer.verifying = false;
        },
        onVerificationStart: () => {
          transfer.verifying = true;
        },
      })
      .pipe(
        (modelDownload) =>
          Effect.all([modelDownload, acquireSilenceModel("installation")], { concurrency: 2 }),
        Effect.map(([modelPath]) => modelPath),
        Effect.mapError((cause) => speechError("model download", cause)),
        Effect.forkIn(scope),
      );

    fiber.addObserver(() => {
      if (activeDownload !== transfer) return;
      activeDownload = undefined;
      scheduleUnload();
    });
    yield* Deferred.succeed(transfer.fiber, fiber);

    return fiber;
  }, Effect.uninterruptible);

  const download = Effect.fn("SpeechService.download")(function* (modelId: string) {
    const exit = yield* Fiber.await(yield* downloadFiber(modelId));

    if (Exit.isSuccess(exit)) return exit.value;

    return yield* Cause.hasInterruptsOnly(exit.cause)
      ? new SpeechDownloadCancelledError({ modelId })
      : Effect.failCause(exit.cause);
  });

  const installedModelPath = (definition: SpeechModel) =>
    store.installedPath(definition).pipe(
      Effect.filterOrFail(
        (modelPath) => modelPath !== undefined,
        () => new SpeechModelNotFoundError({ modelId: definition.id }),
      ),
    );

  const loadModel = async (
    modelPath: string,
    definition: SpeechModel,
    signal = lifetime.signal,
    requestedAcceleration = "auto",
  ) => {
    const acceleration =
      requestedAcceleration === "auto" && autoCpuModel === definition.id
        ? "cpu"
        : requestedAcceleration;

    if (
      modelSlot.phase === "Ready" &&
      modelSlot.entry.modelId === definition.id &&
      modelSlot.entry.acceleration === acceleration
    ) {
      scheduleUnload();

      return modelSlot.entry.model;
    }

    if (modelSlot.phase === "Loading") {
      if (modelSlot.modelId === definition.id && modelSlot.acceleration === acceleration) {
        return modelSlot.promise;
      }

      await modelSlot.promise.catch(() => undefined);
    }

    if (serviceActivity.phase === "Closing") {
      throw new SpeechBusyError({ operation: "model preparation" });
    }

    await disposeModel();
    signal.throwIfAborted();

    if (serviceClosing()) {
      throw new SpeechBusyError({ operation: "model preparation" });
    }

    const pending = loadNativeSpeechModel(modelPath, signal, undefined, acceleration).then(
      async (loaded) => {
        if (serviceActivity.phase === "Closing" || signal.aborted) {
          await loaded.dispose();
          signal.throwIfAborted();
          throw new SpeechBusyError({ operation: "model preparation" });
        }

        modelSlot = {
          phase: "Ready",
          entry: { model: loaded, modelId: definition.id, acceleration },
        };
        scheduleUnload();

        return loaded;
      },
    );

    const loadingState: ModelSlotState = {
      phase: "Loading",
      modelId: definition.id,
      acceleration,
      promise: pending,
    };

    const release = () => {
      if (modelSlot === loadingState) modelSlot = { phase: "Unloaded" };
    };

    modelSlot = loadingState;
    signal.addEventListener("abort", release, { once: true });

    try {
      return await pending;
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  };

  const speechError = (operation: string, cause: unknown): SpeechError =>
    isSpeechError(cause) ? cause : new SpeechOperationError({ operation, cause });

  const attempt = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => speechError(operation, cause) });

  // The busy slot is released by a finalizer, so interrupting the fiber frees it at
  // once instead of waiting for native work that may never settle.
  const exclusive = <A, E, R>(
    operation: string,
    effect: Effect.Effect<A, E, R>,
    options?: {
      readonly transcribing?: boolean;
      // Installed models stay usable while another model downloads.
      readonly blockedByDownload?: () => boolean;
    },
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        while (serviceActivity.phase === "Unloading") {
          const done = serviceActivity.done;
          yield* Effect.promise(() => done);
        }

        const blockedByDownload =
          options?.blockedByDownload ?? (() => activeDownload !== undefined);

        if (serviceActivity.phase !== "Idle" || blockedByDownload()) {
          return yield* new SpeechBusyError({ operation });
        }

        const gate = Promise.withResolvers<void>();

        const inUse: Extract<ServiceActivityState, { readonly phase: "InUse" }> = {
          phase: "InUse",
          operation,
          transcribing: options?.transcribing ?? false,
          done: gate.promise,
        };

        serviceActivity = inUse;

        return yield* restore(effect).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (serviceActivity === inUse) serviceActivity = { phase: "Idle" };
              scheduleUnload(
                operation === "model preparation" ? MAX_SPEECH_DURATION_SECONDS * 1000 : 0,
              );
              gate.resolve();
            }),
          ),
        );
      }),
    );

  const readSettings = (operation: string) =>
    serverSettings.getSettings.pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          if (settings.speechModelId !== autoCpuModel || settings.speechAcceleration !== "auto")
            autoCpuModel = undefined;

          if (unloadTimeout !== settings.speechModelUnloadTimeout) {
            unloadTimeout = settings.speechModelUnloadTimeout;
            scheduleUnload();
          }
        }),
      ),
      Effect.mapError((cause) => new SpeechOperationError({ operation, cause })),
    );

  const writeSettings = (
    operation: string,
    patch: Parameters<ServerSettings.ServerSettingsService["Service"]["updateSettings"]>[0],
  ) =>
    serverSettings
      .updateSettings(patch)
      .pipe(Effect.mapError((cause) => new SpeechOperationError({ operation, cause })));

  const currentStatus = Effect.fn("SpeechService.currentStatus")(function* (
    settings: SettingsSnapshot,
  ): Effect.fn.Return<EnvironmentSpeechStatus> {
    if (unsupportedReason) return { supported: false, reason: unsupportedReason };
    const definition = selectedModel(settings);
    const ready = yield* store.isReady(definition);
    const gpuDevices = yield* discoverGpuDevices.pipe(Effect.orElseSucceed(() => []));

    const autoUsesCpu =
      gpuDevices.length === 0 ||
      autoCpuModel === definition.id ||
      (modelSlot.phase === "Ready" &&
        modelSlot.entry.modelId === definition.id &&
        modelSlot.entry.acceleration === "auto" &&
        modelSlot.entry.model.backend.toLowerCase() === "cpu");

    const isTranscribing = serviceActivity.phase === "InUse" && serviceActivity.transcribing;

    return {
      supported: true,
      state: isTranscribing ? "transcribing" : ready ? "ready" : "missing-model",
      modelId: definition.id,
      model: definition.name,
      size: definition.size,
      supportsStreaming: definition.supportsStreaming,
      supportsBufferedStreaming: true,
      supportsModelLinking: true,
      supportsTranslation: definition.supportsTranslation,
      languages: definition.languages,
      supportsLanguageDetection: definition.supportsLanguageDetection,
      acceleration: settings.speechAcceleration,
      benchmarkTier:
        settings.speechAcceleration === "cpu" ||
        (settings.speechAcceleration === "auto" && autoUsesCpu)
          ? "cpu"
          : "accelerated",
      modelUnloadTimeout: settings.speechModelUnloadTimeout,
      modelLoadState:
        serviceActivity.phase === "InUse"
          ? "busy"
          : modelSlot.phase === "Ready"
            ? "loaded"
            : "unloaded",
      gpuDevices,
    };
  });

  const listModels = Effect.fn("SpeechService.listModels")(function* (
    settings: SettingsSnapshot,
    includeBenchmarks: boolean,
  ): Effect.fn.Return<SpeechModels> {
    const selected = selectedModel(settings);

    const models = yield* Effect.forEach(
      SPEECH_MODELS,
      (definition) =>
        Effect.all([store.isReady(definition), store.linkedFrom(definition)]).pipe(
          Effect.map(([ready, linkedFrom]): EnvironmentSpeechModel => {
            const operation =
              activeDownload?.modelId === definition.id ? activeDownload : undefined;

            const model: Types.Mutable<EnvironmentSpeechModel> = {
              id: definition.id,
              name: definition.name,
              description: definition.description,
              size: definition.size,
              languages: definition.languages,
              accuracy: definition.accuracy,
              speed: definition.speed,
              recommended: definition.recommended,
              supportsStreaming: definition.supportsStreaming,
              supportsLanguageDetection: definition.supportsLanguageDetection,
              supportsTranslation: definition.supportsTranslation,
              active: ready && selected.id === definition.id,
              state: operation
                ? operation.verifying
                  ? "verifying"
                  : "downloading"
                : ready
                  ? "installed"
                  : "downloadable",
            };

            if (includeBenchmarks) model.benchmark = definition.benchmark;

            if (operation) model.downloaded = operation.downloaded;

            if (ready && linkedFrom) model.linkedFrom = linkedFrom;

            return model;
          }),
        ),
      { concurrency: "unbounded" },
    );

    return { models };
  });

  const freshStatus = (operation: string) =>
    readSettings(operation).pipe(Effect.flatMap(currentStatus));

  const readModels = (includeBenchmarks: boolean) =>
    readSettings("model listing").pipe(
      Effect.flatMap((settings) => listModels(settings, includeBenchmarks)),
    );

  const modelsEffect = readModels(false);

  const requireSupported = Effect.suspend(() =>
    unsupportedReason
      ? Effect.fail(new SpeechUnsupportedPlatformError({ platform, architecture }))
      : Effect.void,
  );

  const finalizeTranscript = (
    text: string,
    options: SpeechTranscriptionOptions,
    language: string | undefined,
  ) => {
    return (
      options.speechRemoveFillerWords
        ? removeSpeechFillerWords(text, language, options.speechCorrectionWord)
        : text
    ).trim();
  };

  const prepareModel = readSettings("model preparation").pipe(
    Effect.flatMap((settings) =>
      exclusive(
        "model preparation",
        requireSupported.pipe(
          Effect.andThen(installedModelPath(selectedModel(settings))),
          Effect.flatMap((modelPath) =>
            attempt("model preparation", (signal) =>
              loadModel(
                modelPath,
                selectedModel(settings),
                AbortSignal.any([signal, lifetime.signal]),
                settings.speechAcceleration,
              ),
            ).pipe(
              Effect.timeout("2 minutes"),
              Effect.catchTags({
                TimeoutError: (cause) =>
                  Effect.fail(new SpeechOperationError({ operation: "model preparation", cause })),
              }),
            ),
          ),
        ),
        { blockedByDownload: () => activeDownload?.modelId === selectedModel(settings).id },
      ),
    ),
  );

  const silenceModelPath = Effect.fn("SpeechService.silenceModelPath")(function* (
    loaded: LoadedModel,
    options: SpeechTranscriptionOptions,
    nativeStreaming: boolean,
  ) {
    if (!options.speechSilenceFiltering && (nativeStreaming || loaded.supportsLongForm))
      return undefined;

    return yield* acquireSilenceModel("recording");
  });

  const transcribe: SpeechService["Service"]["transcribe"] = Effect.fn("SpeechService.transcribe")(
    function* (pcmBytes, options) {
      const settings = yield* readSettings("transcription");

      return yield* exclusive(
        "transcription",
        Effect.gen(function* () {
          yield* requireSupported;

          const pcm = yield* Effect.try({
            try: () => decodeSpeechPcm(pcmBytes),
            catch: (cause) => speechError("transcription", cause),
          });

          if (pcm.length === 0) return "";
          const activeSlot = serviceActivity.phase === "InUse" ? serviceActivity : undefined;

          if (activeSlot) activeSlot.transcribing = true;

          return yield* Effect.gen(function* () {
            const definition = selectedModel(settings);
            const language = effectiveSpeechLanguage(definition, options.speechLanguage);

            const translateToEnglish =
              options.speechTranslateToEnglish &&
              definition.supportsTranslation &&
              language !== "en";

            const modelPath = yield* installedModelPath(definition);

            const loaded = yield* Effect.tryPromise({
              try: (signal) =>
                loadModel(
                  modelPath,
                  definition,
                  AbortSignal.any([signal, lifetime.signal]),
                  settings.speechAcceleration,
                ),
              catch: (cause) => speechError("model preparation", cause),
            });

            const vadPath = yield* silenceModelPath(loaded, options, false);
            const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
            const customWords = dictionary.map(({ term }) => term);
            const recognitionWords = speechRecognitionWords(options.speechHints, customWords);

            // The vocabulary capability guarantees plain transcription, not translation.
            const vocabularyFor = (inference: LoadedModel) =>
              inference.supportsVocabulary && !translateToEnglish ? recognitionWords : [];

            const transcribeWith = (inference: LoadedModel) =>
              Effect.tryPromise({
                try: (signal) => {
                  // Interruption kills the isolated process; the next request reloads the model.
                  signal.addEventListener("abort", () => dropModel(inference), { once: true });
                  const hint = nativeSpeechLanguage(inference.languages, language);

                  const transcribeOptions: Types.Mutable<Parameters<LoadedModel["transcribe"]>[1]> =
                    { timestamps: "none" };

                  if (hint) transcribeOptions.language = hint;

                  if (translateToEnglish) {
                    transcribeOptions.task = "translate";
                    transcribeOptions.targetLanguage = "en";
                  }

                  if (vocabularyFor(inference).length > 0) {
                    transcribeOptions.vocabulary = recognitionWords;
                  }

                  return inference.transcribe(
                    pcm,
                    transcribeOptions,
                    options.speechSilenceFiltering,
                    vadPath,
                  );
                },
                catch: (cause) => {
                  dropModel(inference);

                  return speechError("inference", cause);
                },
              });

            let inference = loaded;

            const result = yield* transcribeWith(loaded).pipe(
              Effect.catch((error) => {
                if (!canRetryOnCpu(settings.speechAcceleration, loaded)) return Effect.fail(error);

                return Effect.tryPromise({
                  try: (signal) =>
                    loadModel(
                      modelPath,
                      definition,
                      AbortSignal.any([signal, lifetime.signal]),
                      "cpu",
                    ),
                  catch: (cause) => speechError("model preparation", cause),
                }).pipe(
                  Effect.flatMap((cpu) => {
                    autoCpuModel = definition.id;
                    inference = cpu;

                    return transcribeWith(cpu);
                  }),
                );
              }),
            );

            const correct = createSpeechTextCorrector(
              vocabularyFor(inference).length > 0 ? [] : customWords,
              dictionary,
            );

            return finalizeTranscript(
              correct(result.text),
              options,
              translateToEnglish ? "en" : language === "auto" ? undefined : language,
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (activeSlot) activeSlot.transcribing = false;
              }),
            ),
          );
        }),
        { blockedByDownload: () => activeDownload?.modelId === selectedModel(settings).id },
      );
    },
  );

  // Stream setup shares the public startStream span.
  const openStream = Effect.fnUntraced(function* (options: SpeechTranscriptionOptions) {
    type StreamPhase =
      | {
          readonly phase: "Initializing";
          readonly model: LoadedModel | undefined;
          readonly retriedOnCpu: boolean;
        }
      | { readonly phase: "Ready"; readonly model: LoadedModel; readonly retriedOnCpu: boolean }
      | { readonly phase: "Busy"; readonly model: LoadedModel; readonly retriedOnCpu: boolean }
      | {
          readonly phase: "RecoveringOnCpu";
          readonly model: LoadedModel | undefined;
          readonly retriedOnCpu: true;
        }
      | { readonly phase: "Finished"; readonly model: LoadedModel }
      | { readonly phase: "Closed" };

    const operation = "streaming transcription";
    yield* requireSupported;
    const released = Promise.withResolvers<void>();
    // @effect-diagnostics-next-line abortControllerInEffect:off - Stream cancellation must abort native work independently of the caller fiber.
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);

    let streamState: StreamPhase = {
      phase: "Initializing",
      model: undefined,
      retriedOnCpu: false,
    };

    // Read through a call so awaits between checks don't leave TypeScript's narrowing stale.
    const streamClosed = () => streamState.phase === "Closed";

    const inUse: Extract<ServiceActivityState, { readonly phase: "InUse" }> = {
      phase: "InUse",
      operation,
      transcribing: true,
      done: released.promise,
    };

    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        while (serviceActivity.phase === "Unloading") {
          const done = serviceActivity.done;
          yield* Effect.promise(() => done);
        }

        if (serviceActivity.phase !== "Idle") return yield* new SpeechBusyError({ operation });
        serviceActivity = inUse;
      }),
      () =>
        Effect.sync(() => {
          if (serviceActivity === inUse) serviceActivity = { phase: "Idle" };
          scheduleUnload();
          released.resolve();
        }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const previous = streamState;
        streamState = { phase: "Closed" };

        if (previous.phase === "Finished" || previous.phase === "Closed") return;
        const target = previous.model;

        const dispose = Effect.promise(async () => {
          const pending = modelSlot.phase === "Loading" ? modelSlot.promise : undefined;
          controller.abort();
          await pending?.catch(() => undefined);

          if (target) {
            forgetModel(target);
            await target.dispose();
          }
        });

        if (target && (previous.phase === "Ready" || previous.phase === "Busy")) {
          yield* attempt("reset stream", () => target.reset()).pipe(
            Effect.timeout("2500 millis"),
            Effect.catch(() => dispose),
          );
        } else {
          yield* dispose;
        }
      }),
    );
    const settings = yield* readSettings(operation);
    const definition = selectedModel(settings);

    if (activeDownload?.modelId === definition.id) return yield* new SpeechBusyError({ operation });
    const language = effectiveSpeechLanguage(definition, options.speechLanguage);
    const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
    const customWords = dictionary.map(({ term }) => term);
    const recognitionWords = speechRecognitionWords(options.speechHints, customWords);
    let correct = createSpeechTextCorrector(customWords, dictionary);
    const modelPath = yield* installedModelPath(definition);

    const initialModel = yield* attempt(operation, () =>
      loadModel(modelPath, definition, signal, settings.speechAcceleration),
    );

    if (streamClosed() || signal.aborted) {
      yield* Effect.promise(async () => {
        forgetModel(initialModel);
        await initialModel.dispose();
      });

      return yield* new SpeechOperationError({
        operation,
        cause: new Error("Speech stream is closed."),
      });
    }

    streamState = { phase: "Initializing", model: initialModel, retriedOnCpu: false };
    const vadPath = yield* silenceModelPath(initialModel, options, initialModel.supportsStreaming);
    let translateToEnglish = false;

    const beginStream = async (targetModel: LoadedModel) => {
      translateToEnglish =
        options.speechTranslateToEnglish &&
        !targetModel.supportsStreaming &&
        targetModel.supportsTranslation &&
        language !== "en";

      const vocabulary =
        targetModel.supportsVocabulary && !translateToEnglish && recognitionWords.length
          ? recognitionWords
          : undefined;

      const hint = nativeSpeechLanguage(targetModel.languages, language);

      const beginOptions: Types.Mutable<Parameters<LoadedModel["begin"]>[0]> = {
        timestamps: "none",
      };

      if (hint) beginOptions.language = hint;

      if (translateToEnglish) {
        beginOptions.task = "translate";
        beginOptions.targetLanguage = "en";
      }

      if (vocabulary) beginOptions.vocabulary = vocabulary;

      await targetModel.begin(beginOptions, options.speechSilenceFiltering, vadPath);
      correct = createSpeechTextCorrector(vocabulary ? [] : customWords, dictionary);
    };

    // Audio already fed is kept so a CPU restart can replay it; the limit caps it at one recording.
    const received: Float32Array[] = [];

    const recoverOnCpu = async (cause: unknown) => {
      if (
        streamState.phase === "Closed" ||
        streamState.phase === "Finished" ||
        signal.aborted ||
        streamState.retriedOnCpu
      ) {
        if (streamState.phase === "Busy" || streamState.phase === "Ready") {
          streamState = {
            phase: "Initializing",
            model: streamState.model,
            retriedOnCpu: streamState.retriedOnCpu,
          };
        }

        throw cause;
      }

      const failedModel = streamState.model;

      if (!failedModel || !canRetryOnCpu(settings.speechAcceleration, failedModel)) {
        streamState = { phase: "Initializing", model: failedModel, retriedOnCpu: false };
        throw cause;
      }

      streamState = { phase: "RecoveringOnCpu", model: undefined, retriedOnCpu: true };
      forgetModel(failedModel);
      await failedModel.dispose();

      if (streamState.phase !== "RecoveringOnCpu" || signal.aborted) throw cause;
      const cpuModel = await loadModel(modelPath, definition, signal, "cpu");

      if (streamState.phase !== "RecoveringOnCpu" || signal.aborted) {
        forgetModel(cpuModel);
        await cpuModel.dispose();
        throw cause;
      }

      autoCpuModel = definition.id;
      streamState = { phase: "RecoveringOnCpu", model: cpuModel, retriedOnCpu: true };
      await beginStream(cpuModel);

      if (streamState.phase !== "RecoveringOnCpu" || signal.aborted) {
        throw new Error("Speech stream is closed.");
      }

      let update: Awaited<ReturnType<LoadedModel["feed"]>> | undefined;

      for (const chunk of received) {
        if (streamState.phase !== "RecoveringOnCpu" || signal.aborted) {
          throw new Error("Speech stream is closed.");
        }

        update = await cpuModel.feed(chunk);
      }

      return { model: cpuModel, update };
    };

    yield* attempt(operation, async () => {
      try {
        await beginStream(initialModel);

        if (streamState.phase === "Initializing" && !signal.aborted) {
          streamState = { phase: "Ready", model: initialModel, retriedOnCpu: false };
        }
      } catch (cause) {
        const recovered = await recoverOnCpu(cause);

        if (streamState.phase === "RecoveringOnCpu" && !signal.aborted) {
          streamState = { phase: "Ready", model: recovered.model, retriedOnCpu: true };
        }
      }
    });
    let byteLength = 0;
    // Client revisions stay monotonic across a native restart, whose own counter resets.
    let revisionBase = 0;
    let lastNativeRevision = 0;

    const run = <A>(
      work: (state: { readonly model: LoadedModel; readonly retriedOnCpu: boolean }) => Promise<{
        readonly value: A;
        readonly next: StreamPhase;
      }>,
    ) =>
      attempt(operation, async () => {
        if (streamState.phase !== "Ready" || signal.aborted) {
          throw new Error("Speech stream is not ready.");
        }

        const current = { model: streamState.model, retriedOnCpu: streamState.retriedOnCpu };
        streamState = { phase: "Busy", ...current };

        try {
          const outcome = await work(current);

          if (!streamClosed()) {
            streamState = outcome.next;
          }

          return outcome.value;
        } catch (cause) {
          if (streamState.phase === "Busy") {
            streamState = { phase: "Ready", ...current };
          }

          throw cause;
        }
      });

    return {
      feed: (bytes: Uint8Array) =>
        run(async (current) => {
          if (
            bytes.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES ||
            byteLength + bytes.byteLength > MAX_SPEECH_BYTES
          )
            throw new SpeechInvalidAudioError({
              byteLength: bytes.byteLength,
              message: "Speech stream audio limit exceeded.",
            });
          const pcm = decodeSpeechPcm(bytes);
          byteLength += bytes.byteLength;
          received.push(pcm);
          let activeModel = current.model;
          let retriedOnCpu = current.retriedOnCpu;
          let update: Awaited<ReturnType<LoadedModel["feed"]>> | undefined;

          try {
            update = await activeModel.feed(pcm);
          } catch (cause) {
            const recovered = await recoverOnCpu(cause);
            activeModel = recovered.model;
            retriedOnCpu = true;
            update = recovered.update;
            revisionBase += lastNativeRevision;
            lastNativeRevision = 0;
          }

          if (update) lastNativeRevision = update.revision;

          return {
            value: {
              revision: revisionBase + (update?.revision ?? lastNativeRevision),
              text: update?.text
                ? {
                    committed: correct(update.text.committed),
                    tentative: correct(update.text.tentative),
                  }
                : null,
            },
            next: { phase: "Ready", model: activeModel, retriedOnCpu },
          };
        }),
      finish: run(async (current) => {
        let activeModel = current.model;
        let text: string;

        try {
          text = await activeModel.finish().catch(async (cause: unknown) => {
            const recovered = await recoverOnCpu(cause);
            activeModel = recovered.model;

            if (streamState.phase !== "RecoveringOnCpu" || signal.aborted) throw cause;

            return activeModel.finish();
          });
        } catch (cause) {
          if (streamState.phase !== "Closed") {
            streamState = {
              phase: "Initializing",
              model: activeModel,
              retriedOnCpu: streamState.phase === "RecoveringOnCpu" || current.retriedOnCpu,
            };
          }

          throw cause;
        }

        return {
          value: finalizeTranscript(
            correct(text),
            options,
            translateToEnglish ? "en" : language === "auto" ? undefined : language,
          ),
          next: { phase: "Finished", model: activeModel },
        };
      }),
    };
  });

  return SpeechService.of({
    status: freshStatus("status"),
    models: readModels,
    prepareModel,
    unloadModel: Effect.fn("SpeechService.unloadModel")(() =>
      exclusive(
        "model unload",
        requireSupported.pipe(
          Effect.andThen(attempt("model unload", disposeModel)),
          Effect.uninterruptible,
        ),
        { blockedByDownload: () => false },
      ),
    ),
    transcribe,
    startStream: Effect.fn("SpeechService.startStream")(function* (options) {
      const session = yield* Scope.fork(yield* Effect.scope);

      return yield* openStream(options).pipe(
        Scope.provide(session),
        Effect.onError((cause) => Scope.close(session, Exit.failCause(cause))),
      );
    }),
    downloadModel: Effect.fn("SpeechService.downloadModel")(function* (modelId) {
      yield* requireSupported;

      const cancelled = yield* download(modelId).pipe(
        Effect.as(false),
        Effect.catchTags({ SpeechDownloadCancelledError: () => Effect.succeed(true) }),
      );

      return { ...(yield* modelsEffect), cancelled };
    }),
    selectModel: Effect.fn("SpeechService.selectModel")((modelId) =>
      exclusive(
        "model selection",
        Effect.gen(function* () {
          const definition = getSpeechModel(modelId);

          if (!definition || !(yield* store.isReady(definition)))
            return yield* new SpeechModelNotFoundError({ modelId });
          yield* attempt("model selection", () => disposeModel());
          yield* writeSettings("model selection", { speechModelId: modelId });
        }),
        { blockedByDownload: () => activeDownload?.modelId === modelId },
      ).pipe(Effect.andThen(modelsEffect)),
    ),
    cancelDownload: Effect.fn("SpeechService.cancelDownload")((modelId) =>
      Effect.suspend(() => {
        const transfer = activeDownload;

        return transfer?.modelId === modelId
          ? Deferred.await(transfer.fiber).pipe(Effect.flatMap(Fiber.interrupt))
          : Effect.void;
      }).pipe(Effect.andThen(modelsEffect)),
    ),
    removeModel: Effect.fn("SpeechService.removeModel")((modelId) =>
      exclusive(
        "model removal",
        Effect.gen(function* () {
          const settings = yield* readSettings("model removal");
          const definition = getSpeechModel(modelId);

          if (!definition) return yield* new SpeechModelNotFoundError({ modelId });
          yield* attempt("model removal", async () => {
            if (modelSlot.phase === "Loading") {
              await modelSlot.promise.catch(() => undefined);
            }

            if (modelSlot.phase === "Ready" && modelSlot.entry.modelId === modelId) {
              await disposeModel();
            }
          });
          yield* store
            .remove(definition)
            .pipe(Effect.mapError((cause) => speechError("model removal", cause)));

          if (selectedModel(settings).id !== modelId) return;

          const candidates = yield* Effect.forEach(
            SPEECH_MODELS.filter((candidate) => candidate.id !== modelId),
            (candidate) =>
              store.isReady(candidate).pipe(Effect.map((ready) => ({ candidate, ready }))),
            { concurrency: "unbounded" },
          );

          const replacement = candidates.find(({ ready }) => ready)?.candidate;

          if (replacement) yield* writeSettings("model removal", { speechModelId: replacement.id });
        }),
      ).pipe(Effect.andThen(modelsEffect)),
    ),
    linkModels: Effect.fn("SpeechService.linkModels")(function* (source) {
      yield* requireSupported;
      const settings = yield* readSettings("model linking");

      const linked = yield* exclusive(
        "model linking",
        store
          .link(SPEECH_MODELS, source)
          .pipe(Effect.mapError((cause) => speechError("model linking", cause))),
      );

      const first = linked[0];

      if (first === undefined) return yield* new SpeechModelNotFoundError({ modelId: source });

      if (!(yield* store.isReady(selectedModel(settings))))
        yield* writeSettings("model linking", { speechModelId: first });

      return yield* modelsEffect;
    }),
    updateAcceleration: Effect.fn("SpeechService.updateAcceleration")((acceleration) =>
      writeSettings("acceleration update", { speechAcceleration: acceleration }).pipe(
        Effect.andThen(freshStatus("acceleration update")),
      ),
    ),
    updateModelUnloadTimeout: Effect.fn("SpeechService.updateModelUnloadTimeout")((timeout) =>
      writeSettings("model unload timeout update", { speechModelUnloadTimeout: timeout }).pipe(
        Effect.andThen(freshStatus("model unload timeout update")),
      ),
    ),
  });
});

export const layer = Layer.effect(SpeechService, make);
