import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES as CONTRACT_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES as CONTRACT_SAFETY_VALVE_MAX_BYTES,
  LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES as CONTRACT_SAFETY_VALVE_MAX_FILES,
  LOCAL_MIRROR_SAFETY_VALVE_TOP_DIRS_LIMIT,
  type LocalMirrorFilterOverrides,
  type LocalMirrorHeavyDirectory,
  type LocalMirrorSafetyValveSummary,
} from "@t3tools/contracts";

import { isBlockedLocalMirrorVcsSegment, isIgnoredLocalMirrorFileName } from "./localMirrorPath.ts";

export const LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES = CONTRACT_DEFAULT_BULK_FILE_BYTES;
export const LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES = CONTRACT_SAFETY_VALVE_MAX_FILES;
export const LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES = CONTRACT_SAFETY_VALVE_MAX_BYTES;

const LOCAL_MIRROR_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".gradle",
  "Pods",
  "DerivedData",
  "coverage",
  ".terraform",
  ".vite",
  ".parcel-cache",
  ".pnpm-store",
]);

const PRECOMPRESSED_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".avif",
  ".ico",
  ".gz",
  ".tgz",
  ".zip",
  ".zst",
  ".br",
  ".xz",
  ".bz2",
  ".7z",
  ".woff",
  ".woff2",
  ".mp4",
  ".webm",
  ".mov",
  ".mp3",
  ".ogg",
  ".flac",
]);

const NON_ASCII = /[^\x00-\x7f]/;

function splitNormalizedRelativeSegments(relativePath: string): readonly string[] | null {
  const trimmed = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  if (trimmed.length === 0) return null;

  const segments = (NON_ASCII.test(trimmed) ? trimmed.normalize("NFC") : trimmed).split("/");

  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
  }

  return segments;
}

function hasHardBlockedSegment(segments: readonly string[]): boolean {
  for (const segment of segments) {
    if (isBlockedLocalMirrorVcsSegment(segment) || segment.startsWith(".wino-stage-")) {
      return true;
    }
  }

  return false;
}

function hasDefaultExcludedSegment(segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;

    if (LOCAL_MIRROR_EXCLUDED_DIR_NAMES.has(segment)) return true;

    if (isIgnoredLocalMirrorFileName(segment)) return true;

    if (segment === ".yarn" && segments[i + 1] === "cache") return true;
  }

  return false;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function segmentGlobToRegExp(segmentPattern: string): RegExp {
  let out = "^";

  for (let i = 0; i < segmentPattern.length; i++) {
    const ch = segmentPattern[i]!;

    if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += escapeRegExp(ch);
    }
  }

  out += "$";

  return new RegExp(out);
}

function matchSegmentsRecursive(
  pathSegments: readonly string[],
  pi: number,
  patSegments: readonly string[],
  gi: number,
): boolean {
  while (gi < patSegments.length) {
    const pat = patSegments[gi]!;

    if (pat === "**") {
      // Collapse consecutive `**` segments.
      while (gi + 1 < patSegments.length && patSegments[gi + 1] === "**") {
        gi += 1;
      }

      if (gi === patSegments.length - 1) return true;

      for (let k = pi; k <= pathSegments.length; k++) {
        if (matchSegmentsRecursive(pathSegments, k, patSegments, gi + 1)) return true;
      }

      return false;
    }

    if (pi >= pathSegments.length) return false;

    if (!segmentGlobToRegExp(pat).test(pathSegments[pi]!)) return false;

    pi += 1;
    gi += 1;
  }

  return pi === pathSegments.length;
}

export function normalizeLocalMirrorGlob(raw: string): string | null {
  const normalized = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/")
    .normalize("NFC");

  return normalized.length > 0 ? normalized : null;
}

