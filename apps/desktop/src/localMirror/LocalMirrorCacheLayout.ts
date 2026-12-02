// @effect-diagnostics nodeBuiltinImport:off -- Desktop cache layout manages OS-specific directories, 0700 permissions, Time Machine exclusion, and Windows user-only DACLs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  toReadableSlug,
  validateUntrustedRelativePath,
  type UntrustedRelativePathResult,
} from "@t3tools/shared/localMirrorPath";

export interface ResolveLocalMirrorCacheRootInput {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function resolveLocalMirrorCacheRoot(input?: ResolveLocalMirrorCacheRootInput): string {
  const platform = input?.platform ?? HostProcess.Platform.defaultValue();
  const homeDir = input?.homeDir ?? NodeOS.homedir();
  const env = input?.env ?? process.env;

  if (platform === "darwin") {
    return NodePath.posix.join(homeDir, "Library", "Caches", "Winograd");
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();

    const base =
      localAppData && localAppData.length > 0
        ? localAppData
        : NodePath.win32.join(homeDir, "AppData", "Local");

    return NodePath.win32.join(base, "Winograd");
  }

  const xdgCache = env.XDG_CACHE_HOME?.trim();

  const base = xdgCache && xdgCache.length > 0 ? xdgCache : NodePath.posix.join(homeDir, ".cache");

