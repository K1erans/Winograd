import {
  type CustomOpenProfile,
  CustomOpenProfileId,
  findCustomOpenProfile,
} from "@t3tools/contracts/customOpenProfile";
import { EDITORS, EditorId } from "@t3tools/contracts/editor";
import type * as C from "@t3tools/contracts/ipc";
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
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopShellEnvironment from "./DesktopShellEnvironment.ts";

// cmd.exe reparses arguments after /c even with shell:false; reject control chars, quotes, and cmd metacharacters.
const WINDOWS_SHIM_UNSAFE = /[\u0000-\u001f\u007f"&|<>^%!()@]/;

const LINUX_TERMS =
  "x-terminal-emulator,ghostty,kitty,alacritty,wezterm,gnome-terminal,konsole,xfce4-terminal,tilix,foot,xterm".split(
    ",",
  );

const WIN_TERMS = ["wt.exe", "pwsh.exe", "powershell.exe"] as const;
const { optional: Opt, Literals: Lit } = Schema;
const KIND3 = Lit(["editor", "terminal", "profile"]);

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
  { reason: Lit(["empty", "not-absolute", "control-char"]) },
) {
  override get message() {
    return {
      empty: "Local path must not be empty.",
      "not-absolute": "Local path must be an absolute path.",
      "control-char": "Local path contains invalid control characters.",
    }[this.reason];
  }
}

