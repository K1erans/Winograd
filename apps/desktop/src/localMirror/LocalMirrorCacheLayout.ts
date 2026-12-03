// @effect-diagnostics nodeBuiltinImport:off -- Desktop cache layout manages OS-specific directories, 0700 permissions, Time Machine exclusion, and Windows user-only DACLs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  toReadableSlug,
  validateUntrustedRelativePath,
  type UntrustedRelativePathResult,
} from "@t3tools/shared/localMirrorPath";
import { mkdirp, sha256Hex, shortHash4 } from "./localMirrorShared.ts";

export function resolveLocalMirrorCacheRoot(input?: {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): string {
  const platform = input?.platform ?? HostProcess.Platform.defaultValue();
  const homeDir = input?.homeDir ?? NodeOS.homedir();
  const env = input?.env ?? process.env;

  if (platform === "darwin") return NodePath.posix.join(homeDir, "Library", "Caches", "Winograd");

  if (platform === "win32")
    return NodePath.win32.join(
      env.LOCALAPPDATA?.trim() || NodePath.win32.join(homeDir, "AppData", "Local"),
      "Winograd",
    );

  return NodePath.posix.join(
    env.XDG_CACHE_HOME?.trim() || NodePath.posix.join(homeDir, ".cache"),
    "winograd",
  );
}

const hardenedRoots = new Set<string>();

const defaultExec = (file: string, args: readonly string[]) =>
  new Promise<void>((res, rej) =>
    NodeChildProcess.execFile(file, [...args], { windowsHide: true, timeout: 5_000 }, (e) =>
      e ? rej(e) : res(),
    ),
  );

export async function ensureLocalMirrorCacheDirectories(
  cacheRoot: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  options?: {
    readonly execFile?: (file: string, args: readonly string[]) => Promise<void>;
    readonly currentUserName?: () => string | null;
  },
): Promise<void> {
  for (const s of [
    "",
    "m",
    "f",
    ".meta",
    ".meta/ancestors",
    ".meta/blobs",
    ".meta/mirrors",
    ".meta/conflicts",
    ".meta/stage",
  ]) {
    const dir = s ? NodePath.join(cacheRoot, ...s.split("/")) : cacheRoot;
    await mkdirp(dir);

    if (platform !== "win32") await NodeFSP.chmod(dir, 0o700);
  }

  if (platform === "darwin")
    await NodeFSP.writeFile(NodePath.join(cacheRoot, ".meta", ".metadata_never_index"), "", {
      flag: "a",
    }).catch(() => undefined);

  const execFile = options?.execFile ?? defaultExec;
  const useDefault = !options?.execFile;

  if (useDefault && hardenedRoots.has(cacheRoot)) return;

  if (platform === "darwin") {
    await execFile("tmutil", ["addexclusion", cacheRoot]).catch(() =>
      execFile("xattr", [
        "-w",
        "com.apple.metadata:com_apple_backup_excludeItem",
        "com.apple.backupd",
        cacheRoot,
      ]).catch(() => undefined),
    );
  } else if (platform === "win32") {
    let user: string | null = null;

    try {
      user = options?.currentUserName
        ? options.currentUserName()
        : NodeOS.userInfo().username.trim() || null;
    } catch {}

    if (user && /^[\w.-]+$/.test(user))
      await execFile("icacls", [
        cacheRoot,
        "/inheritance:r",
        "/grant:r",
        `${user}:(OI)(CI)F`,
      ]).catch(() => undefined);
  }

  if (useDefault && (platform === "darwin" || platform === "win32")) hardenedRoots.add(cacheRoot);
}

const slugPair = (envId: string, envLabel: string | undefined, root: string, wsLabel?: string) => {
  const lbl =
    root
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .filter(Boolean)
      .at(-1) ?? "workspace";

  return [
    `${toReadableSlug(envLabel ?? envId, "env", 20)}-${shortHash4(envId)}`,
    `${toReadableSlug(wsLabel ?? lbl, "root", 24)}-${shortHash4(root)}`,
  ] as const;
};

export function resolveSingleFileCachePaths(input: {
  readonly cacheRoot: string;
  readonly environmentId: string;
  readonly environmentLabel?: string | undefined;
  readonly workspaceRoot: string;
  readonly relativePath: string;
}) {
  const v = validateUntrustedRelativePath(input.relativePath);

  if (!v.ok) return v;

  const [envSlug, rootSlug] = slugPair(
    input.environmentId,
    input.environmentLabel,
    input.workspaceRoot,
  );

  const ancestorKey = sha256Hex(`${input.environmentId}\0${input.workspaceRoot}\0${v.normalized}`);

  return {
    ok: true as const,
    normalizedRelativePath: v.normalized,
    localPath: NodePath.join(input.cacheRoot, "f", envSlug, rootSlug, ...v.segments),
    ancestorKey,
    ancestorFilePath: NodePath.join(input.cacheRoot, ".meta", "ancestors", `${ancestorKey}.json`),
    conflictDirPath: NodePath.join(input.cacheRoot, ".meta", "conflicts", ancestorKey),
    stagingDirPath: NodePath.join(input.cacheRoot, ".meta", "stage"),
  };
}

export const resolveWorkspaceMirrorKey = (envId: string, root: string) =>
  sha256Hex(`${envId}\0${root}`);

export function resolveWorkspaceMirrorCachePaths(input: {
  readonly cacheRoot: string;
  readonly environmentId: string;
  readonly environmentLabel?: string | undefined;
  readonly workspaceRoot: string;
  readonly workspaceLabel?: string | undefined;
}) {
  const [envSlug, rootSlug] = slugPair(
    input.environmentId,
    input.environmentLabel,
    input.workspaceRoot,
    input.workspaceLabel,
  );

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
  | { readonly ok: true; readonly normalizedRelativePath: string; readonly localPath: string }
  | Exclude<UntrustedRelativePathResult, { readonly ok: true }>;

export function resolveWorkspaceMirrorChildPath(
  mirrorLocalPath: string,
  relativePath: string,
): WorkspaceMirrorChildPathResult {
  const v = validateUntrustedRelativePath(relativePath);

  return v.ok
    ? {
        ok: true,
        normalizedRelativePath: v.normalized,
        localPath: NodePath.join(mirrorLocalPath, ...v.segments),
      }
    : v;
}
