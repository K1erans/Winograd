// Deterministic 10k-file (or --quick 1k-file) monorepo + git worktree fixture for
// Local Mirror performance benchmarks.
// @effect-diagnostics nodeBuiltinImport:off -- Uses node:fs/promises and node:path for fast bulk fixture generation.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { run } from "../../scenarios/shell.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface LocalMirrorFixture {
  readonly rootDir: string;
  readonly primaryRoot: string;
  readonly worktreeRoot: string;
  readonly tertiaryWorktreeRoot: string;
  readonly baseCommitSha: string;
  readonly worktreeCommitSha: string;
  readonly tertiaryCommitSha: string;
  readonly totalFiles: number;
  readonly waveCounts: readonly [number, number, number, number];
  readonly sampleSingleFile: string;
  readonly liveEditFile: string;
}

const WRITE_CONCURRENCY = 64;

function buildSourceFile(pkgIdx: number, modIdx: number, fileIdx: number): string {
  const name = `Service_${pkgIdx}_${modIdx}_${fileIdx}`;
  const dep = `../mod-${String(modIdx).padStart(2, "0")}/file-${String(Math.max(0, fileIdx - 1)).padStart(3, "0")}.ts`;

  return [
    `// Package ${pkgIdx}, module ${modIdx}, file ${fileIdx}`,
    `export interface ${name}Config {`,
    `  readonly namespace: string;`,
    `  readonly moduleId: number;`,
    `  readonly fileId: number;`,
    `  readonly retryLimit: number;`,
    `  readonly batchSize: number;`,
    `  readonly referencePath: string;`,
    `}`,
    ``,
    `export interface ${name}State {`,
    `  readonly revision: number;`,
    `  readonly processed: number;`,
    `  readonly checksum: string;`,
    `  readonly tags: readonly string[];`,
    `}`,
    ``,
    `export const default${name}Config: ${name}Config = {`,
    `  namespace: "pkg-${String(pkgIdx).padStart(2, "0")}",`,
    `  moduleId: ${modIdx},`,
    `  fileId: ${fileIdx},`,
    `  retryLimit: ${(fileIdx % 5) + 1},`,
    `  batchSize: ${32 + (fileIdx % 64)},`,
    `  referencePath: "${dep}",`,
    `};`,
    ``,
    `export function evaluate${name}(`,
    `  input: readonly number[],`,
    `  config: ${name}Config = default${name}Config,`,
    `): ${name}State {`,
    `  let total = config.moduleId * 31 + config.fileId;`,
    `  for (let index = 0; index < input.length; index += 1) {`,
    `    total = (total * 33 + (input[index] ?? 0) + config.batchSize) % 1_000_003;`,
    `  }`,
    `  return {`,
    `    revision: config.retryLimit + input.length,`,
    `    processed: input.length,`,
    `    checksum: \`${name.toLowerCase()}-\${total.toString(16)}\`,`,
    `    tags: [config.namespace, \`mod-\${config.moduleId}\`, \`file-\${config.fileId}\`],`,
    `  };`,
    `}`,
    ``,
    `export function summarize${name}(state: ${name}State): string {`,
    `  return \`\${state.checksum}:rev=\${state.revision}:count=\${state.processed}:tags=\${state.tags.join(",")}\`;`,
    `}`,
    ``,
  ].join("\n");
}

function buildTestFile(pkgIdx: number, modIdx: number, fileIdx: number): string {
  const name = `Service_${pkgIdx}_${modIdx}_${fileIdx}`;

  return [
    `import { evaluate${name}, summarize${name} } from "./file-${String(fileIdx).padStart(3, "0")}.ts";`,
    ``,
    `export const fixtureInput_${pkgIdx}_${modIdx}_${fileIdx} = [${pkgIdx}, ${modIdx}, ${fileIdx}, 42] as const;`,
    `export function verify_${pkgIdx}_${modIdx}_${fileIdx}(): string {`,
    `  const state = evaluate${name}(fixtureInput_${pkgIdx}_${modIdx}_${fileIdx});`,
    `  return summarize${name}(state);`,
    `}`,
    ``,
  ].join("\n");
}

function buildBinaryAsset(index: number): Uint8Array {
  const bytes = new Uint8Array(512);
  let seed = (index + 1) * 2_654_435_761;

  for (let i = 0; i < bytes.length; i += 1) {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    bytes[i] = seed & 0xff;
  }

  return bytes;
}

