// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Cross-OS filesystem translation helpers (NFC, case conflicts, two-step case renames, exec bit, portable symlinks, dev-ID capability probing, EBUSY rename retries).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as HostProcess from "./HostProcess.ts";
import { validateUntrustedRelativePath } from "./localMirrorPath.ts";
import { isNetworkPath } from "./path.ts";

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

export interface LocalMirrorNfcCollision {
  readonly canonicalPath: string;
  readonly collidingDiskPaths: readonly string[];
}

export function canonicalizeLocalMirrorPath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").normalize("NFC");
}

export function detectNfcCollisions(
  diskPaths: readonly string[],
): readonly LocalMirrorNfcCollision[] {
  const byCanonical = new Map<string, string[]>();

  for (const rawPath of diskPaths) {
    const canonical = canonicalizeLocalMirrorPath(rawPath);
    const existing = byCanonical.get(canonical);

    if (existing !== undefined) {
      if (!existing.includes(rawPath)) {
        existing.push(rawPath);
      }
    } else {
      byCanonical.set(canonical, [rawPath]);
    }
  }

  const collisions: LocalMirrorNfcCollision[] = [];

  for (const [canonicalPath, collidingDiskPaths] of byCanonical.entries()) {
    if (collidingDiskPaths.length > 1) {
      collisions.push({ canonicalPath, collidingDiskPaths });
    }
  }

  collisions.sort((a, b) => a.canonicalPath.localeCompare(b.canonicalPath));

  return collisions;
}

export interface CollectedNfcEntries<T> {
  readonly entries: Map<string, T>;
  readonly collisions: readonly LocalMirrorNfcCollision[];
}

export function collectNfcCanonicalEntries<T>(
  entries: Iterable<readonly [string, T]>,
): CollectedNfcEntries<T> {
  const canonicalEntries = new Map<string, T>();
  const rawPathsByCanonical = new Map<string, string[]>();

  for (const [rawPath, value] of entries) {
    const canonical = canonicalizeLocalMirrorPath(rawPath);
    const existingRaw = rawPathsByCanonical.get(canonical);

    if (existingRaw !== undefined) {
      if (!existingRaw.includes(rawPath)) {
        existingRaw.push(rawPath);
      }
    } else {
      rawPathsByCanonical.set(canonical, [rawPath]);
      canonicalEntries.set(canonical, value);
    }
  }

  const collisions: LocalMirrorNfcCollision[] = [];

  for (const [canonicalPath, collidingDiskPaths] of rawPathsByCanonical.entries()) {
    if (collidingDiskPaths.length > 1) {
      collisions.push({ canonicalPath, collidingDiskPaths });
    }
  }

  collisions.sort((a, b) => a.canonicalPath.localeCompare(b.canonicalPath));

  return { entries: canonicalEntries, collisions };
}

export interface LocalMirrorCaseCollision {
  readonly foldedPath: string;
  readonly collidingPaths: readonly string[];
}

export function isCaseOnlyRename(fromPath: string, toPath: string): boolean {
  const fromCanonical = canonicalizeLocalMirrorPath(fromPath);
  const toCanonical = canonicalizeLocalMirrorPath(toPath);

  return fromCanonical !== toCanonical && fromCanonical.toLowerCase() === toCanonical.toLowerCase();
}

export function detectCaseCollisions(
  relativePaths: readonly string[],
): readonly LocalMirrorCaseCollision[] {
  const canonicalUnique = [...new Set(relativePaths.map(canonicalizeLocalMirrorPath))].sort();
  const byFoldedFile = new Map<string, string[]>();
  // Map folded directory prefix -> map of exact directory prefix -> paths using that prefix.
  const dirPrefixesByFolded = new Map<string, Map<string, string[]>>();

  for (const rel of canonicalUnique) {
    const folded = rel.toLowerCase();
    const list = byFoldedFile.get(folded);

    if (list !== undefined) {
      list.push(rel);
    } else {
      byFoldedFile.set(folded, [rel]);
    }

    const segments = rel.split("/");

    for (let depth = 1; depth < segments.length; depth++) {
      const exactPrefix = segments.slice(0, depth).join("/");
      const foldedPrefix = exactPrefix.toLowerCase();
      let variants = dirPrefixesByFolded.get(foldedPrefix);

      if (variants === undefined) {
        variants = new Map();
        dirPrefixesByFolded.set(foldedPrefix, variants);
      }

      const pathsForVariant = variants.get(exactPrefix);

      if (pathsForVariant !== undefined) {
        pathsForVariant.push(rel);
      } else {
        variants.set(exactPrefix, [rel]);
      }
    }
  }

  const collisionsByFolded = new Map<string, readonly string[]>();

  for (const [foldedPath, collidingPaths] of byFoldedFile.entries()) {
    if (collidingPaths.length > 1) {
      collisionsByFolded.set(foldedPath, collidingPaths);
    }
  }

  for (const [foldedPrefix, variants] of dirPrefixesByFolded.entries()) {
    if (variants.size > 1) {
      const paths = [...new Set([...variants.values()].flat())].sort();
      collisionsByFolded.set(foldedPrefix, paths);
    }
  }

  return [...collisionsByFolded.entries()]
    .map(([foldedPath, collidingPaths]) => ({ foldedPath, collidingPaths }))
    .sort((a, b) => a.foldedPath.localeCompare(b.foldedPath));
}

