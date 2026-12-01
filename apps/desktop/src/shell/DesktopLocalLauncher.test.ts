import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_CLIENT_SETTINGS, EDITORS, type CustomOpenProfile } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopShellEnvironment from "./DesktopShellEnvironment.ts";
import * as DesktopLocalLauncher from "./DesktopLocalLauncher.ts";

const editorDef = (id: (typeof EDITORS)[number]["id"]) => {
  const editor = EDITORS.find((candidate) => candidate.id === id);

  if (!editor) throw new Error(`Missing editor definition for ${id}`);

  return editor;
};

describe("buildLocalEditorLaunchCommand", () => {
  it("constructs cross-OS editor arguments with shell: false", () => {
    // macOS goto editor: directory gets --new-window, Cursor keeps --classic baseArgs
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalEditorLaunchCommand({
        editor: editorDef("cursor"),
        command: "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
        baseArgs: ["--classic"],
        target: "/Users/me/Library/Caches/Winograd/m/env/repo",
        isDirectory: true,
        platform: "darwin",
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
          args: ["--classic", "--new-window", "/Users/me/Library/Caches/Winograd/m/env/repo"],
          shell: false,
        },
      },
    );

    // Linux goto editor: file with line & column gets --goto path:line:col
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalEditorLaunchCommand({
        editor: editorDef("vscode"),
        command: "/usr/bin/code",
        baseArgs: [],
        target: "/home/me/.cache/winograd/f/src/app.ts",
        isDirectory: false,
        platform: "linux",
        env: {},
        position: { line: 42, column: 7 },
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/code",
          args: ["--goto", "/home/me/.cache/winograd/f/src/app.ts:42:7"],
          shell: false,
        },
      },
    );

    // Linux direct-path editor (Zed): appends :line:col directly unless path has numeric colon
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalEditorLaunchCommand({
        editor: editorDef("zed"),
        command: "/usr/bin/zeditor",
        baseArgs: [],
        target: "/home/me/repo/main.rs",
        isDirectory: false,
        platform: "linux",
        env: {},
        position: { line: 10, column: 3 },
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/zeditor",
          args: ["/home/me/repo/main.rs:10:3"],
          shell: false,
        },
      },
    );

    // JetBrains line-column editor: prepends projectRoot and converts 1-based column to 0-based
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalEditorLaunchCommand({
        editor: editorDef("webstorm"),
        command: "/usr/local/bin/webstorm",
        baseArgs: [],
        target: "/home/me/repo/src/index.ts",
        isDirectory: false,
        platform: "linux",
        env: {},
        projectRoot: "/home/me/repo",
        position: { line: 15, column: 4 },
      }),
      {
        ok: true,
        spec: {
          command: "/usr/local/bin/webstorm",
          args: ["/home/me/repo", "--line", "15", "--column", "3", "/home/me/repo/src/index.ts"],
          shell: false,
        },
      },
    );

    // Windows .exe binary spawns directly with shell: false
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalEditorLaunchCommand({
        editor: editorDef("zed"),
        command: String.raw`C:\Users\me\AppData\Local\Programs\Zed\bin\zed.exe`,
        baseArgs: [],
        target: String.raw`C:\Users\me\AppData\Local\Winograd\m\repo`,
        isDirectory: true,
        platform: "win32",
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: String.raw`C:\Users\me\AppData\Local\Programs\Zed\bin\zed.exe`,
          args: [String.raw`C:\Users\me\AppData\Local\Winograd\m\repo`],
          shell: false,
        },
      },
    );

    // Windows .cmd shim runs via ComSpec /d /c call with shell: false
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalEditorLaunchCommand({
        editor: editorDef("vscode"),
        command: String.raw`C:\Users\me\AppData\Local\Programs\Microsoft VS Code\bin\code.cmd`,
        baseArgs: [],
        target: String.raw`C:\Users\me\AppData\Local\Winograd\m\my repo`,
        isDirectory: true,
        platform: "win32",
        env: { ComSpec: String.raw`C:\Windows\System32\cmd.exe` },
      }),
      {
        ok: true,
        spec: {
          command: String.raw`C:\Windows\System32\cmd.exe`,
          args: [
            "/d",
            "/c",
            "call",
            String.raw`C:\Users\me\AppData\Local\Programs\Microsoft VS Code\bin\code.cmd`,
            "--new-window",
            String.raw`C:\Users\me\AppData\Local\Winograd\m\my repo`,
          ],
          shell: false,
        },
      },
    );
  });

  it("rejects Windows .cmd shim launches with control characters or double quotes", () => {
    for (const badTarget of [
      'C:\\repo\\file.ts" & calc.exe & "',
      "C:\\repo\\file.ts\r\ncalc.exe",
      "C:\\repo\\file.ts\ncalc.exe",
    ]) {
      assert.deepStrictEqual(
        DesktopLocalLauncher.buildLocalEditorLaunchCommand({
          editor: editorDef("vscode"),
          command: String.raw`C:\Program Files\Microsoft VS Code\bin\code.cmd`,
          baseArgs: [],
          target: badTarget,
          isDirectory: false,
          platform: "win32",
          env: {},
        }),
        { ok: false, reason: "unsafe-windows-shim-arg" },
      );
    }
  });
});

