import * as Predicate from "effect/Predicate";

import { isNetworkPath } from "./path.ts";

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const WINDOWS_GIT_SHORT_NAME = /^GIT~\d+$/;
const WINDOWS_RESERVED_BASENAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const NON_ASCII = /[^\x00-\x7f]/;

export function isBlockedLocalMirrorVcsSegment(segment: string): boolean {
  if (segment.length === 0) return false;

  const first = segment.charCodeAt(0);

  // Fast reject: ASCII segments not starting with '.', 'G', or 'g' cannot match .git/.hg/.svn/GIT~N.
  if (first !== 46 && first !== 71 && first !== 103 && !NON_ASCII.test(segment)) {
    return false;
  }

  const normalized = NON_ASCII.test(segment) ? segment.normalize("NFC") : segment;
  const candidates = normalized === segment ? [segment] : [segment, normalized];

  for (const candidate of candidates) {
    const colon = candidate.indexOf(":");
    const beforeColon = colon === -1 ? candidate : candidate.slice(0, colon);
    const base = beforeColon.replace(/[. ]+$/, "").toUpperCase();

    if (base === ".GIT" || base === ".HG" || base === ".SVN" || WINDOWS_GIT_SHORT_NAME.test(base)) {
      return true;
    }
  }

  return false;
}

/**
 * Matches OS metadata, editor lock/temp files, Winograd staging files, and VCS directories
 * that Local Mirror watchers ignore on both client and server.
 */
export function isIgnoredLocalMirrorFileName(name: string): boolean {
  if (name.length === 0) return true;

  if (isBlockedLocalMirrorVcsSegment(name)) return true;

  if (
    name === ".DS_Store" ||
    name === ".Spotlight-V100" ||
    name === ".fseventsd" ||
    name.startsWith("._") ||
    name.startsWith(".#") ||
    name.startsWith(".wino-stage-") ||
    name.startsWith(".wino-case-") ||
    name.startsWith(".wino-probe-") ||
    (name.startsWith("#") && name.endsWith("#") && name.length > 1) ||
    name.endsWith("~") ||
    name.endsWith(".swp") ||
    name.endsWith(".swo") ||
    name.endsWith("___jb_tmp___") ||
    name.endsWith("___jb_old___")
  ) {
    return true;
  }

  return false;
}

export type UntrustedRelativePathResult =
  | {
      readonly ok: true;
      readonly normalized: string;
      readonly segments: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_path" | "path_traversal" | "vcs_metadata" | "windows_reserved";
    };

export function validateUntrustedRelativePath(relativePath: string): UntrustedRelativePathResult {
  if (relativePath.length === 0 || relativePath.includes("\0")) {
    return { ok: false, reason: "invalid_path" };
  }

  if (
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX.test(relativePath) ||
    isNetworkPath(relativePath)
  ) {
    return { ok: false, reason: "path_traversal" };
  }

  const crossPlatformSegments = relativePath.split(/[\\/]/);

  for (const segment of crossPlatformSegments) {
    if (segment === "..") {
      return { ok: false, reason: "path_traversal" };
    }

    if (segment.length > 0 && isBlockedLocalMirrorVcsSegment(segment)) {
      return { ok: false, reason: "vcs_metadata" };
    }
  }

  if (relativePath.includes("\\")) {
    return { ok: false, reason: "invalid_path" };
  }

  const normalized = NON_ASCII.test(relativePath) ? relativePath.normalize("NFC") : relativePath;
  const segments = normalized.split("/");

  for (const segment of segments) {
    if (segment.length === 0 || segment === ".") {
      return { ok: false, reason: "invalid_path" };
    }

    if (
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      segment.includes(":") ||
      WINDOWS_RESERVED_BASENAME.test(segment)
    ) {
      return { ok: false, reason: "windows_reserved" };
    }
  }

  return { ok: true, normalized, segments };
}

function normalizeComparablePath(value: string): string {
  const unified = value.replace(/\\/g, "/");
  const stripped = unified.length > 1 ? unified.replace(/\/+$/, "") : unified;

  return stripped;
}

/**
 * Computes a clean forward-slash workspace-relative path when `candidatePath` lies strictly
 * inside `workspaceRoot`. Returns `null` if outside, equal to the root, or invalid.
 */
export function relativePathWithinWorkspace(
  workspaceRoot: string,
  candidatePath: string,
): string | null {
  const root = normalizeComparablePath(workspaceRoot.trim());
  const target = normalizeComparablePath(candidatePath.trim());

  if (root.length === 0 || target.length === 0) return null;

  const rootWithSlash = root.endsWith("/") ? root : `${root}/`;
  const isWindowsDrive = WINDOWS_DRIVE_PREFIX.test(root) && WINDOWS_DRIVE_PREFIX.test(target);
  const comparableRoot = isWindowsDrive ? rootWithSlash.toLowerCase() : rootWithSlash;
  const comparableTarget = isWindowsDrive ? target.toLowerCase() : target;

  if (!comparableTarget.startsWith(comparableRoot)) return null;

  const rel = target.slice(rootWithSlash.length);

  if (rel.length === 0) return null;

  return rel;
}

export function toReadableSlug(label: string, fallback: string, maxLength = 24): string {
  const cleaned = label
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");

  return cleaned.length > 0 ? cleaned : fallback;
}

export function errnoCode(cause: unknown): string | undefined {
  return Predicate.isObject(cause) && "code" in cause && Predicate.isString(cause.code)
    ? cause.code
    : undefined;
}