export function findCaseCollidingSibling(
  targetPath: string,
  existingPaths: Iterable<string>,
): string | null {
  const targetCanonical = canonicalizeLocalMirrorPath(targetPath);
  const targetSegments = targetCanonical.split("/");

  for (const existing of existingPaths) {
    const existingCanonical = canonicalizeLocalMirrorPath(existing);

    if (existingCanonical === targetCanonical) continue;

    if (existingCanonical.toLowerCase() === targetCanonical.toLowerCase()) {
      return existingCanonical;
    }

    const existingSegments = existingCanonical.split("/");
    const sharedLen = Math.min(targetSegments.length, existingSegments.length);

    for (let i = 0; i < sharedLen; i++) {
      const targetSeg = targetSegments[i]!;
      const existingSeg = existingSegments[i]!;

      if (targetSeg === existingSeg) continue;

      if (targetSeg.toLowerCase() === existingSeg.toLowerCase()) {
        return existingCanonical;
      }

      break;
    }
  }

  return null;
}

export async function findDiskCaseCollidingSibling(
  rootDir: string,
  relativePath: string,
): Promise<string | null> {
  const canonical = canonicalizeLocalMirrorPath(relativePath);
  const segments = canonical.split("/").filter((s) => s.length > 0);
  let currentDir = rootDir;
  const walkedSegments: string[] = [];

  for (const segment of segments) {
    let entries: string[];

    try {
      entries = await NodeFSP.readdir(currentDir);
    } catch {
      return null;
    }

    const targetFolded = segment.toLowerCase();
    let exactMatch: string | null = null;
    let foldedMatch: string | null = null;

    for (const rawEntry of entries) {
      const entryCanonical = rawEntry.normalize("NFC");

      if (entryCanonical === segment) {
        exactMatch = rawEntry;
        break;
      }

      if (foldedMatch === null && entryCanonical.toLowerCase() === targetFolded) {
        foldedMatch = entryCanonical;
      }
    }

    if (exactMatch !== null) {
      walkedSegments.push(segment);
      currentDir = NodePath.join(currentDir, exactMatch);
      continue;
    }

    if (foldedMatch !== null) {
      return [...walkedSegments, foldedMatch].join("/");
    }

    return null;
  }

  return null;
}

export interface RenameCaseOnlyOptions extends RenameWithRetryOptions {
  readonly createTempToken?: () => string;
}

export async function renameCaseOnlyTwoStep(
  fromPath: string,
  toPath: string,
  options?: RenameCaseOnlyOptions,
): Promise<void> {
  if (!isCaseOnlyRename(fromPath, toPath)) {
    await renameWithRetry(fromPath, toPath, options);

    return;
  }

  const token = options?.createTempToken?.() ?? NodeCrypto.randomUUID();
  const tempPath = NodePath.join(NodePath.dirname(fromPath), `.wino-case-${token}`);

  await renameWithRetry(fromPath, tempPath, options);

  try {
    await renameWithRetry(tempPath, toPath, options);
  } catch (error) {
    await renameWithRetry(tempPath, fromPath, options).catch(() => undefined);
    throw error;
  }
}

export function hasExecutableBit(mode: number): boolean {
  return (mode & 0o111) !== 0;
}

export function modeForExecutableBit(executable: boolean): number {
  return executable ? 0o755 : 0o644;
}

export function resolveLocalExecutableBit(input: {
  readonly mode: number;
  readonly supportsExecBit: boolean;
  readonly ancestorExecutable: boolean;
}): boolean {
  if (!input.supportsExecBit) {
    return input.ancestorExecutable;
  }

  return hasExecutableBit(input.mode);
}

export type PortableSymlinkRejectReason =
  | "invalid_target"
  | "absolute_target"
  | "escapes_root"
  | "vcs_metadata";

