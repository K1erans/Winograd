// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Cross-OS filesystem translation helpers (NFC, case conflicts, two-step case renames, exec bit, portable symlinks, capability probing, EBUSY/EACCES/EPERM rename retries).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as HostProcess from "./HostProcess.ts";
import { errnoCode, validateUntrustedRelativePath } from "./localMirrorPath.ts";
import { isNetworkPath } from "./path.ts";

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const SYMLINK_UNSUPPORTED_CODES = new Set(["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "EROFS"]);
const RETRYABLE_RENAME_ERROR_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

export interface LocalMirrorNfcCollision {
  readonly canonicalPath: string;
  readonly collidingDiskPaths: readonly string[];
}

export const canonicalizeLocalMirrorPath = (p: string): string =>
  p.replace(/\\/g, "/").normalize("NFC");

export function detectNfcCollisions(
  diskPaths: readonly string[],
): readonly LocalMirrorNfcCollision[] {
  const byKey = new Map<string, string[]>();

  for (const raw of diskPaths) {
    const key = canonicalizeLocalMirrorPath(raw);
    const list = byKey.get(key) ?? [];

    if (!list.includes(raw)) list.push(raw);
    byKey.set(key, list);
  }

  return byKey
    .entries()
    .filter(([, paths]) => paths.length > 1)
    .map(([canonicalPath, collidingDiskPaths]) => ({ canonicalPath, collidingDiskPaths }))
    .toArray()
    .sort((a, b) => a.canonicalPath.localeCompare(b.canonicalPath));
}

export function isCaseOnlyRename(fromPath: string, toPath: string): boolean {
  const [a, b] = [canonicalizeLocalMirrorPath(fromPath), canonicalizeLocalMirrorPath(toPath)];

  return a !== b && a.toLowerCase() === b.toLowerCase();
}

export function findCaseCollidingSibling(
  targetPath: string,
  existingPaths: Iterable<string>,
): string | null {
  const target = canonicalizeLocalMirrorPath(targetPath);
  const tSegs = target.split("/");
  const tLow = target.toLowerCase();

  for (const raw of existingPaths) {
    const existing = canonicalizeLocalMirrorPath(raw);

    if (existing === target) continue;

    if (existing.toLowerCase() === tLow) return existing;
    const eSegs = existing.split("/");

    for (let i = 0; i < Math.min(tSegs.length, eSegs.length); i++) {
      if (tSegs[i] === eSegs[i]) continue;

      if (tSegs[i]!.toLowerCase() === eSegs[i]!.toLowerCase()) return existing;
      break;
    }
  }

  return null;
}

export async function findDiskCaseCollidingSibling(
  rootDir: string,
  relativePath: string,
): Promise<string | null> {
  let dir = rootDir;
  const walked: string[] = [];

  for (const seg of canonicalizeLocalMirrorPath(relativePath).split("/").filter(Boolean)) {
    const entries = await NodeFSP.readdir(dir).catch(() => null);

    if (!entries) return null;
    const exact = entries.find((r) => r.normalize("NFC") === seg);

    if (exact === undefined) {
      const folded = seg.toLowerCase();
      const mismatch = entries.find((r) => r.normalize("NFC").toLowerCase() === folded);

      return mismatch !== undefined ? [...walked, mismatch.normalize("NFC")].join("/") : null;
    }

    walked.push(seg);
    dir = NodePath.join(dir, exact);
  }

  return null;
}

export async function renameCaseOnlyTwoStep(
  fromPath: string,
  toPath: string,
  options?: RenameWithRetryOptions & { readonly createTempToken?: () => string },
): Promise<void> {
  if (!isCaseOnlyRename(fromPath, toPath)) return renameWithRetry(fromPath, toPath, options);
  const token = options?.createTempToken?.() ?? NodeCrypto.randomUUID();
  const tempPath = NodePath.join(NodePath.dirname(fromPath), `.wino-case-${token}`);
  await renameWithRetry(fromPath, tempPath, options);

  try {
    await renameWithRetry(tempPath, toPath, options);
  } catch (error) {
    try {
      await renameWithRetry(tempPath, fromPath, options);
    } catch (rb) {
      const m = error instanceof Error ? error.message : String(error);
      const r = rb instanceof Error ? rb.message : String(rb);
      throw new Error(`${m} (rollback from "${tempPath}" to "${fromPath}" failed: ${r})`, {
        cause: rb,
      });
    }

    throw error;
  }
}

export const hasExecutableBit = (mode: number): boolean => (mode & 0o111) !== 0;
export const modeForExecutableBit = (executable: boolean): number => (executable ? 0o755 : 0o644);

export const resolveLocalExecutableBit = (input: {
  readonly mode: number;
  readonly supportsExecBit: boolean;
  readonly ancestorExecutable: boolean;
}): boolean => (input.supportsExecBit ? hasExecutableBit(input.mode) : input.ancestorExecutable);

export function validatePortableSymlinkTarget(input: {
  readonly linkRelativePath: string;
  readonly rawTarget: string;
}):
  | { readonly ok: true; readonly portableTarget: string; readonly resolvedRelativePath: string }
  | {
      readonly ok: false;
      readonly reason: "invalid_target" | "absolute_target" | "escapes_root" | "vcs_metadata";
    } {
  const { rawTarget } = input;

  if (!rawTarget || rawTarget.includes("\0")) return { ok: false, reason: "invalid_target" };

  const isAbs =
    rawTarget.startsWith("/") ||
    rawTarget.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX.test(rawTarget) ||
    isNetworkPath(rawTarget);

  if (isAbs) return { ok: false, reason: "absolute_target" };

  const linkCheck = validateUntrustedRelativePath(
    canonicalizeLocalMirrorPath(input.linkRelativePath),
  );

  if (!linkCheck.ok) return { ok: false, reason: "invalid_target" };
  const portableTarget = canonicalizeLocalMirrorPath(rawTarget);
  const parentDepth = linkCheck.segments.length - 1;
  const stack = linkCheck.segments.slice(0, parentDepth);
  let seenNormal = false;
  let leadingUp = 0;

  for (const seg of portableTarget.split("/")) {
    if (!seg || seg === ".") continue;

    if (seg === "..") {
      // Reject `..` after any normal segment to prevent two-symlink escapes (`L -> ../../../q`, `X -> L/../../../w`).
      if (seenNormal || leadingUp >= parentDepth || stack.length === 0)
        return { ok: false, reason: "escapes_root" };
      leadingUp += 1;
      stack.pop();
      continue;
    }

    seenNormal = true;
    stack.push(seg);
  }

  if (stack.length === 0) return { ok: false, reason: "escapes_root" };
  const resolved = validateUntrustedRelativePath(stack.join("/"));

  if (!resolved.ok) {
    if (resolved.reason === "vcs_metadata") return { ok: false, reason: "vcs_metadata" };

    if (resolved.reason === "path_traversal") return { ok: false, reason: "escapes_root" };

    return { ok: false, reason: "invalid_target" };
  }

  return { ok: true, portableTarget, resolvedRelativePath: resolved.normalized };
}

export const isSymlinkUnsupportedError = (error: NodeJS.ErrnoException | Error | null): boolean => {
  const code = errnoCode(error);

  return code !== undefined && SYMLINK_UNSUPPORTED_CODES.has(code);
};

export interface LocalMirrorFsCapabilities {
  readonly dev: number;
  readonly caseSensitive: boolean;
  readonly supportsSymlinks: boolean;
  readonly supportsExecBit: boolean;
  readonly supportsClone: boolean;
}

const defaultCapsCache = new Map<number, LocalMirrorFsCapabilities>();

const okBool = (p: Promise<unknown>) =>
  p.then(
    () => true,
    () => false,
  );

export async function probeFsCapabilities(
  rootDir: string,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly cache?: Map<number, LocalMirrorFsCapabilities>;
    readonly onProbe?: (dev: number) => void;
  },
): Promise<LocalMirrorFsCapabilities> {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const cache = options?.cache ?? defaultCapsCache;
  const { dev } = await NodeFSP.stat(rootDir);
  const cached = cache.get(dev);

  if (cached) return cached;
  options?.onProbe?.(dev);
  const base = `.wino-probe-${NodeCrypto.randomUUID()}`;
  const at = (s: string) => NodePath.join(rootDir, `${base}${s}`);
  const [lower, link, clone] = [at("-a"), at("-link"), at("-clone")];

  try {
    await NodeFSP.writeFile(lower, "wino-probe", { mode: 0o600 });
    const caseSensitive = !(await okBool(NodeFSP.lstat(NodePath.join(rootDir, `${base}-A`))));

    const supportsExecBit =
      platform !== "win32" &&
      (await (async () => {
        await NodeFSP.chmod(lower, 0o644);
        const m0 = (await NodeFSP.lstat(lower)).mode;
        await NodeFSP.chmod(lower, 0o755);

        return !hasExecutableBit(m0) && hasExecutableBit((await NodeFSP.lstat(lower)).mode);
      })().catch(() => false));

    const ficlone = NodeFS.constants.COPYFILE_FICLONE_FORCE;

    const caps: LocalMirrorFsCapabilities = {
      dev,
      caseSensitive,
      supportsSymlinks: await okBool(NodeFSP.symlink(`${base}-a`, link)),
      supportsExecBit,
      supportsClone:
        Predicate.isNumber(ficlone) &&
        ficlone !== 0 &&
        (await okBool(NodeFSP.copyFile(lower, clone, ficlone))),
    };

    cache.set(dev, caps);

    return caps;
  } finally {
    await Promise.all([link, clone, lower].map((p) => NodeFSP.unlink(p).catch(() => undefined)));
  }
}

export const WINDOWS_RENAME_RETRY_DELAYS_MS = [20, 50, 100, 250] as const;

export interface RenameWithRetryOptions {
  readonly platform?: NodeJS.Platform;
  readonly delaysMs?: readonly number[];
  readonly renameFn?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (delayMs: number) => Promise<void>;
}

export async function renameWithRetry(
  fromPath: string,
  toPath: string,
  options?: RenameWithRetryOptions,
): Promise<void> {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const renameFn = options?.renameFn ?? NodeFSP.rename;
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delays = options?.delaysMs ?? WINDOWS_RENAME_RETRY_DELAYS_MS;

  for (let i = 0; ; i++) {
    try {
      return await renameFn(fromPath, toPath);
    } catch (error) {
      const code = errnoCode(error);

      if (
        platform !== "win32" ||
        !code ||
        !RETRYABLE_RENAME_ERROR_CODES.has(code) ||
        i >= delays.length
      )
        throw error;
      await sleep(delays[i]!);
    }
  }
}