describe("buildLocalTerminalLaunchCommand", () => {
  it("constructs macOS, Linux, and Windows terminal launch specs with shell: false", () => {
    // macOS Terminal.app
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "darwin",
        directory: "/Users/me/my project",
        resolvedTerminal: null,
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/open",
          args: ["-a", "Terminal", "/Users/me/my project"],
          cwd: "/Users/me/my project",
          shell: false,
        },
      },
    );

    // Linux known emulators
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "linux",
        directory: "/home/me/repo",
        resolvedTerminal: "/usr/bin/ghostty",
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/ghostty",
          args: ["--working-directory=/home/me/repo"],
          cwd: "/home/me/repo",
          shell: false,
        },
      },
    );

    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "linux",
        directory: "/home/me/repo",
        resolvedTerminal: "/usr/bin/kitty",
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/kitty",
          args: ["--directory", "/home/me/repo"],
          cwd: "/home/me/repo",
          shell: false,
        },
      },
    );

    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "linux",
        directory: "/home/me/repo",
        resolvedTerminal: "/usr/bin/wezterm",
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/wezterm",
          args: ["start", "--cwd", "/home/me/repo"],
          cwd: "/home/me/repo",
          shell: false,
        },
      },
    );

    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "linux",
        directory: "/home/me/repo",
        resolvedTerminal: "/usr/bin/konsole",
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/konsole",
          args: ["--workdir", "/home/me/repo"],
          cwd: "/home/me/repo",
          shell: false,
        },
      },
    );

    // Linux missing terminal
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "linux",
        directory: "/home/me/repo",
        resolvedTerminal: null,
        env: {},
      }),
      { ok: false, reason: "terminal-not-found" },
    );

    // Windows Terminal (wt.exe)
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "win32",
        directory: String.raw`C:\Users\me\repo`,
        resolvedTerminal: String.raw`C:\Users\me\AppData\Local\Microsoft\WindowsApps\wt.exe`,
        env: {},
      }),
      {
        ok: true,
        spec: {
          command: String.raw`C:\Users\me\AppData\Local\Microsoft\WindowsApps\wt.exe`,
          args: ["-d", String.raw`C:\Users\me\repo`],
          cwd: String.raw`C:\Users\me\repo`,
          shell: false,
        },
      },
    );

    // Windows fallback to PowerShell via ComSpec start /d with shell: false
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalTerminalLaunchCommand({
        platform: "win32",
        directory: String.raw`C:\Users\me\repo`,
        resolvedTerminal: String.raw`C:\Program Files\PowerShell\7\pwsh.exe`,
        env: { ComSpec: String.raw`C:\Windows\System32\cmd.exe` },
      }),
      {
        ok: true,
        spec: {
          command: String.raw`C:\Windows\System32\cmd.exe`,
          args: [
            "/d",
            "/c",
            "start",
            "",
            "/d",
            String.raw`C:\Users\me\repo`,
            String.raw`C:\Program Files\PowerShell\7\pwsh.exe`,
          ],
          cwd: String.raw`C:\Users\me\repo`,
          shell: false,
        },
      },
    );
  });
});

