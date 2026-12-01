import { isIgnoredLocalMirrorFileName } from "./localMirrorPath.ts";

export const LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES = 10 * 1024 * 1024;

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

function splitNormalizedRelativeSegments(relativePath: string): readonly string[] | null {
  const trimmed = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  if (trimmed.length === 0) return null;

  const segments = trimmed.normalize("NFC").split("/");

  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
  }

  return segments;
}

function hasExcludedSegment(segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;

    if (LOCAL_MIRROR_EXCLUDED_DIR_NAMES.has(segment)) return true;

    if (isIgnoredLocalMirrorFileName(segment)) return true;

    if (segment === ".yarn" && segments[i + 1] === "cache") return true;
  }

  return false;
}

/**
 * Baseline denylist-first directory filter for full workspace Local Mirrors.
 * Excludes VCS metadata, heavy dependency/build/cache trees, and OS metadata dirs.
 */
export function isExcludedLocalMirrorDirectory(relativeDirPath: string): boolean {
  const segments = splitNormalizedRelativeSegments(relativeDirPath);

  if (segments === null) return true;

  return hasExcludedSegment(segments);
}

/**
 * Baseline denylist-first workspace path filter for full workspace Local Mirrors.
 * Syncs dotfiles (`.env`, `.env.local`), untracked markdown/notes, and gitignored configs;
 * excludes VCS metadata, built-in heavy trees, and OS/editor temp/lockfiles.
 */
export function isExcludedLocalMirrorPath(relativePath: string): boolean {
  const segments = splitNormalizedRelativeSegments(relativePath);

  if (segments === null) return true;

  return hasExcludedSegment(segments);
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
