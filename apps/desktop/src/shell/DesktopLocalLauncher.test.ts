import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EDITORS } from "@t3tools/contracts/editor";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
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
import * as L from "./DesktopLocalLauncher.ts";

const ok = (command: string, args: readonly string[], cwd?: string): L.LocalLaunchBuildResult => ({
  ok: true,
  spec: cwd ? { command, args, cwd, shell: false } : { command, args, shell: false },
});

const ed = (
  id: (typeof EDITORS)[number]["id"],
  command: string,
  target: string,
  isDirectory: boolean,
  platform: NodeJS.Platform,
  extra?: Partial<L.BuildLocalEditorLaunchCommandInput>,
) =>
  L.buildLocalEditorLaunchCommand({
    editor: EDITORS.find((c) => c.id === id)!,
    command,
    baseArgs: [],
    target,
    isDirectory,
    platform,
    env: {},
    ...extra,
  });

const term = (
  platform: NodeJS.Platform,
  directory: string,
  resolvedTerminal: string | null,
  env: NodeJS.ProcessEnv = {},
) => L.buildLocalTerminalLaunchCommand({ platform, directory, resolvedTerminal, env });

const UNSAFE = { ok: false, reason: "unsafe-windows-shim-arg" } as const;
const NO_TERM = { ok: false, reason: "terminal-not-found" } as const;

const BAD_WIN = [
  'f" & calc & "',
  "f\r\ncalc",
  "a&calc",
  "a^b",
  "%PATH%",
  "a|calc",
  "!ENV!",
  "(sub)",
].map((s) => `C:\\r\\${s}`);

const FAKE_HANDLE = ChildProcessSpawner.makeHandle({
  pid: ChildProcessSpawner.ProcessId(42),
  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
  exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
  isRunning: Effect.succeed(false),
  kill: () => Effect.void,
  stdin: Sink.drain,
  stdout: Stream.empty,
  stderr: Stream.empty,
  all: Stream.empty,
  getInputFd: () => Sink.drain,
  getOutputFd: () => Stream.empty,
  unref: Effect.succeed(Effect.void),
});