async function writeBatch(
  rootDir: string,
  entries: ReadonlyArray<{ readonly relativePath: string; readonly content: string | Uint8Array }>,
): Promise<void> {
  const dirSet = new Set<string>();

  for (const entry of entries) {
    const dir = NodePath.dirname(NodePath.join(rootDir, entry.relativePath));
    dirSet.add(dir);
  }

  await Promise.all([...dirSet].map((dir) => NodeFSP.mkdir(dir, { recursive: true })));

  let cursor = 0;

  const workers = Array.from({ length: Math.min(WRITE_CONCURRENCY, entries.length) }, async () => {
    while (cursor < entries.length) {
      const index = cursor;
      cursor += 1;
      const entry = entries[index];

      if (entry === undefined) break;
      const target = NodePath.join(rootDir, entry.relativePath);
      await NodeFSP.writeFile(target, entry.content);
    }
  });

  await Promise.all(workers);
}

/**
 * Generates a deterministic monorepo fixture with `totalFiles` files distributed across the 4
 * Local Mirror priority waves (Wave 0 configs, Wave 1 prod source, Wave 2 tests/lockfiles, Wave 3
 * binary assets), initializes git on `main`, and creates two worktrees for dict-delta and 3-mirror
 * steady-state testing.
 */
export const createLocalMirrorFixture = Effect.fn("localMirrorMetrics.createFixture")(function* (
  rootDir: string,
  totalFiles: number,
) {
  const primaryRoot = NodePath.join(rootDir, "monorepo");
  const worktreeRoot = NodePath.join(rootDir, "monorepo-wt-delta");
  const tertiaryWorktreeRoot = NodePath.join(rootDir, "monorepo-wt-third");

  const packageCount = 10;

  const wave0Entries: Array<{ readonly relativePath: string; readonly content: string }> = [
    {
      relativePath: "package.json",
      content: encodeJson({
        name: "@bench/local-mirror-monorepo",
        private: true,
        workspaces: ["packages/*"],
      }),
    },
    {
      relativePath: "tsconfig.json",
      content: encodeJson({ compilerOptions: { strict: true, target: "ESNext" } }),
    },
    {
      relativePath: "README.md",
      content: "# Local Mirror Benchmark Monorepo\n\nDeterministic monorepo fixture.\n",
    },
    {
      relativePath: ".editorconfig",
      content: "root = true\n\n[*]\nindent_style = space\nindent_size = 2\n",
    },
    {
      relativePath: "vite.config.ts",
      content: "export default { build: { target: 'esnext' } };\n",
    },
  ];

  for (let pkg = 0; pkg < packageCount; pkg += 1) {
    const pkgSlug = `pkg-${String(pkg).padStart(2, "0")}`;
    wave0Entries.push({
      relativePath: `packages/${pkgSlug}/package.json`,
      content: encodeJson({ name: `@bench/${pkgSlug}`, version: "1.0.0" }),
    });
  }

  const remaining = Math.max(20, totalFiles - wave0Entries.length);
  const wave1Target = Math.max(10, Math.round(remaining * 0.6));
  const wave2Target = Math.max(5, Math.round(remaining * 0.3));
  const wave3Target = Math.max(1, remaining - wave1Target - wave2Target);

  const entries: Array<{ readonly relativePath: string; readonly content: string | Uint8Array }> = [
    ...wave0Entries,
  ];

  const wave1Paths: string[] = [];

  for (let i = 0; i < wave1Target; i += 1) {
    const pkgIdx = i % packageCount;
    const modIdx = Math.floor(i / packageCount) % 10;
    const fileIdx = Math.floor(i / (packageCount * 10));
    const relativePath = `packages/pkg-${String(pkgIdx).padStart(2, "0")}/src/mod-${String(modIdx).padStart(2, "0")}/file-${String(fileIdx).padStart(3, "0")}.ts`;
    wave1Paths.push(relativePath);
    entries.push({ relativePath, content: buildSourceFile(pkgIdx, modIdx, fileIdx) });
  }

  // Wave 2: lockfile + test files.
  entries.push({
    relativePath: "pnpm-lock.yaml",
    content: [
      "lockfileVersion: '9.0'",
      "importers:",
      ...Array.from(
        { length: packageCount },
        (_, pkg) => `  packages/pkg-${String(pkg).padStart(2, "0")}: {}`,
      ),
      "",
    ].join("\n"),
  });

  for (let i = 0; i < wave2Target - 1; i += 1) {
    const pkgIdx = i % packageCount;
    const modIdx = Math.floor(i / packageCount) % 10;
    const fileIdx = Math.floor(i / (packageCount * 10));
    const relativePath = `packages/pkg-${String(pkgIdx).padStart(2, "0")}/src/mod-${String(modIdx).padStart(2, "0")}/file-${String(fileIdx).padStart(3, "0")}.test.ts`;
    entries.push({ relativePath, content: buildTestFile(pkgIdx, modIdx, fileIdx) });
  }

  for (let i = 0; i < wave3Target; i += 1) {
    const bucket = String(i % 20).padStart(2, "0");
    const relativePath = `assets/bucket-${bucket}/asset-${String(i).padStart(4, "0")}.bin`;
    entries.push({ relativePath, content: buildBinaryAsset(i) });
  }

  yield* Effect.promise(() => writeBatch(primaryRoot, entries));

  const gitEnv = {
    GIT_AUTHOR_NAME: "Bench",
    GIT_AUTHOR_EMAIL: "bench@t3.codes",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Bench",
    GIT_COMMITTER_EMAIL: "bench@t3.codes",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };

  yield* run("git", ["init", "-q", "-b", "main"], { cwd: primaryRoot, env: gitEnv });
  yield* run("git", ["add", "-A"], { cwd: primaryRoot, env: gitEnv });
  yield* run("git", ["commit", "-qm", "initial monorepo fixture"], {
    cwd: primaryRoot,
    env: gitEnv,
  });

  const baseCommitSha = (yield* run("git", ["rev-parse", "HEAD"], {
    cwd: primaryRoot,
  })).stdout.trim();

  // Worktree 1: 20 edited Wave-1 files + 3 added + 2 deleted for Zstd dict-delta benchmarking.
  yield* run("git", ["worktree", "add", "-q", "-b", "feat/bench-delta", worktreeRoot, "main"], {
    cwd: primaryRoot,
    env: gitEnv,
  });

  const modifiedCount = Math.min(20, wave1Paths.length - 2);

  yield* Effect.promise(async () => {
    for (let i = 0; i < modifiedCount; i += 1) {
      const rel = wave1Paths[i]!;
      const abs = NodePath.join(worktreeRoot, rel);
      const original = await NodeFSP.readFile(abs, "utf8");
      await NodeFSP.writeFile(
        abs,
        `${original}\nexport const worktreePatch_${i} = "delta-revision-${i}";\n`,
        "utf8",
      );
    }

    for (let i = 0; i < 3; i += 1) {
      const addedAbs = NodePath.join(worktreeRoot, `packages/pkg-00/src/mod-00/added-${i}.ts`);
      await NodeFSP.writeFile(addedAbs, `export const addedWorktreeModule_${i} = ${i};\n`, "utf8");
    }

    const deleteTargets = wave1Paths.slice(-2);

    for (const rel of deleteTargets) {
      await NodeFSP.rm(NodePath.join(worktreeRoot, rel), { force: true });
    }
  });

  yield* run("git", ["add", "-A"], { cwd: worktreeRoot, env: gitEnv });
  yield* run("git", ["commit", "-qm", "worktree delta edits"], {
    cwd: worktreeRoot,
    env: gitEnv,
  });

  const worktreeCommitSha = (yield* run("git", ["rev-parse", "HEAD"], {
    cwd: worktreeRoot,
  })).stdout.trim();

  // Worktree 2: third active workspace for 3-mirror worker RSS & idle CPU measurement.
  yield* run(
    "git",
    ["worktree", "add", "-q", "-b", "feat/bench-third", tertiaryWorktreeRoot, "main"],
    {
      cwd: primaryRoot,
      env: gitEnv,
    },
  );

  yield* Effect.promise(async () => {
    for (let i = 0; i < Math.min(5, wave1Paths.length); i += 1) {
      const rel = wave1Paths[i]!;
      const abs = NodePath.join(tertiaryWorktreeRoot, rel);
      const original = await NodeFSP.readFile(abs, "utf8");
      await NodeFSP.writeFile(abs, `${original}\nexport const thirdBranch_${i} = true;\n`, "utf8");
    }
  });

  yield* run("git", ["add", "-A"], { cwd: tertiaryWorktreeRoot, env: gitEnv });
  yield* run("git", ["commit", "-qm", "third worktree edits"], {
    cwd: tertiaryWorktreeRoot,
    env: gitEnv,
  });

  const tertiaryCommitSha = (yield* run("git", ["rev-parse", "HEAD"], {
    cwd: tertiaryWorktreeRoot,
  })).stdout.trim();

  const fixture: LocalMirrorFixture = {
    rootDir,
    primaryRoot,
    worktreeRoot,
    tertiaryWorktreeRoot,
    baseCommitSha,
    worktreeCommitSha,
    tertiaryCommitSha,
    totalFiles: entries.length,
    waveCounts: [wave0Entries.length, wave1Target, wave2Target, wave3Target],
    sampleSingleFile: wave1Paths[0] ?? "README.md",
    liveEditFile: wave1Paths[1] ?? "README.md",
  };

  return fixture;
});
