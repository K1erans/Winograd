// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - native inference and IPC cleanup need killable Promise boundaries outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeSea from "node:sea";
import type { SpeechStreamText } from "@t3tools/contracts";
import { createSpeechAudio } from "./audio.ts";
import { Predicate } from "effect";
import * as Schema from "effect/Schema";

const SpeechGpuDevices = Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }));
const isSpeechGpuDevices = Schema.is(SpeechGpuDevices);

// Inline the small child entry so the packaged CLI does not need a separate worker artifact.
const entry = `
const createSpeechAudio = ${createSpeechAudio.toString()};
let state = { phase: "Unloaded" };
const warnVad = () => console.warn("Silero silence filtering unavailable; preserving raw recording and using bounded ASR chunks.");
const disposeVad = (current) => {
  if (!current.vad) return;
  try { current.vad.session?.dispose(); } catch {}
  try { current.vad.model?.dispose(); } catch {}
  current.vad = null;
};
const resetAsr = (current) => {
  if (current.stream) current.stream.reset();
  if (current.session) current.session.dispose();
  current.stream = undefined;
  current.session = undefined;
};
const exitStreaming = () => {
  if (state.phase !== "Streaming") return;
  resetAsr(state);
  state = { phase: "Loaded", speech: state.speech, model: state.model, vad: state.vad };
};
const newAudio = (model, filterSilence, nativeStreaming) => createSpeechAudio({
  frameSamples: 512, filterSilence, nativeStreaming,
  longForm: model.supports("long_form"), maxAudioMs: model.capabilities.maxAudioMs,
});
const openAsr = async (streaming) => {
  if (streaming.nativeStreaming) {
    streaming.session = streaming.model.createSession();
    streaming.stream = await streaming.session.stream(streaming.options);
  }
};
const begin = async (message, live) => {
  if (state.phase === "Unloaded") throw new Error("Speech model is not loaded.");
  if (state.phase === "Streaming") exitStreaming();
  const loaded = state;
  const nativeStreaming = live && loaded.model.capabilities.supportsStreaming;
  let useVad = Boolean(message.vadPath) && (message.filterSilence ||
    (!nativeStreaming && !loaded.model.supports("long_form")));
  if (useVad) {
    try {
      if (!loaded.vad) {
        const vadModel = await loaded.speech.TranscribeModel.load(message.vadPath, { backend: "cpu" });
        if (vadModel.vadInfo.sampleRate !== 16000 || vadModel.vadInfo.frameSamples !== 512) {
          vadModel.dispose();
          throw new Error("Unsupported Silero model frames.");
        }
        try {
          loaded.vad = { model: vadModel, session: vadModel.createVadSession({ nThreads: 1 }) };
        } catch (error) {
          vadModel.dispose();
          throw error;
        }
      }
      await loaded.vad.session.streamReset();
    } catch {
      disposeVad(loaded);
      useVad = false;
      warnVad();
    }
  }
  const streaming = {
    phase: "Streaming",
    speech: loaded.speech,
    model: loaded.model,
    vad: loaded.vad,
    options: message.options,
    nativeStreaming,
    useVad,
    audio: newAudio(loaded.model, useVad && message.filterSilence, nativeStreaming),
    session: undefined,
    stream: undefined,
    scored: 0,
    revision: 0,
    texts: [],
    heardAudio: false,
  };
  state = streaming;
  try {
    await openAsr(streaming);
  } catch (error) {
    exitStreaming();
    throw error;
  }
  return streaming;
};
const transcribe = async (streaming, pcm) => {
  try {
    const result = await streaming.model.transcribe(pcm, streaming.options);
    streaming.texts.push(result.text);
  } catch (error) {
    if ((error?.constructor?.name !== "OutputTruncated" &&
         error?.constructor?.name !== "InputTooLong") || pcm.length <= 4000) throw error;
    const middle = Math.floor(pcm.length / 2);
    await transcribe(streaming, pcm.subarray(0, middle));
    await transcribe(streaming, pcm.subarray(middle));
  }
};
const decode = async (streaming, final) => {
  let preview = null;
  for (const pcm of streaming.audio.take(final)) {
    if (!pcm.length) continue;
    streaming.heardAudio = true;
    if (streaming.nativeStreaming) {
      const update = await streaming.stream.feed(pcm);
      if (update.committedChanged || update.tentativeChanged) {
        const text = streaming.stream.text;
        preview = { committed: text.committed, tentative: text.tentative };
      }
    } else {
      await transcribe(streaming, pcm);
      preview = { committed: streaming.texts.join(" ").trim(), tentative: "" };
    }
  }
  return preview;
};
const feed = async (streaming, pcm, final = false) => {
  if (pcm) streaming.audio.append(pcm);
  try {
    if (streaming.useVad && streaming.vad) {
      if (pcm) {
        const result = await streaming.vad.session.streamFeed(pcm);
        streaming.audio.score(result.firstFrame, result.probs);
        if (result.firstFrame + result.probs.length !== Math.floor(streaming.audio.samples() / 512))
          throw new Error("Incomplete Silero frames.");
      }
      if (final) {
        const result = await streaming.vad.session.streamFlush();
        streaming.audio.score(result.firstFrame, result.probs);
        if (result.firstFrame + result.probs.length !== Math.ceil(streaming.audio.samples() / 512))
          throw new Error("Incomplete Silero tail.");
      }
    } else {
      const count = final
        ? Math.ceil(streaming.audio.samples() / 512)
        : Math.floor(streaming.audio.samples() / 512);
      streaming.audio.score(streaming.scored, new Array(count - streaming.scored).fill(1));
      streaming.scored = count;
    }
  } catch {
    // Replay on optional VAD failure, including audio it had withheld; ASR errors stay separate.
    const raw = streaming.audio.audio();
    disposeVad(streaming);
    streaming.useVad = false;
    warnVad();
    resetAsr(streaming);
    streaming.texts = [];
    streaming.heardAudio = false;
    streaming.audio = newAudio(streaming.model, false, streaming.nativeStreaming);
    streaming.audio.append(raw);
    streaming.scored = final ? Math.ceil(raw.length / 512) : Math.floor(raw.length / 512);
    streaming.audio.score(0, new Array(streaming.scored).fill(1));
    await openAsr(streaming);
  }
  return await decode(streaming, final);
};
process.on("message", async (message) => {
  const id = message?.id;
  try {
    if (message.kind === "load") {
      if (state.phase === "Streaming") exitStreaming();
      if (state.phase === "Loaded") disposeVad(state);
      const speech = await loadSpeechModule(message.moduleUrl);
      const { TranscribeModel, getAvailableBackends } = speech;
      const device = message.acceleration.startsWith("gpu:")
        ? getAvailableBackends().find((item) =>
            (item.deviceType === "gpu" || item.deviceType === "igpu") &&
            JSON.stringify([item.kind, item.deviceId ?? item.name]) === message.acceleration.slice(4))
        : undefined;
      if (message.acceleration.startsWith("gpu:") && !device)
        throw new Error("The selected speech GPU is unavailable.");
      const model = await TranscribeModel.load(message.path, device ? { device } : { backend: message.acceleration });
      state = { phase: "Loaded", speech, model, vad: null };
      process.send({ type: "t3-speech-reply", id, ok: true, backend: model.backend,
        languages: model.capabilities.languages,
        supportsStreaming: model.capabilities.supportsStreaming,
        supportsLongForm: model.supports("long_form"),
        supportsTranslation: model.capabilities.supportsTranslate,
        supportsVocabulary: model.supports("vocabulary") });
    } else if (message.kind === "begin") {
      await begin(message, true);
      process.send({ type: "t3-speech-reply", id, ok: true });
    } else if (message.kind === "feed") {
      if (state.phase !== "Streaming") throw new Error("Speech stream is not active.");
      const preview = await feed(state, message.pcm);
      process.send({ type: "t3-speech-reply", id, ok: true, revision: ++state.revision, preview });
    } else if (message.kind === "finish") {
      if (state.phase !== "Streaming") throw new Error("Speech stream is not active.");
      const streaming = state;
      let text;
      try {
        await feed(streaming, undefined, true);
        if (streaming.nativeStreaming && streaming.heardAudio) await streaming.stream.finalize();
        text = streaming.nativeStreaming
          ? (streaming.heardAudio ? streaming.stream.text.full : "")
          : streaming.texts.join(" ").trim();
      } finally {
        exitStreaming();
      }
      process.send({ type: "t3-speech-reply", id, ok: true, text });
    } else if (message.kind === "reset") {
      if (state.phase === "Streaming") exitStreaming();
      if (state.phase === "Loaded" && state.vad) {
        try {
          await state.vad.session.streamReset();
        } catch {
          disposeVad(state);
        }
      }
      process.send({ type: "t3-speech-reply", id, ok: true });
    } else if (message.kind === "transcribe") {
      let text;
      try {
        const streaming = await begin(message, false);
        await feed(streaming, message.pcm, true);
        text = streaming.texts.join(" ").trim();
      } finally {
        exitStreaming();
      }
      process.send({ type: "t3-speech-reply", id, ok: true, text });
    }
  } catch (error) {
    process.send({ type: "t3-speech-reply", id, ok: false,
      error: error instanceof Error ? error.stack ?? error.message : String(error) });
  }
});
// Exit teardown under in-flight native inference segfaults, so terminate without it.
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
`;