describe("buildLocalProfileLaunchCommand", () => {
  it("substitutes {path} and {dir} as literal argv tokens with shell: false and preserves shell metacharacters", () => {
    const profile: CustomOpenProfile = {
      id: "emacs",
      name: "Emacs",
      command: "ghostty",
      args: ["--working-directory={dir}", "-e", "emacs", "-nw", "{path}"],
    };

    const maliciousPath = '/tmp/mirror/my repo/foo$(evil)`id`;rm -rf \'/"bar".ts';
    const targetDir = "/tmp/mirror/my repo";

    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalProfileLaunchCommand({
        profile,
        resolvedCommand: "/usr/bin/ghostty",
        targetPath: maliciousPath,
        targetDirectory: targetDir,
        platform: "linux",
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/ghostty",
          args: ["--working-directory=/tmp/mirror/my repo", "-e", "emacs", "-nw", maliciousPath],
          cwd: targetDir,
          shell: false,
        },
      },
    );

    // Single-pass substitution must never re-expand {dir} or {path} inside an untrusted filename.
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalProfileLaunchCommand({
        profile,
        resolvedCommand: "/usr/bin/ghostty",
        targetPath: "/tmp/mirror/{dir}/file-{path}.ts",
        targetDirectory: "/tmp/mirror/{dir}",
        platform: "linux",
      }),
      {
        ok: true,
        spec: {
          command: "/usr/bin/ghostty",
          args: [
            "--working-directory=/tmp/mirror/{dir}",
            "-e",
            "emacs",
            "-nw",
            "/tmp/mirror/{dir}/file-{path}.ts",
          ],
          cwd: "/tmp/mirror/{dir}",
          shell: false,
        },
      },
    );

    // Windows .exe spawns directly with shell: false; .cmd/.bat shims are rejected instead of invoking cmd.exe /c.
    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalProfileLaunchCommand({
        profile: {
          id: "nvim",
          name: "Neovim",
          command: "wt.exe",
          args: ["-d", "{dir}", "nvim", "{path}"],
        },
        resolvedCommand: String.raw`C:\Users\me\AppData\Local\Microsoft\WindowsApps\wt.exe`,
        targetPath: String.raw`C:\Users\me\repo\foo$(evil).ts`,
        targetDirectory: String.raw`C:\Users\me\repo`,
        platform: "win32",
      }),
      {
        ok: true,
        spec: {
          command: String.raw`C:\Users\me\AppData\Local\Microsoft\WindowsApps\wt.exe`,
          args: [
            "-d",
            String.raw`C:\Users\me\repo`,
            "nvim",
            String.raw`C:\Users\me\repo\foo$(evil).ts`,
          ],
          cwd: String.raw`C:\Users\me\repo`,
          shell: false,
        },
      },
    );

    assert.deepStrictEqual(
      DesktopLocalLauncher.buildLocalProfileLaunchCommand({
        profile: {
          id: "shim",
          name: "Shim",
          command: "editor.cmd",
          args: ["{path}"],
        },
        resolvedCommand: String.raw`C:\Tools\editor.cmd`,
        targetPath: String.raw`C:\Users\me\repo\a&calc.ts`,
        targetDirectory: String.raw`C:\Users\me\repo`,
        platform: "win32",
      }),
      {
        ok: false,
        reason: "windows-batch-shim-unsupported",
      },
    );
  });
});