  return NodePath.posix.join(base, "winograd");
}

const OS_ATTR_COMMAND_TIMEOUT_MS = 5_000;
const hardenedCacheRoots = new Set<string>();

export interface EnsureLocalMirrorCacheDirectoryOptions {
  readonly execFile?: (file: string, args: readonly string[]) => Promise<void>;
  readonly currentUserName?: () => string | null;
}

function defaultExecFile(file: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      { windowsHide: true, timeout: OS_ATTR_COMMAND_TIMEOUT_MS },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

function resolveDefaultCurrentUserName(): string | null {
  try {
    const name = NodeOS.userInfo().username.trim();

    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

async function applyOsCacheAttributes(
  cacheRoot: string,
  platform: NodeJS.Platform,
  options?: EnsureLocalMirrorCacheDirectoryOptions,
): Promise<void> {
  const execFile = options?.execFile ?? defaultExecFile;
  const usingDefaultExec = options?.execFile === undefined;

  if (usingDefaultExec && hardenedCacheRoots.has(cacheRoot)) {
    return;
  }

  if (platform === "darwin") {
    try {
      await execFile("tmutil", ["addexclusion", cacheRoot]);
    } catch {
      await execFile("xattr", [
        "-w",
        "com.apple.metadata:com_apple_backup_excludeItem",
        "com.apple.backupd",
        cacheRoot,
      ]).catch(() => undefined);
    }

    if (usingDefaultExec) {
      hardenedCacheRoots.add(cacheRoot);
    }

    return;
  }

  if (platform === "win32") {
    const userName = (options?.currentUserName ?? resolveDefaultCurrentUserName)();

    if (userName !== null && /^[\w.-]+$/.test(userName)) {
      await execFile("icacls", [
        cacheRoot,
        "/inheritance:r",
        "/grant:r",
        `${userName}:(OI)(CI)F`,
      ]).catch(() => undefined);
    }

    if (usingDefaultExec) {
      hardenedCacheRoots.add(cacheRoot);
    }
  }
}

/**
 * Ensures the owner-only cache root (`m/`, `f/`, `.meta/`, `.meta/ancestors/`, `.meta/mirrors/`,
 * `.meta/conflicts/`, `.meta/stage/`) exists with `0o700` permissions on macOS/Linux,
 * `.metadata_never_index` + best-effort Time Machine exclusion on macOS, and best-effort
 * user-only DACL hardening on Windows.
 */
export async function ensureLocalMirrorCacheDirectories(
  cacheRoot: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  options?: EnsureLocalMirrorCacheDirectoryOptions,
): Promise<void> {
  const dirs = [
    cacheRoot,
    NodePath.join(cacheRoot, "m"),
    NodePath.join(cacheRoot, "f"),
    NodePath.join(cacheRoot, ".meta"),
    NodePath.join(cacheRoot, ".meta", "ancestors"),
    NodePath.join(cacheRoot, ".meta", "blobs"),
    NodePath.join(cacheRoot, ".meta", "mirrors"),
    NodePath.join(cacheRoot, ".meta", "conflicts"),
    NodePath.join(cacheRoot, ".meta", "stage"),
  ];

  for (const dir of dirs) {
    await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });

    if (platform !== "win32") {
      await NodeFSP.chmod(dir, 0o700);
    }
  }

  if (platform === "darwin") {
    const markerPath = NodePath.join(cacheRoot, ".meta", ".metadata_never_index");
    await NodeFSP.writeFile(markerPath, "", { flag: "a" }).catch(() => undefined);
  }

  await applyOsCacheAttributes(cacheRoot, platform, options);
}

export type SingleFileCachePaths =
  | {
      readonly ok: true;
      readonly normalizedRelativePath: string;
      readonly localPath: string;
      readonly ancestorKey: string;
      readonly ancestorFilePath: string;
      readonly conflictDirPath: string;
      readonly stagingDirPath: string;
    }
  | Exclude<UntrustedRelativePathResult, { readonly ok: true }>;

function shortHash4(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 4);
}

function workspaceRootLabel(workspaceRoot: string): string {
  const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter((part) => part.length > 0);

  return parts.at(-1) ?? "workspace";
}

export function resolveSingleFileCachePaths(input: {
  readonly cacheRoot: string;
  readonly environmentId: string;
  readonly environmentLabel?: string;
  readonly workspaceRoot: string;
  readonly relativePath: string;
}): SingleFileCachePaths {
  const validated = validateUntrustedRelativePath(input.relativePath);

  if (!validated.ok) return validated;

  const envSlug = `${toReadableSlug(input.environmentLabel ?? input.environmentId, "env", 20)}-${shortHash4(input.environmentId)}`;
  const rootSlug = `${toReadableSlug(workspaceRootLabel(input.workspaceRoot), "root", 24)}-${shortHash4(input.workspaceRoot)}`;

  const localPath = NodePath.join(input.cacheRoot, "f", envSlug, rootSlug, ...validated.segments);

  const ancestorKey = NodeCrypto.createHash("sha256")
    .update(`${input.environmentId}\0${input.workspaceRoot}\0${validated.normalized}`)
    .digest("hex");

  return {
    ok: true,
    normalizedRelativePath: validated.normalized,
    localPath,
    ancestorKey,
    ancestorFilePath: NodePath.join(input.cacheRoot, ".meta", "ancestors", `${ancestorKey}.json`),
    conflictDirPath: NodePath.join(input.cacheRoot, ".meta", "conflicts", ancestorKey),
    stagingDirPath: NodePath.join(input.cacheRoot, ".meta", "stage"),
  };
}

export interface WorkspaceMirrorCachePaths {
  readonly mirrorKey: string;
  readonly localPath: string;
  readonly ancestorDbPath: string;
  readonly ancestorBlobsDirPath: string;
  readonly conflictDirPath: string;
  readonly stagingDirPath: string;
}

export function resolveWorkspaceMirrorKey(environmentId: string, workspaceRoot: string): string {
  return NodeCrypto.createHash("sha256").update(`${environmentId}\0${workspaceRoot}`).digest("hex");
}

export function resolveWorkspaceMirrorCachePaths(input: {
  readonly cacheRoot: string;
  readonly environmentId: string;
  readonly environmentLabel?: string;
  readonly workspaceRoot: string;
  readonly workspaceLabel?: string;
}): WorkspaceMirrorCachePaths {
  const envSlug = `${toReadableSlug(input.environmentLabel ?? input.environmentId, "env", 20)}-${shortHash4(input.environmentId)}`;
  const rootSlug = `${toReadableSlug(input.workspaceLabel ?? workspaceRootLabel(input.workspaceRoot), "root", 24)}-${shortHash4(input.workspaceRoot)}`;
  const mirrorKey = resolveWorkspaceMirrorKey(input.environmentId, input.workspaceRoot);

  return {
    mirrorKey,
    localPath: NodePath.join(input.cacheRoot, "m", envSlug, rootSlug),
    ancestorDbPath: NodePath.join(input.cacheRoot, ".meta", "mirrors", mirrorKey, "ancestors.json"),
    ancestorBlobsDirPath: NodePath.join(input.cacheRoot, ".meta", "blobs"),
    conflictDirPath: NodePath.join(input.cacheRoot, ".meta", "conflicts", mirrorKey),
    stagingDirPath: NodePath.join(input.cacheRoot, ".meta", "stage"),
  };
}

export type WorkspaceMirrorChildPathResult =
  | {
      readonly ok: true;
      readonly normalizedRelativePath: string;
      readonly localPath: string;
    }
  | Exclude<UntrustedRelativePathResult, { readonly ok: true }>;

export function resolveWorkspaceMirrorChildPath(
  mirrorLocalPath: string,
  relativePath: string,
): WorkspaceMirrorChildPathResult {
  const validated = validateUntrustedRelativePath(relativePath);

  if (!validated.ok) return validated;

  return {
    ok: true,
    normalizedRelativePath: validated.normalized,
    localPath: NodePath.join(mirrorLocalPath, ...validated.segments),
  };
}