type Reply = {
  readonly type: "t3-speech-reply";
  readonly id?: number;
  readonly ok: boolean;
  readonly text?: string;
  readonly error?: string;
  readonly supportsStreaming?: boolean;
  readonly supportsLongForm?: boolean;
  readonly supportsTranslation?: boolean;
  readonly supportsVocabulary?: boolean;
  readonly backend?: string;
  readonly languages?: unknown;
  readonly revision?: number;
  readonly preview?: SpeechStreamText | null;
};

// transcribe-cpp has an import-only export. Load its disk entry with require so
// Node SEA can reach it, including its native dependencies.
const loaderEntry = `
  const { createRequire, findPackageJSON } = await import("node:module");
  const { dirname, join } = await import("node:path");
  const loadSpeechModule = async (moduleUrl) => {
    let speech;
    if (moduleUrl) speech = await import(moduleUrl);
    else {
      const packagePath = findPackageJSON("transcribe-cpp", baseUrl);
      if (!packagePath) throw new Error("The native speech package is unavailable.");
      speech = createRequire(packagePath)(join(dirname(packagePath), "dist/index.js"));
    }
    if (process.versions.electron && !process.env.TRANSCRIBE_LIBRARY) {
      const directory = speech.artifactDir();
      const unpacked = directory.replace(/\\.asar([\\\\/])/g, ".asar.unpacked$1");
      // Koffi opens native libraries outside Electron's ASAR-aware filesystem.
      if (unpacked !== directory) process.env.TRANSCRIBE_LIBRARY = join(unpacked,
        process.platform === "win32" ? "transcribe.dll"
          : process.platform === "darwin" ? "libtranscribe.dylib" : "libtranscribe.so");
    }
    return speech;
  };
`;

