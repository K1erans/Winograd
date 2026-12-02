import {
  CustomOpenProfileId,
  EDITORS,
  EditorId,
  findCustomOpenProfile,
  type CustomOpenProfile,
  type DesktopOpenLocalPathInput,
  type DesktopOpenLocalProfileInput,
  type DesktopOpenLocalTerminalInput,
} from "@t3tools/contracts";
import { resolveEditorCommand } from "@t3tools/shared/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopShellEnvironment from "./DesktopShellEnvironment.ts";

type EditorDefinition = (typeof EDITORS)[number];

const EDITOR_PROBE_CONCURRENCY = 8;

// cmd.exe reparses arguments after escaping; reject control characters and double quotes.
const WINDOWS_SHIM_UNSAFE_ARG_PATTERN = /[\u0000-\u001f\u007f"]/;

const LINUX_TERMINAL_CANDIDATES = [
  "x-terminal-emulator",
  "ghostty",
  "kitty",
  "alacritty",
  "wezterm",
  "gnome-terminal",
  "konsole",
  "xfce4-terminal",
  "tilix",
  "foot",
  "xterm",
] as const;

const WINDOWS_TERMINAL_CANDIDATES = ["wt.exe", "pwsh.exe", "powershell.exe"] as const;

export interface LocalSpawnSpec {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly shell: false;
}

export type LocalLaunchBuildResult =
  | { readonly ok: true; readonly spec: LocalSpawnSpec }
  | {
      readonly ok: false;
      readonly reason:
        | "unsafe-windows-shim-arg"
        | "terminal-not-found"
        | "windows-batch-shim-unsupported";
    };

export class DesktopLocalLauncherInvalidPathError extends Schema.TaggedError<DesktopLocalLauncherInvalidPathError>()(
  "DesktopLocalLauncherInvalidPathError",
  {
    reason: Schema.Literals(["empty", "not-absolute", "control-char"]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "empty":
        return "Local path must not be empty.";
      case "not-absolute":
        return "Local path must be an absolute path.";
      case "control-char":
        return "Local path contains invalid control characters.";
    }
  }
}

export class DesktopLocalLauncherTargetMissingError extends Schema.TaggedError<DesktopLocalLauncherTargetMissingError>()(
  "DesktopLocalLauncherTargetMissingError",
  {
    targetKind: Schema.Literals(["file-manager", "terminal", "profile"]),
  },
) {
  override get message(): string {
    switch (this.targetKind) {
      case "terminal":
        return "Cannot open terminal because the local path does not exist.";
      case "file-manager":
      case "profile":
        return "No local file or folder exists at the requested path.";
    }
  }
}

export class DesktopLocalLauncherCommandNotFoundError extends Schema.TaggedError<DesktopLocalLauncherCommandNotFoundError>()(
  "DesktopLocalLauncherCommandNotFoundError",
  {
    targetKind: Schema.Literals(["editor", "terminal", "profile"]),
    editor: Schema.optional(EditorId),
    profileId: Schema.optional(CustomOpenProfileId),
  },
) {
  override get message(): string {
    if (this.targetKind === "terminal") {
      return "No supported local terminal emulator was found on PATH.";
    }

    if (this.targetKind === "profile") {
      return this.profileId === undefined
        ? "Custom profile executable was not found on PATH."
        : `Executable for custom profile '${this.profileId}' was not found on PATH.`;
    }

    return this.editor === undefined
      ? "Editor executable was not found on PATH."
      : `Editor '${this.editor}' is not installed or could not be found on PATH.`;
  }
}

export class DesktopLocalLauncherProfileNotFoundError extends Schema.TaggedError<DesktopLocalLauncherProfileNotFoundError>()(
  "DesktopLocalLauncherProfileNotFoundError",
  {
    profileId: CustomOpenProfileId,
  },
) {
  override get message(): string {
    return `Custom terminal or editor profile '${this.profileId}' was not found in local Desktop settings.`;
  }
}

export class DesktopLocalLauncherUnsupportedEditorError extends Schema.TaggedError<DesktopLocalLauncherUnsupportedEditorError>()(
  "DesktopLocalLauncherUnsupportedEditorError",
  {
    editor: EditorId,
  },
) {
  override get message(): string {
    return `Unsupported local editor: ${this.editor}`;
  }
}

export class DesktopLocalLauncherUnsupportedTargetError extends Schema.TaggedError<DesktopLocalLauncherUnsupportedTargetError>()(
  "DesktopLocalLauncherUnsupportedTargetError",
  {
    targetKind: Schema.Literals(["editor", "terminal", "profile"]),
    editor: Schema.optional(EditorId),
    profileId: Schema.optional(CustomOpenProfileId),
  },
) {
  override get message(): string {
    switch (this.targetKind) {
      case "terminal":
        return "Cannot open local terminal for a path containing line breaks or double quotes.";
      case "profile":
        return "Custom profiles cannot launch Windows .cmd or .bat scripts without a shell; configure a direct executable instead.";
      case "editor":
        return "Cannot launch editor for a path containing line breaks or double quotes.";
    }
  }
}

export class DesktopLocalLauncherSpawnError extends Schema.TaggedError<DesktopLocalLauncherSpawnError>()(
  "DesktopLocalLauncherSpawnError",
  {
    targetKind: Schema.Literals(["editor", "file-manager", "terminal", "profile"]),
    editor: Schema.optional(EditorId),
    profileId: Schema.optional(CustomOpenProfileId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    switch (this.targetKind) {
      case "file-manager":
        return "Failed to open local path in the OS file manager.";
      case "terminal":
        return "Failed to launch the local terminal.";
      case "profile":
        return this.profileId === undefined
          ? "Failed to launch custom terminal or editor profile."
          : `Failed to launch custom profile '${this.profileId}'.`;
      case "editor":
        return this.editor === undefined
          ? "Failed to launch local editor."
          : `Failed to launch local editor '${this.editor}'.`;
    }
  }
}

export const DesktopLocalLauncherError = Schema.Union([
  DesktopLocalLauncherInvalidPathError,
  DesktopLocalLauncherTargetMissingError,
  DesktopLocalLauncherCommandNotFoundError,
  DesktopLocalLauncherProfileNotFoundError,
  DesktopLocalLauncherUnsupportedEditorError,
  DesktopLocalLauncherUnsupportedTargetError,
  DesktopLocalLauncherSpawnError,
]);

export type DesktopLocalLauncherError = typeof DesktopLocalLauncherError.Type;

function resolveWindowsComSpec(env: NodeJS.ProcessEnv): string {
  const comSpec = env.ComSpec?.trim() || env.COMSPEC?.trim();

  if (comSpec && comSpec.length > 0) return comSpec;

  const root = env.SYSTEMROOT?.trim() || env.windir?.trim() || String.raw`C:\Windows`;

  return `${root}\\System32\\cmd.exe`;
}

function basenameOfCommand(command: string): string {
  return (command.split(/[\\/]/u).at(-1) ?? command).toLowerCase();
}

function isWindowsBatchShim(command: string): boolean {
  const lower = command.toLowerCase();

  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

function formatPositionedTarget(
  target: string,
  position: DesktopOpenLocalPathInput["position"],
): string {
  if (position?.line === undefined) return target;

  return position.column === undefined
    ? `${target}:${position.line}`
    : `${target}:${position.line}:${position.column}`;
}

interface ResolveEditorArgsInput {
  readonly editor: EditorDefinition;
  readonly target: string;
  readonly isDirectory: boolean;
  readonly position?: DesktopOpenLocalPathInput["position"];
  readonly projectRoot?: string;
}

export interface BuildLocalEditorLaunchCommandInput {
  readonly editor: EditorDefinition;
  readonly command: string;
  readonly baseArgs: ReadonlyArray<string>;
  readonly target: string;
  readonly isDirectory: boolean;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly position?: DesktopOpenLocalPathInput["position"];
  readonly projectRoot?: string;
}

function resolveEditorArgs(input: ResolveEditorArgsInput): ReadonlyArray<string> {
  const { editor, target, isDirectory, position, projectRoot } = input;

  switch (editor.launchStyle) {
    case "direct-path": {
      if (position?.line === undefined || /:\d+(?=:|$)/.test(target)) {
        return [target];
      }

      return [formatPositionedTarget(target, position)];
    }

    case "goto": {
      if (isDirectory) {
        return ["--new-window", target];
      }

      if (position?.line === undefined) {
        return [target];
      }

      // VS Code splits every numeric colon segment, including ones inside the filename.
      if (
        target.split(":").some((segment) => segment.length > 0 && !Number.isNaN(Number(segment)))
      ) {
        return [target];
      }

      return ["--goto", formatPositionedTarget(target, position)];
    }

    case "line-column": {
      if (position?.line === undefined) {
        return [target];
      }

      return [
        ...(projectRoot === undefined ? [] : [projectRoot]),
        "--line",
        String(position.line),
        ...(position.column === undefined
          ? []
          : ["--column", String(Math.max(0, position.column - 1))]),
        target,
      ];
    }
  }
}

export function buildLocalEditorLaunchCommand(
  input: BuildLocalEditorLaunchCommandInput,
): LocalLaunchBuildResult {
  const editorArgsInput: Types.Mutable<ResolveEditorArgsInput> = {
    editor: input.editor,
    target: input.target,
    isDirectory: input.isDirectory,
  };

  if (input.position !== undefined) editorArgsInput.position = input.position;

  if (input.projectRoot !== undefined) editorArgsInput.projectRoot = input.projectRoot;

  const args = [...input.baseArgs, ...resolveEditorArgs(editorArgsInput)];

  if (input.platform === "win32" && isWindowsBatchShim(input.command)) {
    if (
      WINDOWS_SHIM_UNSAFE_ARG_PATTERN.test(input.command) ||
      args.some((arg) => WINDOWS_SHIM_UNSAFE_ARG_PATTERN.test(arg))
    ) {
      return { ok: false, reason: "unsafe-windows-shim-arg" };
    }

    return {
      ok: true,
      spec: {
        command: resolveWindowsComSpec(input.env),
        // Leading `call` keeps cmd.exe from stripping quotes around both the shim path and final arg.
        args: ["/d", "/c", "call", input.command, ...args],
        shell: false,
      },
    };
  }

  return {
    ok: true,
    spec: {
      command: input.command,
      args,
      shell: false,
    },
  };
}

function linuxTerminalWorkingDirArgs(binaryName: string, directory: string): ReadonlyArray<string> {
  switch (binaryName) {
    case "ghostty":
    case "gnome-terminal":
    case "xfce4-terminal":
    case "tilix":
    case "foot":
      return [`--working-directory=${directory}`];
    case "kitty":
      return ["--directory", directory];
    case "alacritty":
      return ["--working-directory", directory];
    case "wezterm":
      return ["start", "--cwd", directory];
    case "konsole":
      return ["--workdir", directory];
    default:
      return [];
  }
}

export function buildLocalTerminalLaunchCommand(input: {
  readonly platform: NodeJS.Platform;
  readonly directory: string;
  readonly resolvedTerminal: string | null;
  readonly env: NodeJS.ProcessEnv;
}): LocalLaunchBuildResult {
  if (input.platform === "darwin") {
    return {
      ok: true,
      spec: {
        command: "/usr/bin/open",
        args: ["-a", "Terminal", input.directory],
        cwd: input.directory,
        shell: false,
      },
    };
  }

  if (input.platform === "win32") {
    const terminal = input.resolvedTerminal;

    if (terminal !== null && basenameOfCommand(terminal) === "wt.exe") {
      return {
        ok: true,
        spec: {
          command: terminal,
          args: ["-d", input.directory],
          cwd: input.directory,
          shell: false,
        },
      };
    }

    const comSpec = resolveWindowsComSpec(input.env);
    const shellExecutable = terminal ?? comSpec;

    if (
      WINDOWS_SHIM_UNSAFE_ARG_PATTERN.test(input.directory) ||
      WINDOWS_SHIM_UNSAFE_ARG_PATTERN.test(shellExecutable)
    ) {
      return { ok: false, reason: "unsafe-windows-shim-arg" };
    }

    return {
      ok: true,
      spec: {
        command: comSpec,
        args: ["/d", "/c", "start", "", "/d", input.directory, shellExecutable],
        cwd: input.directory,
        shell: false,
      },
    };
  }

  if (input.resolvedTerminal === null) {
    return { ok: false, reason: "terminal-not-found" };
  }

  return {
    ok: true,
    spec: {
      command: input.resolvedTerminal,
      args: linuxTerminalWorkingDirArgs(basenameOfCommand(input.resolvedTerminal), input.directory),
      cwd: input.directory,
      shell: false,
    },
  };
}

const PROFILE_PLACEHOLDER_PATTERN = /\{(path|dir)\}/gu;

export interface BuildLocalProfileLaunchCommandInput {
  readonly profile: CustomOpenProfile;
  readonly resolvedCommand: string;
  readonly targetPath: string;
  readonly targetDirectory: string;
  readonly platform: NodeJS.Platform;
}

export function buildLocalProfileLaunchCommand(
  input: BuildLocalProfileLaunchCommandInput,
): LocalLaunchBuildResult {
  // Custom profiles never fall back to cmd.exe /c so remote filenames cannot execute shell syntax.
  if (input.platform === "win32" && isWindowsBatchShim(input.resolvedCommand)) {
    return { ok: false, reason: "windows-batch-shim-unsupported" };
  }

  const args = input.profile.args.map((arg) =>
    arg.replace(PROFILE_PLACEHOLDER_PATTERN, (_match, token: string) =>
      token === "path" ? input.targetPath : input.targetDirectory,
    ),
  );

  return {
    ok: true,
    spec: {
      command: input.resolvedCommand,
      args,
      cwd: input.targetDirectory,
      shell: false,
    },
  };
}

function expandHome(rawPath: string, homeDirectory: string): string {
  if (rawPath === "~") return homeDirectory;

  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return `${homeDirectory}${rawPath.slice(1)}`;
  }

  return rawPath;
}

function isAbsoluteForPlatform(targetPath: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return /^[a-zA-Z]:[\\/]/u.test(targetPath) || /^\\\\[^\\]+[\\/][^\\]+/u.test(targetPath);
  }

  return targetPath.startsWith("/");
}

// Internal path validation helper covered by its calling DesktopLocalLauncher operation span.
const resolveValidatedLocalPath = Effect.fnUntraced(function* (rawPath: string) {
  const trimmed = rawPath.trim();

  if (trimmed.length === 0) {
    return yield* new DesktopLocalLauncherInvalidPathError({ reason: "empty" });
  }

  if (trimmed.includes("\0")) {
    return yield* new DesktopLocalLauncherInvalidPathError({ reason: "control-char" });
  }

  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const expanded = expandHome(trimmed, home);

  if (!isAbsoluteForPlatform(expanded, platform)) {
    return yield* new DesktopLocalLauncherInvalidPathError({ reason: "not-absolute" });
  }

  return expanded;
});

export class DesktopLocalLauncher extends Context.Service<
  DesktopLocalLauncher,
  {
    readonly probeEditors: Effect.Effect<ReadonlyArray<EditorId>>;
    readonly openPath: (
      input: DesktopOpenLocalPathInput,
    ) => Effect.Effect<void, DesktopLocalLauncherError>;
    readonly openProfile: (
      input: DesktopOpenLocalProfileInput,
    ) => Effect.Effect<void, DesktopLocalLauncherError>;
    readonly copyPath: (
      targetPath: string,
    ) => Effect.Effect<void, DesktopLocalLauncherInvalidPathError>;
    readonly openInTerminal: (
      input: DesktopOpenLocalTerminalInput,
    ) => Effect.Effect<void, DesktopLocalLauncherError>;
  }
>()("@t3tools/desktop/shell/DesktopLocalLauncher") {}

const make = Effect.gen(function* () {
  const electronShell = yield* ElectronShell.ElectronShell;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // Internal detached-spawn helper covered by its calling openPath/openProfile/openInTerminal span.
  const spawnDetached = Effect.fnUntraced(function* (
    spec: LocalSpawnSpec,
    targetKind: "editor" | "terminal" | "profile",
    options?: { readonly editor?: EditorId; readonly profileId?: CustomOpenProfileId },
  ) {
    // Inherited ELECTRON_RUN_AS_NODE makes Electron-based editors exit immediately as Node.
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = yield* HostProcess.Environment;

    const spawnOptions: Types.Mutable<ChildProcess.CommandOptions> = {
      detached: true,
      shell: false,
      env,
      extendEnv: false,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    };

    if (spec.cwd !== undefined) spawnOptions.cwd = spec.cwd;

    const command = ChildProcess.make(spec.command, spec.args, spawnOptions);

    yield* spawner.spawn(command).pipe(
      Effect.flatMap((handle) => handle.unref),
      Effect.asVoid,
      Effect.scoped,
      Effect.mapError((cause) => {
        if (options?.editor !== undefined) {
          return new DesktopLocalLauncherSpawnError({
            targetKind,
            editor: options.editor,
            cause,
          });
        }

        if (options?.profileId !== undefined) {
          return new DesktopLocalLauncherSpawnError({
            targetKind,
            profileId: options.profileId,
            cause,
          });
        }

        return new DesktopLocalLauncherSpawnError({ targetKind, cause });
      }),
    );
  });

  const provideFsAndPath = <A, E, R>(
    effect: Effect.Effect<
      A,
      E,
      R | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const probeEditors = Effect.fn("DesktopLocalLauncher.probeEditors")(function* () {
    yield* shellEnvironment.awaitDiscovery;
    const env = yield* HostProcess.Environment;

    const results = yield* Effect.forEach(
      EDITORS,
      (editor) =>
        editor.commands === null
          ? Effect.succeed(editor.id === "file-manager")
          : provideFsAndPath(resolveEditorCommand(editor, env)).pipe(Effect.map(Option.isSome)),
      { concurrency: EDITOR_PROBE_CONCURRENCY },
    );

    return EDITORS.filter((_, index) => results[index]).map((editor) => editor.id);
  });

  const openPath = Effect.fn("DesktopLocalLauncher.openPath")(function* (
    input: DesktopOpenLocalPathInput,
  ) {
    const target = yield* resolveValidatedLocalPath(input.path);
    const editorDef = EDITORS.find((candidate) => candidate.id === input.editor);

    if (!editorDef) {
      return yield* new DesktopLocalLauncherUnsupportedEditorError({ editor: input.editor });
    }

    if (editorDef.id === "file-manager") {
      const exists = yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));

      if (!exists) {
        return yield* new DesktopLocalLauncherTargetMissingError({ targetKind: "file-manager" });
      }

      if (input.reveal === true) {
        yield* electronShell.showItemInFolder(target);

        return;
      }

      const openError = yield* electronShell.openPath(target);

      if (openError.length > 0) {
        return yield* new DesktopLocalLauncherSpawnError({
          targetKind: "file-manager",
          editor: "file-manager",
          cause: openError,
        });
      }

      return;
    }

    if (editorDef.commands === null) {
      return yield* new DesktopLocalLauncherUnsupportedEditorError({ editor: input.editor });
    }

    yield* shellEnvironment.awaitDiscovery;
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;
    const resolved = yield* provideFsAndPath(resolveEditorCommand(editorDef, env));

    if (Option.isNone(resolved)) {
      return yield* new DesktopLocalLauncherCommandNotFoundError({
        targetKind: "editor",
        editor: editorDef.id,
      });
    }

    const { command: resolvedName, baseArgs } = resolved.value;

    const command =
      platform === "win32"
        ? ((yield* provideFsAndPath(resolveCommandPath(resolvedName, { env }))) ?? resolvedName)
        : resolvedName;

    const isDirectory =
      editorDef.launchStyle === "goto" &&
      (yield* fileSystem.stat(target).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ));

    const projectRoot =
      input.projectRoot === undefined
        ? undefined
        : yield* resolveValidatedLocalPath(input.projectRoot);

    const launchInput: Types.Mutable<BuildLocalEditorLaunchCommandInput> = {
      editor: editorDef,
      command,
      baseArgs,
      target,
      isDirectory,
      platform,
      env,
    };

    if (input.position !== undefined) launchInput.position = input.position;

    if (projectRoot !== undefined) launchInput.projectRoot = projectRoot;

    const built = buildLocalEditorLaunchCommand(launchInput);

    if (!built.ok) {
      return yield* new DesktopLocalLauncherUnsupportedTargetError({
        targetKind: "editor",
        editor: editorDef.id,
      });
    }

    yield* spawnDetached(built.spec, "editor", { editor: editorDef.id });
  });

  const openProfile = Effect.fn("DesktopLocalLauncher.openProfile")(function* (
    input: DesktopOpenLocalProfileInput,
  ) {
    const target = yield* resolveValidatedLocalPath(input.path);

    const persisted = yield* clientSettings.get.pipe(
      Effect.mapError(
        (cause) =>
          new DesktopLocalLauncherSpawnError({
            targetKind: "profile",
            profileId: input.profileId,
            cause,
          }),
      ),
    );

    const profile = Option.isSome(persisted)
      ? findCustomOpenProfile(persisted.value.customOpenProfiles, input.profileId)
      : undefined;

    if (profile === undefined) {
      return yield* new DesktopLocalLauncherProfileNotFoundError({ profileId: input.profileId });
    }

    const stat = yield* fileSystem
      .stat(target)
      .pipe(
        Effect.mapError(
          () => new DesktopLocalLauncherTargetMissingError({ targetKind: "profile" }),
        ),
      );

    const targetDirectory = stat.type === "Directory" ? target : path.dirname(target);
    yield* shellEnvironment.awaitDiscovery;
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    const candidateCommand = expandHome(profile.command, home);
    const resolvedCommand = yield* provideFsAndPath(resolveCommandPath(candidateCommand, { env }));

    if (resolvedCommand === null) {
      return yield* new DesktopLocalLauncherCommandNotFoundError({
        targetKind: "profile",
        profileId: profile.id,
      });
    }

    const built = buildLocalProfileLaunchCommand({
      profile,
      resolvedCommand,
      targetPath: target,
      targetDirectory,
      platform,
    });

    if (!built.ok) {
      return yield* new DesktopLocalLauncherUnsupportedTargetError({
        targetKind: "profile",
        profileId: profile.id,
      });
    }

    yield* spawnDetached(built.spec, "profile", { profileId: profile.id });
  });

  const copyPath = Effect.fn("DesktopLocalLauncher.copyPath")(function* (rawPath: string) {
    const target = yield* resolveValidatedLocalPath(rawPath);
    yield* electronShell.copyText(target);
  });

  const openInTerminal = Effect.fn("DesktopLocalLauncher.openInTerminal")(function* (
    input: DesktopOpenLocalTerminalInput,
  ) {
    const target = yield* resolveValidatedLocalPath(input.path);

    const stat = yield* fileSystem
      .stat(target)
      .pipe(
        Effect.mapError(
          () => new DesktopLocalLauncherTargetMissingError({ targetKind: "terminal" }),
        ),
      );

    const directory = stat.type === "Directory" ? target : path.dirname(target);
    yield* shellEnvironment.awaitDiscovery;
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;

    let resolvedTerminal: string | null = null;

    if (platform === "linux") {
      const configured = env.TERMINAL?.trim();

      const candidates =
        configured && configured.length > 0
          ? [configured, ...LINUX_TERMINAL_CANDIDATES]
          : LINUX_TERMINAL_CANDIDATES;

      for (const candidate of candidates) {
        const found = yield* provideFsAndPath(resolveCommandPath(candidate, { env }));

        if (found !== null) {
          resolvedTerminal = found;
          break;
        }
      }
    } else if (platform === "win32") {
      for (const candidate of WINDOWS_TERMINAL_CANDIDATES) {
        const found = yield* provideFsAndPath(resolveCommandPath(candidate, { env }));

        if (found !== null) {
          resolvedTerminal = found;
          break;
        }
      }
    }

    const built = buildLocalTerminalLaunchCommand({
      platform,
      directory,
      resolvedTerminal,
      env,
    });

    if (!built.ok) {
      return yield* built.reason === "terminal-not-found"
        ? new DesktopLocalLauncherCommandNotFoundError({ targetKind: "terminal" })
        : new DesktopLocalLauncherUnsupportedTargetError({ targetKind: "terminal" });
    }

    yield* spawnDetached(built.spec, "terminal");
  });

  return DesktopLocalLauncher.of({
    probeEditors: probeEditors(),
    openPath,
    openProfile,
    copyPath,
    openInTerminal,
  });
});

export const layer = Layer.effect(DesktopLocalLauncher, make);