export class DesktopLocalLauncherTargetMissingError extends Schema.TaggedError<DesktopLocalLauncherTargetMissingError>()(
  "DesktopLocalLauncherTargetMissingError",
  {
    targetKind: Lit(["file-manager", "terminal", "profile"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.targetKind === "terminal"
      ? "Cannot open terminal because the local path does not exist."
      : "No local file or folder exists at the requested path.";
  }
}

export class DesktopLocalLauncherCommandNotFoundError extends Schema.TaggedError<DesktopLocalLauncherCommandNotFoundError>()(
  "DesktopLocalLauncherCommandNotFoundError",
  { targetKind: KIND3, editor: Opt(EditorId), profileId: Opt(CustomOpenProfileId) },
) {
  override get message() {
    if (this.targetKind === "terminal")
      return "No supported local terminal emulator was found on PATH.";

    return this.targetKind === "profile"
      ? `Executable for custom profile${this.profileId ? ` '${this.profileId}'` : ""} was not found on PATH.`
      : `Editor${this.editor ? ` '${this.editor}'` : ""} was not found on PATH.`;
  }
}

export class DesktopLocalLauncherProfileNotFoundError extends Schema.TaggedError<DesktopLocalLauncherProfileNotFoundError>()(
  "DesktopLocalLauncherProfileNotFoundError",
  { profileId: CustomOpenProfileId },
) {
  override get message() {
    return `Custom terminal or editor profile '${this.profileId}' was not found in local Desktop settings.`;
  }
}

export class DesktopLocalLauncherUnsupportedEditorError extends Schema.TaggedError<DesktopLocalLauncherUnsupportedEditorError>()(
  "DesktopLocalLauncherUnsupportedEditorError",
  { editor: EditorId },
) {
  override get message() {
    return `Unsupported local editor: ${this.editor}`;
  }
}

export class DesktopLocalLauncherUnsupportedTargetError extends Schema.TaggedError<DesktopLocalLauncherUnsupportedTargetError>()(
  "DesktopLocalLauncherUnsupportedTargetError",
  { targetKind: KIND3, editor: Opt(EditorId), profileId: Opt(CustomOpenProfileId) },
) {
  override get message() {
    return this.targetKind === "profile"
      ? "Custom profiles cannot launch Windows .cmd or .bat scripts without a shell; configure a direct executable instead."
      : `Cannot launch local ${this.targetKind} for a path containing unsafe shell characters.`;
  }
}

export class DesktopLocalLauncherSpawnError extends Schema.TaggedError<DesktopLocalLauncherSpawnError>()(
  "DesktopLocalLauncherSpawnError",
  {
    targetKind: Lit(["editor", "file-manager", "terminal", "profile"]),
    editor: Opt(EditorId),
    profileId: Opt(CustomOpenProfileId),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to launch local ${this.targetKind}${this.profileId ? ` '${this.profileId}'` : this.editor ? ` '${this.editor}'` : ""}.`;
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

const winComSpec = (env: NodeJS.ProcessEnv) =>
  env.ComSpec?.trim() ||
  env.COMSPEC?.trim() ||
  `${env.SYSTEMROOT?.trim() || env.windir?.trim() || String.raw`C:\Windows`}\\System32\\cmd.exe`;

const cmdBase = (cmd: string) => (cmd.split(/[\\/]/u).at(-1) ?? cmd).toLowerCase();
const isWinBatch = (cmd: string) => /\.(cmd|bat)$/i.test(cmd);

const okSpec = (
  command: string,
  args: ReadonlyArray<string>,
  cwd?: string,
): LocalLaunchBuildResult => ({
  ok: true,
  spec: cwd !== undefined ? { command, args, cwd, shell: false } : { command, args, shell: false },
});

const fmtPos = (t: string, p: C.DesktopOpenLocalPathInput["position"]) =>
  p?.line === undefined
    ? t
    : p.column === undefined
      ? `${t}:${p.line}`
      : `${t}:${p.line}:${p.column}`;

export interface BuildLocalEditorLaunchCommandInput {
  readonly editor: (typeof EDITORS)[number];
  readonly command: string;
  readonly baseArgs: ReadonlyArray<string>;
  readonly target: string;
  readonly isDirectory: boolean;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly position?: C.DesktopOpenLocalPathInput["position"] | undefined;
  readonly projectRoot?: string | undefined;
}

export function buildLocalEditorLaunchCommand(
  i: BuildLocalEditorLaunchCommandInput,
): LocalLaunchBuildResult {
  const { editor, target, isDirectory, position: pos, projectRoot } = i;
  let edArgs: ReadonlyArray<string> = [target];

  if (editor.launchStyle === "direct-path") {
    if (pos?.line !== undefined && !/:\d+(?=:|$)/.test(target)) edArgs = [fmtPos(target, pos)];
  } else if (editor.launchStyle === "goto") {
    if (isDirectory) edArgs = ["--new-window", target];
    else if (
      pos?.line !== undefined &&
      !target.split(":").some((s) => s.length > 0 && !Number.isNaN(Number(s)))
    )
      edArgs = ["--goto", fmtPos(target, pos)];
  } else if (pos?.line !== undefined)
    edArgs = [
      ...(projectRoot ? [projectRoot] : []),
      "--line",
      String(pos.line),
      ...(pos.column !== undefined ? ["--column", String(Math.max(0, pos.column - 1))] : []),
      target,
    ];
  const args = [...i.baseArgs, ...edArgs];

  if (i.platform === "win32" && isWinBatch(i.command))
    return WINDOWS_SHIM_UNSAFE.test(i.command) || args.some((a) => WINDOWS_SHIM_UNSAFE.test(a))
      ? { ok: false, reason: "unsafe-windows-shim-arg" }
      : // Leading `call` keeps cmd.exe from stripping quotes around both the shim path and final arg.
        okSpec(winComSpec(i.env), ["/d", "/c", "call", i.command, ...args]);

  return okSpec(i.command, args);
}

const LINUX_TERM_ARGS = new Map<string, (d: string) => ReadonlyArray<string>>([
  ["kitty", (d) => ["--directory", d]],
  ["alacritty", (d) => ["--working-directory", d]],
  ["wezterm", (d) => ["start", "--cwd", d]],
  ["konsole", (d) => ["--workdir", d]],
  ..."ghostty,gnome-terminal,xfce4-terminal,tilix,foot"
    .split(",")
    .map((t): [string, (d: string) => ReadonlyArray<string>] => [
      t,
      (d) => [`--working-directory=${d}`],
    ]),
]);

export function buildLocalTerminalLaunchCommand(i: {
  readonly platform: NodeJS.Platform;
  readonly directory: string;
  readonly resolvedTerminal: string | null;
  readonly env: NodeJS.ProcessEnv;
}): LocalLaunchBuildResult {
  if (i.platform === "darwin")
    return okSpec("/usr/bin/open", ["-a", "Terminal", i.directory], i.directory);
  else if (i.platform === "win32") {
    // Windows Terminal splits subcommands on unescaped `;`.
    if (i.resolvedTerminal && cmdBase(i.resolvedTerminal) === "wt.exe")
      return okSpec(i.resolvedTerminal, ["-d", i.directory.replace(/;/g, "\\;")], i.directory);
    const [comSpec, exe] = [winComSpec(i.env), i.resolvedTerminal ?? winComSpec(i.env)];

    return WINDOWS_SHIM_UNSAFE.test(i.directory) || WINDOWS_SHIM_UNSAFE.test(exe)
      ? { ok: false, reason: "unsafe-windows-shim-arg" }
      : okSpec(comSpec, ["/d", "/c", "start", "", "/d", i.directory, exe], i.directory);
  }

  return i.resolvedTerminal
    ? okSpec(
        i.resolvedTerminal,
        LINUX_TERM_ARGS.get(cmdBase(i.resolvedTerminal))?.(i.directory) ?? [],
        i.directory,
      )
    : { ok: false, reason: "terminal-not-found" };
}

export const buildLocalProfileLaunchCommand = (i: {
  readonly profile: CustomOpenProfile;
  readonly resolvedCommand: string;
  readonly targetPath: string;
  readonly targetDirectory: string;
  readonly platform: NodeJS.Platform;
}): LocalLaunchBuildResult =>
  i.platform === "win32" && isWinBatch(i.resolvedCommand)
    ? { ok: false, reason: "windows-batch-shim-unsupported" }
    : okSpec(
        i.resolvedCommand,
        i.profile.args.map((a) =>
          a.replace(/\{(path|dir)\}/gu, (_m, k: string) =>
            k === "path" ? i.targetPath : i.targetDirectory,
          ),
        ),
        i.targetDirectory,
      );

const expandHome = (raw: string, home: string) =>
  raw === "~"
    ? home
    : raw.startsWith("~/") || raw.startsWith("~\\")
      ? `${home}${raw.slice(1)}`
      : raw;

const resolveValidatedLocalPath = Effect.fnUntraced(function* (rawPath: string) {
  const trimmed = rawPath.trim();

  if (!trimmed) return yield* new DesktopLocalLauncherInvalidPathError({ reason: "empty" });
  else if (trimmed.includes("\0"))
    return yield* new DesktopLocalLauncherInvalidPathError({ reason: "control-char" });
  const [plat, home] = [yield* HostProcess.Platform, yield* HostProcess.HomeDirectory];
  const exp = expandHome(trimmed, home);

  return (
    plat === "win32" ? /^[a-zA-Z]:[\\/]|^\\\\[^\\]+[\\/][^\\]+/u.test(exp) : exp.startsWith("/")
  )
    ? exp
    : yield* new DesktopLocalLauncherInvalidPathError({ reason: "not-absolute" });
});

export class DesktopLocalLauncher extends Context.Service<
  DesktopLocalLauncher,
  {
    readonly probeEditors: Effect.Effect<ReadonlyArray<EditorId>>;
    readonly openPath: (
      i: C.DesktopOpenLocalPathInput,
    ) => Effect.Effect<void, DesktopLocalLauncherError>;
    readonly openProfile: (
      i: C.DesktopOpenLocalProfileInput,
    ) => Effect.Effect<void, DesktopLocalLauncherError>;
    readonly copyPath: (p: string) => Effect.Effect<void, DesktopLocalLauncherInvalidPathError>;
    readonly openInTerminal: (
      i: C.DesktopOpenLocalTerminalInput,
    ) => Effect.Effect<void, DesktopLocalLauncherError>;
  }
>()("@t3tools/desktop/shell/DesktopLocalLauncher") {}

const make = Effect.gen(function* () {
  const [shell, shellEnv, settings] = [
    yield* ElectronShell.ElectronShell,
    yield* DesktopShellEnvironment.DesktopShellEnvironment,
    yield* DesktopClientSettings.DesktopClientSettings,
  ];

  const [fs, path, spawner] = [
    yield* FileSystem.FileSystem,
    yield* Path.Path,
    yield* ChildProcessSpawner.ChildProcessSpawner,
  ];

  const svcCtx = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const provide = <A, E, R>(
    e: Effect.Effect<
      A,
      E,
      R | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >,
  ) => Effect.provide(e, svcCtx);

  const loadEnv = Effect.gen(function* () {
    yield* shellEnv.awaitDiscovery;

    return [yield* HostProcess.Platform, yield* HostProcess.Environment] as const;
  });

  const resolveDir = (target: string, targetKind: "terminal" | "profile") =>
    fs.stat(target).pipe(
      Effect.map((s) => (s.type === "Directory" ? target : path.dirname(target))),
      Effect.mapError((cause) => new DesktopLocalLauncherTargetMissingError({ targetKind, cause })),
    );

  const spawnBuilt = Effect.fnUntraced(function* (
    built: LocalLaunchBuildResult,
    targetKind: "editor" | "terminal" | "profile",
    meta?: { readonly editor?: EditorId; readonly profileId?: CustomOpenProfileId },
  ) {
    if (!built.ok)
      return yield* built.reason === "terminal-not-found"
        ? new DesktopLocalLauncherCommandNotFoundError({ targetKind, ...meta })
        : new DesktopLocalLauncherUnsupportedTargetError({ targetKind, ...meta });
    // Inherited ELECTRON_RUN_AS_NODE makes Electron-based editors exit immediately as Node.
    const { ELECTRON_RUN_AS_NODE: _r, ...env } = yield* HostProcess.Environment;

    const opts: ChildProcess.CommandOptions = {
      detached: true,
      shell: false,
      env,
      extendEnv: false,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ...(built.spec.cwd !== undefined && { cwd: built.spec.cwd }),
    };

    yield* spawner.spawn(ChildProcess.make(built.spec.command, built.spec.args, opts)).pipe(
      Effect.flatMap((h) => h.unref),
      Effect.asVoid,
      Effect.scoped,
      Effect.mapError(
        (cause) => new DesktopLocalLauncherSpawnError({ targetKind, ...meta, cause }),
      ),
    );
  });

  return DesktopLocalLauncher.of({
    probeEditors: Effect.gen(function* () {
      const [, env] = yield* loadEnv;

      const res = yield* Effect.forEach(
        EDITORS,
        (ed) =>
          ed.commands === null
            ? Effect.succeed(ed.id === "file-manager")
            : provide(resolveEditorCommand(ed, env)).pipe(Effect.map(Option.isSome)),
        { concurrency: 8 },
      );

      return EDITORS.flatMap((e, i) => (res[i] ? [e.id] : []));
    }).pipe(Effect.withSpan("DesktopLocalLauncher.probeEditors")),
    openPath: Effect.fn("DesktopLocalLauncher.openPath")(function* (i) {
      const target = yield* resolveValidatedLocalPath(i.path);
      const editor = EDITORS.find((e) => e.id === i.editor);

      if (!editor)
        return yield* new DesktopLocalLauncherUnsupportedEditorError({ editor: i.editor });
      else if (editor.id === "file-manager") {
        if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))))
          return yield* new DesktopLocalLauncherTargetMissingError({ targetKind: "file-manager" });
        else if (i.reveal) return yield* shell.showItemInFolder(target);
        const err = yield* shell.openPath(target);

        if (err)
          return yield* new DesktopLocalLauncherSpawnError({
            targetKind: "file-manager",
            editor: "file-manager",
            cause: err,
          });

        return;
      } else if (editor.commands === null)
        return yield* new DesktopLocalLauncherUnsupportedEditorError({ editor: i.editor });
      const [platform, env] = yield* loadEnv;
      const resolved = yield* provide(resolveEditorCommand(editor, env));

      if (Option.isNone(resolved))
        return yield* new DesktopLocalLauncherCommandNotFoundError({
          targetKind: "editor",
          editor: editor.id,
        });
      const { command: name, baseArgs } = resolved.value;

      const command =
        platform === "win32" ? ((yield* provide(resolveCommandPath(name, { env }))) ?? name) : name;

      const isDirectory =
        editor.launchStyle === "goto" &&
        (yield* fs.stat(target).pipe(
          Effect.map((s) => s.type === "Directory"),
          Effect.orElseSucceed(() => false),
        ));

      const projectRoot = i.projectRoot
        ? yield* resolveValidatedLocalPath(i.projectRoot)
        : undefined;

      yield* spawnBuilt(
        buildLocalEditorLaunchCommand({
          editor,
          command,
          baseArgs,
          target,
          isDirectory,
          platform,
          env,
          position: i.position,
          projectRoot,
        }),
        "editor",
        { editor: editor.id },
      );
    }),
    openProfile: Effect.fn("DesktopLocalLauncher.openProfile")(function* (i) {
      const target = yield* resolveValidatedLocalPath(i.path);

      const persisted = yield* settings.get.pipe(
        Effect.mapError(
          (cause) =>
            new DesktopLocalLauncherSpawnError({
              targetKind: "profile",
              profileId: i.profileId,
              cause,
            }),
        ),
      );

      const profile = Option.isSome(persisted)
        ? findCustomOpenProfile(persisted.value.customOpenProfiles, i.profileId)
        : undefined;

      if (!profile)
        return yield* new DesktopLocalLauncherProfileNotFoundError({ profileId: i.profileId });
      const targetDirectory = yield* resolveDir(target, "profile");
      const [[platform, env], home] = [yield* loadEnv, yield* HostProcess.HomeDirectory];

      const resolvedCommand = yield* provide(
        resolveCommandPath(expandHome(profile.command, home), { env }),
      );

      if (!resolvedCommand)
        return yield* new DesktopLocalLauncherCommandNotFoundError({
          targetKind: "profile",
          profileId: profile.id,
        });
      yield* spawnBuilt(
        buildLocalProfileLaunchCommand({
          profile,
          resolvedCommand,
          targetPath: target,
          targetDirectory,
          platform,
        }),
        "profile",
        { profileId: profile.id },
      );
    }),
    copyPath: Effect.fn("DesktopLocalLauncher.copyPath")(function* (raw) {
      yield* shell.copyText(yield* resolveValidatedLocalPath(raw));
    }),
    openInTerminal: Effect.fn("DesktopLocalLauncher.openInTerminal")(function* (i) {
      const directory = yield* resolveDir(yield* resolveValidatedLocalPath(i.path), "terminal");
      const [platform, env] = yield* loadEnv;
      let resolvedTerminal: string | null = null;

      if (platform === "linux" || platform === "win32") {
        const cfg = platform === "linux" ? env.TERMINAL?.trim() : undefined;

        for (const c of platform === "win32"
          ? WIN_TERMS
          : cfg
            ? [cfg, ...LINUX_TERMS]
            : LINUX_TERMS) {
          const found = yield* provide(resolveCommandPath(c, { env }));

          if (found) {
            resolvedTerminal = found;
            break;
          }
        }
      }

      yield* spawnBuilt(
        buildLocalTerminalLaunchCommand({ platform, directory, resolvedTerminal, env }),
        "terminal",
      );
    }),
  });
});

export const layer = Layer.effect(DesktopLocalLauncher, make);