const discoveryEntry = `
  const { getAvailableBackends } = await loadSpeechModule(moduleUrl);
  process.send(getAvailableBackends().filter((device) =>
    device.deviceType === "gpu" || device.deviceType === "igpu").map((device) => ({
      id: JSON.stringify([device.kind, device.deviceId ?? device.name]),
      name: device.description || device.name,
    })));
`;

export async function runNativeSpeechWorker(mode: "discover" | "model", moduleUrl?: string) {
  if (!process.send) throw new Error("Speech workers require an IPC channel.");

  // SAFETY: the generated body is an async IIFE over exactly these two parameters.
  const run = new Function(
    "baseUrl",
    "moduleUrl",
    `return (async () => {${loaderEntry}${mode === "discover" ? discoveryEntry : entry}})();`,
  ) as (baseUrl: string, moduleUrl?: string) => Promise<void>;

  await run(import.meta.url, moduleUrl);
}

function speechWorkerArgs(mode: "discover" | "model", moduleUrl?: string) {
  if (NodeSea.isSea()) return ["__speech-worker", mode, ...(moduleUrl ? [moduleUrl] : [])];

  // Normal Node and Electron hosts can evaluate the same entry without a sibling artifact.
  const loader = `const baseUrl = ${JSON.stringify(import.meta.url)};
    const moduleUrl = process.argv[1];${loaderEntry}`;

  return [
    "--input-type=module",
    "-e",
    loader + (mode === "discover" ? discoveryEntry : entry),
    ...(moduleUrl ? [moduleUrl] : []),
  ];
}