describe("DesktopLocalLauncher service", () => {
  const makeTestHarness = (
    options: {
      readonly platform?: NodeJS.Platform;
      readonly env?: NodeJS.ProcessEnv;
      readonly homeDirectory?: string;
      readonly onAwaitDiscovery?: () => void;
      readonly openPathResult?: string;
      readonly customOpenProfiles?: ReadonlyArray<CustomOpenProfile>;
    } = {},
  ) => {
    const spawned: Array<ChildProcess.StandardCommand> = [];
    const openPathMock = vi.fn(() => Effect.succeed(options.openPathResult ?? ""));
    const showItemInFolderMock = vi.fn(() => Effect.void);
    const copyTextMock = vi.fn(() => Effect.void);

    const fakeSpawner = ChildProcessSpawner.make((command) => {
      if (Predicate.isTagged(command, "StandardCommand")) {
        spawned.push(command);
      }

      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(42),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    });

    const shellLayer = Layer.succeed(ElectronShell.ElectronShell, {
      openExternal: () => Effect.succeed(true),
      openPath: openPathMock,
      showItemInFolder: showItemInFolderMock,
      openSystemSettings: () => Effect.succeed(false),
      copyText: copyTextMock,
    });

    const shellEnvLayer = Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
      installIntoProcess: Effect.succeed(true),
      awaitDiscovery: Effect.sync(() => {
        options.onAwaitDiscovery?.();

        return true;
      }),
      awaitUserShellDiscovery: Effect.succeed(true),
      discoveryFinished: Effect.succeed(true),
      updates: Stream.empty,
    });

    const clientSettingsLayer = DesktopClientSettings.layerTest(
      options.customOpenProfiles === undefined
        ? Option.none()
        : Option.some({
            ...DEFAULT_CLIENT_SETTINGS,
            customOpenProfiles: [...options.customOpenProfiles],
          }),
    );

    const baseLayer = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
      shellLayer,
      shellEnvLayer,
      clientSettingsLayer,
      Layer.succeed(HostProcess.Platform, options.platform ?? "linux"),
      Layer.succeed(HostProcess.Environment, options.env ?? {}),
      Layer.succeed(HostProcess.HomeDirectory, options.homeDirectory ?? "/home/tester"),
    );

    const layer = DesktopLocalLauncher.layer.pipe(Layer.provideMerge(baseLayer));

    return { layer, spawned, openPathMock, showItemInFolderMock, copyTextMock };
  };

  it.effect("probes editors after awaiting DesktopShellEnvironment login PATH discovery", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-launcher-probe-" });
      const binDir = path.join(root, "bin");
      yield* fs.makeDirectory(binDir, { recursive: true });
      const codeBin = path.join(binDir, "code");
      yield* fs.writeFileString(codeBin, "#!/bin/sh\n");
      yield* fs.chmod(codeBin, 0o755);

      let awaitedDiscovery = false;
      const env: NodeJS.ProcessEnv = { HOME: root, PATH: "" };

      const { layer } = makeTestHarness({
        platform: "linux",
        env,
        homeDirectory: root,
        onAwaitDiscovery: () => {
          awaitedDiscovery = true;
          env.PATH = binDir;
        },
      });

      const editors = yield* Effect.gen(function* () {
        const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

        return yield* launcher.probeEditors;
      }).pipe(Effect.provide(layer));

      assert.isTrue(awaitedDiscovery);
      assert.include(editors, "vscode");
      assert.include(editors, "file-manager");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("opens editors with shell: false and strips ELECTRON_RUN_AS_NODE", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-launcher-open-" });
      const binDir = path.join(root, "bin");
      const repoDir = path.join(root, "repo");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(repoDir, { recursive: true });
      const codeBin = path.join(binDir, "code");
      yield* fs.writeFileString(codeBin, "#!/bin/sh\n");
      yield* fs.chmod(codeBin, 0o755);

      const { layer, spawned } = makeTestHarness({
        platform: "linux",
        env: { HOME: root, PATH: binDir, ELECTRON_RUN_AS_NODE: "1" },
        homeDirectory: root,
      });

      yield* Effect.gen(function* () {
        const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;
        yield* launcher.openPath({ path: repoDir, editor: "vscode" });
      }).pipe(Effect.provide(layer));

      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0]!.command, "code");
      assert.deepStrictEqual(spawned[0]!.args, ["--new-window", repoDir]);
      assert.strictEqual(spawned[0]!.options.shell, false);
      assert.isUndefined(spawned[0]!.options.env?.ELECTRON_RUN_AS_NODE);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses ElectronShell for file-manager open/reveal and copyPath", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-launcher-fm-" });
      const file = path.join(root, "notes.md");
      yield* fs.writeFileString(file, "hello");

      const { layer, openPathMock, showItemInFolderMock, copyTextMock } = makeTestHarness({
        platform: "linux",
        homeDirectory: root,
      });

      yield* Effect.gen(function* () {
        const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;
        yield* launcher.openPath({ path: root, editor: "file-manager" });
        yield* launcher.openPath({ path: file, editor: "file-manager", reveal: true });
        yield* launcher.copyPath(file);
      }).pipe(Effect.provide(layer));

      assert.deepStrictEqual(openPathMock.mock.calls, [[root]]);
      assert.deepStrictEqual(showItemInFolderMock.mock.calls, [[file]]);
      assert.deepStrictEqual(copyTextMock.mock.calls, [[file]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("opens local terminal at directory directly or at parent directory for files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-launcher-term-" });
      const binDir = path.join(root, "bin");
      const subDir = path.join(root, "project");
      const file = path.join(subDir, "index.ts");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(subDir, { recursive: true });
      yield* fs.writeFileString(file, "export {};\n");
      const ghosttyBin = path.join(binDir, "ghostty");
      yield* fs.writeFileString(ghosttyBin, "#!/bin/sh\n");
      yield* fs.chmod(ghosttyBin, 0o755);

      const { layer, spawned } = makeTestHarness({
        platform: "linux",
        env: { HOME: root, PATH: binDir },
        homeDirectory: root,
      });

      yield* Effect.gen(function* () {
        const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;
        yield* launcher.openInTerminal({ path: subDir });
        yield* launcher.openInTerminal({ path: file });
      }).pipe(Effect.provide(layer));

      assert.strictEqual(spawned.length, 2);
      assert.deepStrictEqual(spawned[0]!.args, [`--working-directory=${subDir}`]);
      assert.deepStrictEqual(spawned[1]!.args, [`--working-directory=${subDir}`]);
      assert.strictEqual(spawned[0]!.options.shell, false);
      assert.strictEqual(spawned[1]!.options.shell, false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects relative paths and missing targets cleanly", () =>
    Effect.gen(function* () {
      const { layer } = makeTestHarness({ platform: "linux" });

      const [relativeExit, missingExit] = yield* Effect.gen(function* () {
        const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

        return [
          yield* Effect.exit(launcher.openPath({ path: "relative/file.ts", editor: "vscode" })),
          yield* Effect.exit(
            launcher.openPath({ path: "/nonexistent/path/for/winograd", editor: "file-manager" }),
          ),
        ] as const;
      }).pipe(Effect.provide(layer));

      assert.isTrue(Exit.isFailure(relativeExit));
      assert.isTrue(Exit.isFailure(missingExit));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves custom profiles strictly from local DesktopClientSettings and launches with shell: false",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-launcher-profile-" });
        const binDir = path.join(root, "bin");
        const repoDir = path.join(root, "repo");
        const trickyFile = path.join(repoDir, "foo$(evil);rm -rf.ts");
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* fs.writeFileString(trickyFile, "export {};\n");
        const ghosttyBin = path.join(binDir, "ghostty");
        yield* fs.writeFileString(ghosttyBin, "#!/bin/sh\n");
        yield* fs.chmod(ghosttyBin, 0o755);

        const { layer, spawned } = makeTestHarness({
          platform: "linux",
          env: { HOME: root, PATH: binDir, ELECTRON_RUN_AS_NODE: "1" },
          homeDirectory: root,
          customOpenProfiles: [
            {
              id: "emacs",
              name: "Emacs",
              command: "ghostty",
              args: ["--working-directory={dir}", "-e", "emacs", "-nw", "{path}"],
            },
          ],
        });

        yield* Effect.gen(function* () {
          const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;
          yield* launcher.openProfile({ path: trickyFile, profileId: "emacs", isFile: true });
          yield* launcher.openProfile({ path: repoDir, profileId: "emacs", isFile: false });
        }).pipe(Effect.provide(layer));

        assert.strictEqual(spawned.length, 2);
        assert.strictEqual(spawned[0]!.command, ghosttyBin);
        assert.deepStrictEqual(spawned[0]!.args, [
          `--working-directory=${repoDir}`,
          "-e",
          "emacs",
          "-nw",
          trickyFile,
        ]);
        assert.strictEqual(spawned[0]!.options.cwd, repoDir);
        assert.strictEqual(spawned[0]!.options.shell, false);
        assert.isUndefined(spawned[0]!.options.env?.ELECTRON_RUN_AS_NODE);

        assert.deepStrictEqual(spawned[1]!.args, [
          `--working-directory=${repoDir}`,
          "-e",
          "emacs",
          "-nw",
          repoDir,
        ]);
        assert.strictEqual(spawned[1]!.options.cwd, repoDir);
        assert.strictEqual(spawned[1]!.options.shell, false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects unknown profile ids and missing profile commands cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-launcher-profile-err-" });
      const repoDir = path.join(root, "repo");
      yield* fs.makeDirectory(repoDir, { recursive: true });

      const { layer } = makeTestHarness({
        platform: "linux",
        env: { HOME: root, PATH: "" },
        homeDirectory: root,
        customOpenProfiles: [
          {
            id: "missing-bin",
            name: "Missing Binary",
            command: "definitely-not-installed-binary",
            args: ["{path}"],
          },
        ],
      });

      const [unknownProfileExit, missingCmdExit] = yield* Effect.gen(function* () {
        const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

        return [
          yield* Effect.exit(launcher.openProfile({ path: repoDir, profileId: "does-not-exist" })),
          yield* Effect.exit(launcher.openProfile({ path: repoDir, profileId: "missing-bin" })),
        ] as const;
      }).pipe(Effect.provide(layer));

      assert.isTrue(Exit.isFailure(unknownProfileExit));
      assert.isTrue(Exit.isFailure(missingCmdExit));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