export type PortableSymlinkValidationResult =
  | {
      readonly ok: true;
      readonly portableTarget: string;
      readonly resolvedRelativePath: string;
    }
  | {
      readonly ok: false;
      readonly reason: PortableSymlinkRejectReason;
    };

export function validatePortableSymlinkTarget(input: {
  readonly linkRelativePath: string;
  readonly rawTarget: string;
}): PortableSymlinkValidationResult {
  const { rawTarget } = input;

  if (rawTarget.length === 0 || rawTarget.includes("\0")) {
    return { ok: false, reason: "invalid_target" };
  }

  if (
    rawTarget.startsWith("/") ||
    rawTarget.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX.test(rawTarget) ||
    isNetworkPath(rawTarget)
  ) {
    return { ok: false, reason: "absolute_target" };
  }

  const normalizedLink = canonicalizeLocalMirrorPath(input.linkRelativePath);
  const linkValidation = validateUntrustedRelativePath(normalizedLink);

  if (!linkValidation.ok) {
    return { ok: false, reason: "invalid_target" };
  }

  const portableTarget = canonicalizeLocalMirrorPath(rawTarget);
  const targetSegments = portableTarget.split("/");
  const stack = linkValidation.segments.slice(0, -1);

  for (const segment of targetSegments) {
    if (segment.length === 0 || segment === ".") continue;

    if (segment === "..") {
      if (stack.length === 0) {
        return { ok: false, reason: "escapes_root" };
      }

      stack.pop();
      continue;
    }

    stack.push(segment);
  }

  if (stack.length === 0) {
    return { ok: false, reason: "escapes_root" };
  }

  const resolvedRelativePath = stack.join("/");
  const resolvedValidation = validateUntrustedRelativePath(resolvedRelativePath);

  if (!resolvedValidation.ok) {
    if (resolvedValidation.reason === "vcs_metadata") {
      return { ok: false, reason: "vcs_metadata" };
    }

    if (resolvedValidation.reason === "path_traversal") {
      return { ok: false, reason: "escapes_root" };
    }

    return { ok: false, reason: "invalid_target" };
  }

  return {
    ok: true,
    portableTarget,
    resolvedRelativePath: resolvedValidation.normalized,
  };
}

function readErrnoCode(error: NodeJS.ErrnoException | Error | null): string | undefined {
  return Predicate.isObject(error) && "code" in error && Predicate.isString(error.code)
    ? error.code
    : undefined;
}

export function isSymlinkUnsupportedError(error: NodeJS.ErrnoException | Error | null): boolean {
  const code = readErrnoCode(error);

  return (
    code === "EPERM" ||
    code === "EACCES" ||
    code === "ENOTSUP" ||
    code === "ENOSYS" ||
    code === "EROFS"
  );
}

export interface LocalMirrorFsCapabilities {
  readonly dev: number;
  readonly caseSensitive: boolean;
  readonly supportsSymlinks: boolean;
  readonly supportsExecBit: boolean;
  readonly supportsClone: boolean;
}

export interface ProbeFsCapabilitiesOps {
  readonly statDev: (dirPath: string) => Promise<number>;
  readonly writeFile: (filePath: string, content: string) => Promise<void>;
  readonly lstatExists: (filePath: string) => Promise<boolean>;
  readonly chmod: (filePath: string, mode: number) => Promise<void>;
  readonly statMode: (filePath: string) => Promise<number>;
  readonly symlink: (target: string, linkPath: string) => Promise<void>;
  readonly cloneForce: (srcPath: string, dstPath: string) => Promise<void>;
  readonly unlink: (filePath: string) => Promise<void>;
}

export interface ProbeFsCapabilitiesOptions {
  readonly platform?: NodeJS.Platform;
  readonly cache?: Map<number, LocalMirrorFsCapabilities>;
  readonly fsOps?: ProbeFsCapabilitiesOps;
  readonly onProbe?: (dev: number) => void;
}

const defaultFsCapabilitiesCache = new Map<number, LocalMirrorFsCapabilities>();