// A native library reports its failures on stderr. Read it through a pipe rather than inheriting
// the server's stderr, which would make the server's own writes block, and keep a short tail.
// The tail is the error's cause, never its message: native output stays out of messages.
const STDERR_TAIL_CHARS = 2000;

function keepStderrTail(stderr: NodeJS.ReadableStream | null): () => Error | undefined {
  let tail = "";
  stderr?.setEncoding("utf8");
  stderr?.on("data", (chunk: string) => {
    tail = (tail + chunk).slice(-STDERR_TAIL_CHARS);
  });

  return () => {
    const text = tail.trim();

    return text === "" ? undefined : new Error(text);
  };
}

export async function listNativeSpeechGpuDevices(moduleUrl?: string) {
  const child = NodeChildProcess.spawn(process.execPath, speechWorkerArgs("discover", moduleUrl), {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });

  const stderrTail = keepStderrTail(child.stderr);

  return await new Promise<typeof SpeechGpuDevices.Type>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Speech device discovery timed out."));
    }, 10_000);

    child.on("message", (devices: NodeChildProcess.Serializable) => {
      if (isSpeechGpuDevices(devices)) {
        clearTimeout(timer);
        resolve(devices);
        child.kill();
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      child.kill();
      reject(error);
    });
    // "close" follows the last stderr chunk; "exit" can come first and drop the final diagnostics.
    child.once("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`Speech device discovery exited (${code}).`, { cause: stderrTail() }));
    });
  });
}

/** Loads a model in an isolated process. "auto" retries on the CPU when GPU setup fails. */
export async function loadNativeSpeechModel(
  path: string,
  signal: AbortSignal,
  moduleUrl?: string,
  acceleration = "auto",
) {
  try {
    return await loadNativeSpeechModelOnce(path, signal, moduleUrl, acceleration);
  } catch (error) {
    if (acceleration !== "auto" || signal.aborted) throw error;

    return await loadNativeSpeechModelOnce(path, signal, moduleUrl, "cpu");
  }
}