describe("DesktopLocalLauncher", () => {
  it("builds cross-OS specs and rejects Windows cmd/wt/batch injection (Audit 1 H3)", () => {
    const winEnv = { ComSpec: "C:\\cmd.exe" };

    const cases: Array<[L.LocalLaunchBuildResult, L.LocalLaunchBuildResult]> = [
      [
        ed("vscode", "/bin/code", "/h/a.ts", false, "linux", { position: { line: 42, column: 7 } }),
        ok("/bin/code", ["--goto", "/h/a.ts:42:7"]),
      ],
      [
        ed("webstorm", "/bin/ws", "/h/r/a.ts", false, "linux", {
          projectRoot: "/h/r",
          position: { line: 15, column: 4 },
        }),
        ok("/bin/ws", ["/h/r", "--line", "15", "--column", "3", "/h/r/a.ts"]),
      ],
      [
        ed("vscode", "C:\\VS\\code.cmd", "C:\\W\\my repo", true, "win32", { env: winEnv }),
        ok("C:\\cmd.exe", [
          "/d",
          "/c",
          "call",
          "C:\\VS\\code.cmd",
          "--new-window",
          "C:\\W\\my repo",
        ]),
      ],
      [term("darwin", "/u/p", null), ok("/usr/bin/open", ["-a", "Terminal", "/u/p"], "/u/p")],
      [
        term("linux", "/h/r", "/bin/ghostty"),
        ok("/bin/ghostty", ["--working-directory=/h/r"], "/h/r"),
      ],
      [term("linux", "/h/r", null), NO_TERM],
      [
        term("win32", "C:\\u\\a;calc", "C:\\wt.exe"),
        ok("C:\\wt.exe", ["-d", "C:\\u\\a\\;calc"], "C:\\u\\a;calc"),
      ],
      [
        term("win32", "C:\\r", "C:\\pwsh.exe", winEnv),
        ok("C:\\cmd.exe", ["/d", "/c", "start", "", "/d", "C:\\r", "C:\\pwsh.exe"], "C:\\r"),
      ],
    ];

    for (const [got, exp] of cases) assert.deepStrictEqual(got, exp);

    for (const bad of BAD_WIN) {
      assert.deepStrictEqual(ed("vscode", "C:\\VS\\code.cmd", bad, false, "win32"), UNSAFE);
      assert.deepStrictEqual(term("win32", bad, "C:\\pwsh.exe", winEnv), UNSAFE);
    }

    assert.deepStrictEqual(
      L.buildLocalProfileLaunchCommand({
        profile: { id: "e", name: "E", command: "e.cmd", args: ["--dir={dir}", "{path}"] },
        resolvedCommand: "C:\\e.cmd",
        targetPath: "C:\\r\\a&calc",
        targetDirectory: "C:\\r",
        platform: "win32",
      }),
      { ok: false, reason: "windows-batch-shim-unsupported" },
    );
  });

  it.effect(
    "probes editors, spawns with shell:false & stripped ELECTRON_RUN_AS_NODE, and validates paths",
    () =>
      Effect.gen(function* () {
        const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ll-" });
        const [binDir, repoDir] = [path.join(root, "bin"), path.join(root, "repo")];
        const file = path.join(repoDir, "foo$(evil);rm.ts");
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* fs.writeFileString(file, "export {};\n");

        for (const b of ["code", "ghostty"]) {
          yield* fs.writeFileString(path.join(binDir, b), "#!/bin/sh\n");
          yield* fs.chmod(path.join(binDir, b), 0o755);
        }

        const spawned: ChildProcess.StandardCommand[] = [];

        const [openPath, showItemInFolder, copyText] = [
          vi.fn(() => Effect.succeed("")),
          vi.fn(() => Effect.void),
          vi.fn(() => Effect.void),
        ];

        const env: NodeJS.ProcessEnv = { HOME: root, PATH: "", ELECTRON_RUN_AS_NODE: "1" };

        const customOpenProfiles = [
          {
            id: "emacs",
            name: "E",
            command: "ghostty",
            args: ["--working-directory={dir}", "{path}"],
          },
        ];

        const spawner = ChildProcessSpawner.make(
          (cmd) => (
            Predicate.isTagged(cmd, "StandardCommand") && spawned.push(cmd),
            Effect.succeed(FAKE_HANDLE)
          ),
        );

        const layer = L.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Layer.mock(ElectronShell.ElectronShell, { openPath, showItemInFolder, copyText }),
              Layer.mock(DesktopShellEnvironment.DesktopShellEnvironment, {
                awaitDiscovery: Effect.sync(() => ((env.PATH = binDir), true)),
              }),
              DesktopClientSettings.layerTest(
                Option.some({ ...DEFAULT_CLIENT_SETTINGS, customOpenProfiles }),
              ),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Environment, env),
              Layer.succeed(HostProcess.HomeDirectory, root),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const svc = yield* L.DesktopLocalLauncher;
          assert.isTrue((yield* svc.probeEditors).includes("vscode"));
          yield* svc.openPath({ path: repoDir, editor: "vscode" });
          yield* svc.openPath({ path: file, editor: "file-manager", reveal: true });
          yield* svc.copyPath(file);
          yield* svc.openInTerminal({ path: file });
          yield* svc.openProfile({ path: file, profileId: "emacs", isFile: true });
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(svc.openPath({ path: "rel/a.ts", editor: "vscode" })),
            ),
          );
        }).pipe(Effect.provide(layer));
        assert.strictEqual(spawned.length, 3);
        assert.strictEqual(spawned[0]!.options.shell, false);
        assert.isUndefined(spawned[0]!.options.env?.ELECTRON_RUN_AS_NODE);
        assert.deepStrictEqual(
          [showItemInFolder.mock.calls, copyText.mock.calls],
          [[[file]], [[file]]],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