const defaultProbeFsOps: ProbeFsCapabilitiesOps = {
  statDev: async (dirPath) => (await NodeFSP.stat(dirPath)).dev,
  writeFile: async (filePath, content) => {
    await NodeFSP.writeFile(filePath, content, { mode: 0o600 });
  },
  lstatExists: async (filePath) => {
    try {
      await NodeFSP.lstat(filePath);

      return true;
    } catch {
      return false;
    }
  },
  chmod: (filePath, mode) => NodeFSP.chmod(filePath, mode),
  statMode: async (filePath) => (await NodeFSP.lstat(filePath)).mode,
  symlink: (target, linkPath) => NodeFSP.symlink(target, linkPath),
  cloneForce: async (srcPath, dstPath) => {
    const ficloneForce = NodeFS.constants.COPYFILE_FICLONE_FORCE;

    if (!Predicate.isNumber(ficloneForce) || ficloneForce === 0) {
      throw Object.assign(new Error("COPYFILE_FICLONE_FORCE unsupported"), { code: "ENOTSUP" });
    }

    await NodeFSP.copyFile(srcPath, dstPath, ficloneForce);
  },
  unlink: async (filePath) => {
    await NodeFSP.unlink(filePath).catch(() => undefined);
  },
};

export async function probeFsCapabilities(
  rootDir: string,
  options?: ProbeFsCapabilitiesOptions,
): Promise<LocalMirrorFsCapabilities> {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const cache = options?.cache ?? defaultFsCapabilitiesCache;
  const ops = options?.fsOps ?? defaultProbeFsOps;

  const dev = await ops.statDev(rootDir);
  const cached = cache.get(dev);

  if (cached !== undefined) {
    return cached;
  }

  options?.onProbe?.(dev);

  const token = NodeCrypto.randomUUID();
  const probeLower = NodePath.join(rootDir, `.wino-probe-${token}-a`);
  const probeUpper = NodePath.join(rootDir, `.wino-probe-${token}-A`);
  const probeLink = NodePath.join(rootDir, `.wino-probe-${token}-link`);
  const probeClone = NodePath.join(rootDir, `.wino-probe-${token}-clone`);

  let caseSensitive = platform === "linux";
  let supportsExecBit = platform !== "win32";
  let supportsSymlinks = false;
  let supportsClone = false;

  try {
    await ops.writeFile(probeLower, "wino-probe");

    const upperHitsLower = await ops.lstatExists(probeUpper);
    caseSensitive = !upperHitsLower;

    if (platform === "win32") {
      supportsExecBit = false;
    } else {
      try {
        await ops.chmod(probeLower, 0o644);
        const modeNonExec = await ops.statMode(probeLower);
        await ops.chmod(probeLower, 0o755);
        const modeExec = await ops.statMode(probeLower);
        supportsExecBit = !hasExecutableBit(modeNonExec) && hasExecutableBit(modeExec);
      } catch {
        supportsExecBit = false;
      }
    }

    try {
      await ops.symlink(`.wino-probe-${token}-a`, probeLink);
      supportsSymlinks = true;
    } catch {
      supportsSymlinks = false;
    }

    try {
      await ops.cloneForce(probeLower, probeClone);
      supportsClone = true;
    } catch {
      supportsClone = false;
    }
  } finally {
    await Promise.all([ops.unlink(probeLink), ops.unlink(probeClone), ops.unlink(probeLower)]);
  }

  const capabilities: LocalMirrorFsCapabilities = {
    dev,
    caseSensitive,
    supportsSymlinks,
    supportsExecBit,
    supportsClone,
  };

  cache.set(dev, capabilities);

  return capabilities;
}

export const WINDOWS_RENAME_RETRY_DELAYS_MS = [20, 50, 100, 250] as const;

export interface RenameWithRetryOptions {
  readonly platform?: NodeJS.Platform;
  readonly delaysMs?: readonly number[];
  readonly renameFn?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (delayMs: number) => Promise<void>;
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function isWindowsLockError(error: NodeJS.ErrnoException | Error | null): boolean {
  const code = readErrnoCode(error);

  return code === "EACCES" || code === "EBUSY";
}

export async function renameWithRetry(
  fromPath: string,
  toPath: string,
  options?: RenameWithRetryOptions,
): Promise<void> {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const renameFn = options?.renameFn ?? ((from, to) => NodeFSP.rename(from, to));
  const sleep = options?.sleep ?? defaultSleep;
  const delaysMs = options?.delaysMs ?? WINDOWS_RENAME_RETRY_DELAYS_MS;

  try {
    await renameFn(fromPath, toPath);

    return;
  } catch (error) {
    const err = error instanceof Error ? error : null;

    if (platform !== "win32" || !isWindowsLockError(err)) {
      throw error;
    }
  }

  for (let i = 0; i < delaysMs.length; i++) {
    await sleep(delaysMs[i]!);

    try {
      await renameFn(fromPath, toPath);

      return;
    } catch (error) {
      const err = error instanceof Error ? error : null;

      if (!isWindowsLockError(err) || i === delaysMs.length - 1) {
        throw error;
      }
    }
  }
}