async function loadNativeSpeechModelOnce(
  path: string,
  signal: AbortSignal,
  moduleUrl?: string,
  acceleration = "auto",
) {
  signal.throwIfAborted();

  const workerEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };

  const child = NodeChildProcess.spawn(process.execPath, speechWorkerArgs("model"), {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    serialization: "advanced",
    // Backend registration can initialize drivers even when model placement is CPU.
    env: acceleration === "cpu" ? { ...workerEnv, TRANSCRIBE_BACKENDS: "cpu" } : workerEnv,
  });

  type IpcClientState =
    | { readonly phase: "Idle" }
    | {
        readonly phase: "InFlight";
        readonly id: number;
        readonly deferred: ReturnType<typeof Promise.withResolvers<Reply>>;
      }
    | { readonly phase: "Stopped"; readonly reason: Error };

  let nextRequestId = 1;
  let ipcState: IpcClientState = { phase: "Idle" };
  const exited = Promise.withResolvers<void>();

  const fail = (error: Error) => {
    if (ipcState.phase === "Stopped") return;

    if (ipcState.phase === "InFlight") ipcState.deferred.reject(error);
    ipcState = { phase: "Stopped", reason: error };
  };

  child.on("error", (error) => {
    fail(error);
    exited.resolve();
  });
  const stderrTail = keepStderrTail(child.stderr);
  // "close" follows the last stderr chunk; "exit" can come first and drop the final diagnostics.
  child.on("close", (code, exitSignal) => {
    fail(new Error(`Speech process exited (${exitSignal ?? code}).`, { cause: stderrTail() }));
    signal.removeEventListener("abort", stop);
    exited.resolve();
  });
  child.on("message", (message: NodeChildProcess.Serializable) => {
    if (
      !Predicate.isObjectOrArray(message) ||
      !("type" in message) ||
      message.type !== "t3-speech-reply"
    )
      return;
    // SAFETY: only our speech worker sends "t3-speech-reply" messages, always shaped as Reply.
    const reply = message as Reply;

    if (ipcState.phase !== "InFlight") return;

    if (reply.id !== undefined && reply.id !== ipcState.id) return;
    const { deferred } = ipcState;
    ipcState = { phase: "Idle" };

    if (reply.ok) deferred.resolve(reply);
    else deferred.reject(new Error(reply.error ?? "Native speech failed."));
  });

  function stop() {
    fail(new Error("Speech process stopped."));
    // Never call native dispose while inference is active. The OS owns cleanup of the isolated process.
    child.kill("SIGKILL");
  }

  signal.addEventListener("abort", stop, { once: true });

  if (signal.aborted) stop();

  const send = (message: WorkerRequest) => {
    if (ipcState.phase === "Stopped") return Promise.reject(ipcState.reason);

    if (ipcState.phase === "InFlight") return Promise.reject(new Error("Speech process is busy."));
    const id = nextRequestId++;
    const deferred = Promise.withResolvers<Reply>();
    ipcState = { phase: "InFlight", id, deferred };

    try {
      child.send({ ...message, id }, (error) => {
        if (error) {
          fail(error);
          child.kill("SIGKILL");
        }
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      child.kill("SIGKILL");
    }

    return deferred.promise;
  };

  const dispose = async () => {
    stop();
    await exited.promise;
  };

  let loaded: Reply;

  try {
    loaded = await send({ kind: "load", path, moduleUrl, acceleration });
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    backend: loaded.backend ?? "unknown",
    languages: Array.isArray(loaded.languages)
      ? loaded.languages.filter((entry): entry is string => Predicate.isString(entry))
      : [],
    supportsStreaming: loaded.supportsStreaming === true,
    supportsLongForm: loaded.supportsLongForm === true,
    supportsTranslation: loaded.supportsTranslation === true,
    supportsVocabulary: loaded.supportsVocabulary === true,
    begin: async (options: NativeSpeechOptions, filterSilence: boolean, vadPath?: string) => {
      await send({ kind: "begin", options, filterSilence, vadPath });
    },
    feed: async (pcm: Float32Array) => {
      const reply = await send({ kind: "feed", pcm });

      if (!Predicate.isNumber(reply.revision) || reply.preview === undefined)
        throw new Error("Invalid speech stream response.");

      return { revision: reply.revision, text: reply.preview };
    },
    finish: async () => {
      const reply = await send({ kind: "finish" });

      if (!Predicate.isString(reply.text)) throw new Error("Invalid speech stream response.");

      return reply.text;
    },
    reset: async () => {
      if (ipcState.phase === "InFlight") {
        const timedOutId = ipcState.id;
        const inFlight = ipcState.deferred.promise;
        let timeout: ReturnType<typeof setTimeout> | undefined;

        try {
          await Promise.race([
            inFlight.catch(() => undefined),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => {
                const error = new Error("Speech stream reset timed out.");

                if (ipcState.phase === "InFlight" && ipcState.id === timedOutId) {
                  const timedOut = ipcState.deferred;
                  ipcState = { phase: "Idle" };
                  timedOut.reject(error);
                }

                reject(error);
              }, 1_000);
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      }

      await send({ kind: "reset" });
    },
    transcribe: async (
      pcm: Float32Array,
      options: NativeSpeechOptions,
      filterSilence: boolean,
      vadPath?: string,
    ) => {
      const result = await send({ kind: "transcribe", pcm, options, filterSilence, vadPath });

      if (!Predicate.isString(result.text)) throw new Error("Invalid speech process response.");

      return { text: result.text };
    },
    dispose,
  };
}

type WorkerRequest =
  | {
      readonly kind: "load";
      readonly path: string;
      readonly moduleUrl?: string | undefined;
      readonly acceleration: string;
    }
  | {
      readonly kind: "begin";
      readonly options: NativeSpeechOptions;
      readonly filterSilence: boolean;
      readonly vadPath?: string | undefined;
    }
  | { readonly kind: "feed"; readonly pcm: Float32Array }
  | { readonly kind: "finish" }
  | { readonly kind: "reset" }
  | {
      readonly kind: "transcribe";
      readonly pcm: Float32Array;
      readonly options: NativeSpeechOptions;
      readonly filterSilence: boolean;
      readonly vadPath?: string | undefined;
    };

type NativeSpeechOptions = {
  readonly timestamps: "none";
  readonly task?: "translate";
  readonly targetLanguage?: "en";
  readonly language?: string;
  readonly vocabulary?: readonly string[];
};
