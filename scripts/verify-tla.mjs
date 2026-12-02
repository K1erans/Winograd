import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const TLA_DIR = NodePath.join(REPO_ROOT, "specs", "tla");
const TLA2TOOLS_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const DEFAULT_CACHE_JAR = NodePath.join(NodeOS.homedir(), ".cache", "tla2tools", "tla2tools.jar");

const MODELS = [
  "ThreeWaySyncAndConflict",
  "PackCacheAndHydration",
  "StandbyPoolAndEviction",
  "NativeHelperLifecycle",
];

async function ensureTla2ToolsJar() {
  const envJar = process.env.TLA2TOOLS_JAR;

  if (envJar) {
    if (!NodeFS.existsSync(envJar)) {
      throw new Error(`TLA2TOOLS_JAR points to missing file: ${envJar}`);
    }

    return envJar;
  }

  if (NodeFS.existsSync(DEFAULT_CACHE_JAR) && NodeFS.statSync(DEFAULT_CACHE_JAR).size > 0) {
    return DEFAULT_CACHE_JAR;
  }

  NodeFS.mkdirSync(NodePath.dirname(DEFAULT_CACHE_JAR), { recursive: true });
  const tmpPath = `${DEFAULT_CACHE_JAR}.${process.pid}.tmp`;
  console.log(`[verify:tla] Downloading tla2tools.jar to ${DEFAULT_CACHE_JAR}`);

  try {
    const response = await fetch(TLA2TOOLS_URL, { redirect: "follow" });

    if (!response.ok) {
      throw new Error(`Failed to download tla2tools.jar: HTTP ${response.status}`);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());

    if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new Error("Downloaded tla2tools.jar is not a valid JAR archive");
    }

    NodeFS.writeFileSync(tmpPath, bytes);
    NodeFS.renameSync(tmpPath, DEFAULT_CACHE_JAR);

    return DEFAULT_CACHE_JAR;
  } catch (error) {
    NodeFS.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function runTlc(jarPath, modelName) {
  const tlaPath = NodePath.join(TLA_DIR, `${modelName}.tla`);
  const cfgPath = NodePath.join(TLA_DIR, `${modelName}.cfg`);
  const metaDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `tla-${modelName}-`));

  try {
    const result = NodeChildProcess.spawnSync(
      "java",
      [
        "-XX:+UseParallelGC",
        "-cp",
        jarPath,
        "tlc2.TLC",
        "-workers",
        "auto",
        "-deadlock",
        "-cleanup",
        "-metadir",
        metaDir,
        "-config",
        cfgPath,
        tlaPath,
      ],
      { cwd: TLA_DIR, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );

    if (result.error) {
      throw result.error;
    }

    const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;

    const completedCleanly = combined.includes(
      "Model checking completed. No error has been found.",
    );

    const hasViolation = /Invariant .* is violated|Temporal properties were violated|Error:/i.test(
      combined,
    );

    if (result.status !== 0 || !completedCleanly || hasViolation) {
      console.error(`\n[verify:tla] FAILED: ${modelName}\n${combined}`);

      return false;
    }

    const match = combined.match(
      /^([\d,]+)\s+states generated,\s+([\d,]+)\s+distinct states found/m,
    );

    const generated = match ? match[1] : "?";
    const distinct = match ? match[2] : "?";
    console.log(
      `[verify:tla] PASS ${modelName}: ${generated} states generated, ${distinct} distinct states`,
    );

    return true;
  } finally {
    NodeFS.rmSync(metaDir, { recursive: true, force: true });
  }
}

async function main() {
  const jarPath = await ensureTla2ToolsJar();
  let allPassed = true;

  for (const modelName of MODELS) {
    if (!runTlc(jarPath, modelName)) {
      allPassed = false;
    }
  }

  if (!allPassed) {
    process.exitCode = 1;
  }
}

await main();
