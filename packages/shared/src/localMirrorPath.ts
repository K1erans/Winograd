import * as Predicate from "effect/Predicate";
import { isNetworkPath } from "./path.ts";

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const WINDOWS_GIT_SHORT_NAME = /^GIT~\d+$/;
const WINDOWS_RESERVED_BASENAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const NON_ASCII = /[^\x00-\x7f]/;
const IGNORED_EXACT = new Set([".DS_Store", ".Spotlight-V100", ".fseventsd"]);
const IGNORED_PREFIXES = ["._", ".#", ".wino-stage-", ".wino-case-", ".wino-probe-"];
const IGNORED_SUFFIXES = ["~", ".swp", ".swo", "___jb_tmp___", "___jb_old___"];

export function isBlockedLocalMirrorVcsSegment(segment: string): boolean {
  if (!segment) return false;
  const first = segment.charCodeAt(0);
  const hasNonAscii = NON_ASCII.test(segment);

  if (first !== 46 && first !== 71 && first !== 103 && !hasNonAscii) return false;
  const normalized = hasNonAscii ? segment.normalize("NFC") : segment;

  for (const c of normalized === segment ? [segment] : [segment, normalized]) {
    const colon = c.indexOf(":");
    const base = (colon === -1 ? c : c.slice(0, colon)).replace(/[. ]+$/, "").toUpperCase();

    if (base === ".GIT" || base === ".HG" || base === ".SVN" || WINDOWS_GIT_SHORT_NAME.test(base)) {
      return true;
    }
  }

  return false;
}

export const isIgnoredLocalMirrorFileName = (name: string): boolean =>
  !name ||
  isBlockedLocalMirrorVcsSegment(name) ||
  IGNORED_EXACT.has(name) ||
  IGNORED_PREFIXES.some((p) => name.startsWith(p)) ||
  (name.startsWith("#") && name.endsWith("#") && name.length > 1) ||
  IGNORED_SUFFIXES.some((s) => name.endsWith(s));

export type UntrustedRelativePathResult =
  | { readonly ok: true; readonly normalized: string; readonly segments: readonly string[] }
  | {
      readonly ok: false;
      readonly reason: "invalid_path" | "path_traversal" | "vcs_metadata" | "windows_reserved";
    };

export function validateUntrustedRelativePath(relativePath: string): UntrustedRelativePathResult {
  if (!relativePath || relativePath.includes("\0")) return { ok: false, reason: "invalid_path" };

  if (
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX.test(relativePath) ||
    isNetworkPath(relativePath)
  ) {
    return { ok: false, reason: "path_traversal" };
  }

  for (const seg of relativePath.split(/[\\/]/)) {
    if (seg === "..") return { ok: false, reason: "path_traversal" };

    if (seg && isBlockedLocalMirrorVcsSegment(seg)) return { ok: false, reason: "vcs_metadata" };
  }

  if (relativePath.includes("\\")) return { ok: false, reason: "invalid_path" };
  const normalized = NON_ASCII.test(relativePath) ? relativePath.normalize("NFC") : relativePath;
  const segments = normalized.split("/");

  for (const seg of segments) {
    if (!seg || seg === ".") return { ok: false, reason: "invalid_path" };

    if (
      seg.endsWith(".") ||
      seg.endsWith(" ") ||
      seg.includes(":") ||
      WINDOWS_RESERVED_BASENAME.test(seg)
    ) {
      return { ok: false, reason: "windows_reserved" };
    }
  }

  return { ok: true, normalized, segments };
}

export function relativePathWithinWorkspace(
  workspaceRoot: string,
  candidatePath: string,
): string | null {
  const norm = (v: string) => {
    const u = v.trim().replace(/\\/g, "/");

    return u.length > 1 ? u.replace(/\/+$/, "") : u;
  };

  const root = norm(workspaceRoot);
  const target = norm(candidatePath);

  if (!root || !target) return null;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const win = WINDOWS_DRIVE_PREFIX.test(root) && WINDOWS_DRIVE_PREFIX.test(target);

  const matched = win
    ? target.toLowerCase().startsWith(prefix.toLowerCase())
    : target.startsWith(prefix);

  return matched && target.length > prefix.length ? target.slice(prefix.length) : null;
}

export function toReadableSlug(label: string, fallback: string, maxLength = 24): string {
  const cleaned = label
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");

  return cleaned || fallback;
}

export const errnoCode = (cause: unknown): string | undefined =>
  Predicate.isObject(cause) && "code" in cause && Predicate.isString(cause.code)
    ? cause.code
    : undefined;