export function normalizeLocalMirrorFilterOverrides(
  overrides?: Partial<LocalMirrorFilterOverrides> | null,
): LocalMirrorFilterOverrides {
  if (!overrides) return DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;

  const dedupe = (items?: readonly string[]): string[] => {
    if (!items || items.length === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];

    for (const raw of items) {
      const cleaned = normalizeLocalMirrorGlob(raw);

      if (cleaned !== null && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }

    return out;
  };

  return {
    includeGlobs: dedupe(overrides.includeGlobs),
    excludeGlobs: dedupe(overrides.excludeGlobs),
  };
}

export function addDirectoryExclusionGlob(
  current: LocalMirrorFilterOverrides | null | undefined,
  directoryPath: string,
): LocalMirrorFilterOverrides {
  const base = normalizeLocalMirrorFilterOverrides(current);
  const cleanedDir = normalizeLocalMirrorGlob(directoryPath)?.replace(/\/+$/, "");

  if (!cleanedDir || cleanedDir === ".") return base;

  const glob = `${cleanedDir}/**`;

  if (base.excludeGlobs.includes(glob)) return base;

  return {
    includeGlobs: [...base.includeGlobs],
    excludeGlobs: [...base.excludeGlobs, glob],
  };
}

function matchesLocalMirrorGlob(segments: readonly string[], rawPattern: string): boolean {
  const cleaned = normalizeLocalMirrorGlob(rawPattern);

  if (cleaned === null) return false;

  const trailingSlash = cleaned.endsWith("/");
  const stripped = trailingSlash ? cleaned.replace(/\/+$/, "") : cleaned;

  if (stripped.length === 0) return false;

  const hasSlash = stripped.includes("/");
  const hasWildcard = stripped.includes("*") || stripped.includes("?");

  if (!hasSlash) {
    if (!hasWildcard) {
      // Bare name (e.g. `vendor` or `datasets/`): matches that segment or subtree at any depth.
      return segments.includes(stripped);
    }

    const regex = segmentGlobToRegExp(stripped);
    const basename = segments[segments.length - 1]!;

    return regex.test(basename) || (trailingSlash && segments.some((seg) => regex.test(seg)));
  }

  const patSegments = stripped.split("/").filter((s) => s.length > 0);

  if (patSegments.length === 0) return false;

  // `foo/bar/**` should also match directory `foo/bar` itself when checking directory exclusion.
  if (patSegments[patSegments.length - 1] === "**" && patSegments.length > 1) {
    const prefix = patSegments.slice(0, -1);

    if (matchSegmentsRecursive(segments, 0, prefix, 0)) return true;
  }

  if (matchSegmentsRecursive(segments, 0, patSegments, 0)) return true;

  // Directory-style prefix (`foo/bar/` or literal `foo/bar` without wildcards) matches descendants.
  if (
    (trailingSlash || !hasWildcard) &&
    segments.length >= patSegments.length &&
    matchSegmentsRecursive(segments.slice(0, patSegments.length), 0, patSegments, 0)
  ) {
    return true;
  }

  return false;
}

function couldGlobMatchInsideDirectory(
  dirSegments: readonly string[],
  rawPattern: string,
): boolean {
  const cleaned = normalizeLocalMirrorGlob(rawPattern);

  if (cleaned === null) return false;

  const stripped = cleaned.replace(/\/+$/, "");

  if (stripped.length === 0) return false;

  if (!stripped.includes("/")) return true;

  const patSegments = stripped.split("/").filter((s) => s.length > 0);

  for (let i = 0; i < dirSegments.length; i++) {
    const pat = patSegments[i];

    if (pat === undefined) return false;

    if (pat === "**") return true;

    if (!segmentGlobToRegExp(pat).test(dirSegments[i]!)) return false;
  }

  return true;
}

function matchesAnyGlob(segments: readonly string[], globs: readonly string[]): boolean {
  for (const glob of globs) {
    if (matchesLocalMirrorGlob(segments, glob)) return true;
  }

  return false;
}

/**
 * Baseline denylist-first directory filter for full workspace Local Mirrors.
 * Excludes VCS metadata (hard-blocked), custom `excludeGlobs`, and heavy dependency/build/cache
 * trees (unless a custom `includeGlob` can match inside the directory).
 */
export function isExcludedLocalMirrorDirectory(
  relativeDirPath: string,
  overrides?: LocalMirrorFilterOverrides | null,
): boolean {
  const segments = splitNormalizedRelativeSegments(relativeDirPath);

  if (segments === null || hasHardBlockedSegment(segments)) return true;

  const excludeGlobs = overrides?.excludeGlobs;

  if (excludeGlobs && excludeGlobs.length > 0 && matchesAnyGlob(segments, excludeGlobs)) {
    return true;
  }

  if (!hasDefaultExcludedSegment(segments)) return false;

  const includeGlobs = overrides?.includeGlobs;

  if (includeGlobs && includeGlobs.length > 0) {
    for (const glob of includeGlobs) {
      if (couldGlobMatchInsideDirectory(segments, glob)) return false;
    }
  }

  return true;
}

/**
 * Baseline denylist-first workspace path filter for full workspace Local Mirrors.
 * Syncs dotfiles (`.env`, `.env.local`), untracked markdown/notes, and gitignored configs;
 * excludes VCS metadata (hard-blocked), custom `excludeGlobs`, built-in heavy trees (unless
 * re-included via `includeGlobs`), and OS/editor temp/lockfiles.
 */
export function isExcludedLocalMirrorPath(
  relativePath: string,
  overrides?: LocalMirrorFilterOverrides | null,
): boolean {
  const segments = splitNormalizedRelativeSegments(relativePath);

  if (segments === null || hasHardBlockedSegment(segments)) return true;

  const excludeGlobs = overrides?.excludeGlobs;

  if (excludeGlobs && excludeGlobs.length > 0 && matchesAnyGlob(segments, excludeGlobs)) {
    return true;
  }

  const includeGlobs = overrides?.includeGlobs;

  if (includeGlobs && includeGlobs.length > 0 && matchesAnyGlob(segments, includeGlobs)) {
    return false;
  }

  return hasDefaultExcludedSegment(segments);
}

/**
 * Computes the heavy-workspace safety valve summary (`> 25,000` files or `> 500 MB`) and ranks
 * the top heaviest top-level directories for one-click exclusion.
 */
export function computeLocalMirrorSafetyValve(
  files: ReadonlyArray<{ readonly relativePath: string; readonly sizeBytes: number }>,
  limits?: {
    readonly maxFiles?: number;
    readonly maxBytes?: number;
    readonly topDirsLimit?: number;
  },
): LocalMirrorSafetyValveSummary {
  const maxFiles = limits?.maxFiles ?? LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES;
  const maxBytes = limits?.maxBytes ?? LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES;
  const topDirsLimit = limits?.topDirsLimit ?? LOCAL_MIRROR_SAFETY_VALVE_TOP_DIRS_LIMIT;

  let totalFiles = 0;
  let totalBytes = 0;
  const dirStats = new Map<string, { fileCount: number; totalBytes: number }>();

  for (const file of files) {
    totalFiles += 1;
    totalBytes += file.sizeBytes;

    const slashIndex = file.relativePath.indexOf("/");

    if (slashIndex <= 0) continue;

    const topDir = file.relativePath.slice(0, slashIndex);
    const existing = dirStats.get(topDir);

    if (existing) {
      existing.fileCount += 1;
      existing.totalBytes += file.sizeBytes;
    } else {
      dirStats.set(topDir, { fileCount: 1, totalBytes: file.sizeBytes });
    }
  }

  const exceededFiles = totalFiles > maxFiles;
  const exceededBytes = totalBytes > maxBytes;
  const exceeded = exceededFiles || exceededBytes;

  const topDirectories: LocalMirrorHeavyDirectory[] = [...dirStats.entries()]
    .map(([path, stats]) => ({
      path,
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
    }))
    .sort((a, b) => {
      if (exceededBytes && !exceededFiles) {
        return (
          b.totalBytes - a.totalBytes || b.fileCount - a.fileCount || a.path.localeCompare(b.path)
        );
      }

      if (exceededFiles && !exceededBytes) {
        return (
          b.fileCount - a.fileCount || b.totalBytes - a.totalBytes || a.path.localeCompare(b.path)
        );
      }

      const scoreA = Math.max(
        maxBytes > 0 ? a.totalBytes / maxBytes : 0,
        maxFiles > 0 ? a.fileCount / maxFiles : 0,
      );

      const scoreB = Math.max(
        maxBytes > 0 ? b.totalBytes / maxBytes : 0,
        maxFiles > 0 ? b.fileCount / maxFiles : 0,
      );

      return (
        scoreB - scoreA ||
        b.totalBytes - a.totalBytes ||
        b.fileCount - a.fileCount ||
        a.path.localeCompare(b.path)
      );
    })
    .slice(0, topDirsLimit);

  return {
    exceeded,
    totalFiles,
    totalBytes,
    maxFiles,
    maxBytes,
    topDirectories,
  };
}

/**
 * Entropy-coded formats sent raw (`enc = 0`) in pack frames.
 * Compressible binary assets like `.glb` stay Zstd-compressed.
 */
export function isPrecompressedLocalMirrorPath(relativePath: string): boolean {
  const lastSlash = Math.max(relativePath.lastIndexOf("/"), relativePath.lastIndexOf("\\"));
  const baseName = lastSlash === -1 ? relativePath : relativePath.slice(lastSlash + 1);
  const dotIndex = baseName.lastIndexOf(".");

  if (dotIndex <= 0) return false;

  return PRECOMPRESSED_EXTENSIONS.has(baseName.slice(dotIndex).toLowerCase());
}
