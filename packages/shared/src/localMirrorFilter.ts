import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES as CONTRACT_DEFAULT_BULK_FILE_BYTES,
  LOCAL_MIRROR_MAX_BULK_FILE_BYTES,
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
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
const MAX_BULK = Math.min(LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES, LOCAL_MIRROR_MAX_BULK_FILE_BYTES);

export function clampLocalMirrorBulkFileBytes(raw?: number): number {
  return raw === undefined || !Number.isFinite(raw) || raw <= 0
    ? LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES
    : Math.min(Math.floor(raw), MAX_BULK);
}

const EXCLUDED_DIRS = new Set(
  "node_modules target .venv venv __pycache__ dist build .next .nuxt .turbo .cache .gradle Pods DerivedData coverage .terraform .vite .parcel-cache .pnpm-store".split(
    " ",
  ),
);

const PRECOMPRESSED_EXTS = new Set(
  ".png .jpg .jpeg .webp .gif .avif .ico .gz .tgz .zip .zst .br .xz .bz2 .7z .woff .woff2 .mp4 .webm .mov .mp3 .ogg .flac".split(
    " ",
  ),
);

const NON_ASCII = /[^\x00-\x7f]/;

function splitSegs(rel: string): readonly string[] | null {
  const t = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  if (!t) return null;
  const segs = (NON_ASCII.test(t) ? t.normalize("NFC") : t).split("/");

  return segs.some((s) => !s || s === "." || s === "..") ? null : segs;
}

const isHardBlocked = (segs: readonly string[]) =>
  segs.some((s) => isBlockedLocalMirrorVcsSegment(s) || s.startsWith(".wino-stage-"));

const isDefaultExcluded = (segs: readonly string[]) =>
  segs.some(
    (s, i) =>
      EXCLUDED_DIRS.has(s) ||
      isIgnoredLocalMirrorFileName(s) ||
      (s === ".yarn" && segs[i + 1] === "cache"),
  );

const segRe = (pat: string) =>
  new RegExp(
    `^${pat.replace(/[.*+?^${}()|[\]\\]/g, (c) => {
      if (c === "*") return "[^/]*";

      if (c === "?") return "[^/]";

      return `\\${c}`;
    })}$`,
  );

function matchSegs(ps: readonly string[], pi: number, gs: readonly string[], gi: number): boolean {
  while (gi < gs.length) {
    const p = gs[gi]!;

    if (p === "**") {
      while (gs[gi + 1] === "**") gi++;

      if (gi === gs.length - 1) return true;

      for (let k = pi; k <= ps.length; k++) if (matchSegs(ps, k, gs, gi + 1)) return true;

      return false;
    }

    if (pi >= ps.length || !segRe(p).test(ps[pi]!)) return false;
    pi++;
    gi++;
  }

  return pi === ps.length;
}

export function normalizeLocalMirrorGlob(raw: string): string | null {
  const n = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/")
    .normalize("NFC");

  return n || null;
}

export function normalizeLocalMirrorFilterOverrides(
  overrides?: Partial<LocalMirrorFilterOverrides> | null,
): LocalMirrorFilterOverrides {
  if (!overrides) return DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;

  const dedupe = (items?: readonly string[]) => [
    ...new Set((items ?? []).map(normalizeLocalMirrorGlob).filter((x): x is string => x !== null)),
  ];

  return {
    includeGlobs: dedupe(overrides.includeGlobs),
    excludeGlobs: dedupe(overrides.excludeGlobs),
  };
}

export function addDirectoryExclusionGlob(
  current: LocalMirrorFilterOverrides | null | undefined,
  dir: string,
): LocalMirrorFilterOverrides {
  const base = normalizeLocalMirrorFilterOverrides(current);
  const clean = normalizeLocalMirrorGlob(dir)?.replace(/\/+$/, "");

  if (!clean || clean === ".") return base;
  const glob = `${clean}/**`;

  return base.excludeGlobs.includes(glob)
    ? base
    : { includeGlobs: [...base.includeGlobs], excludeGlobs: [...base.excludeGlobs, glob] };
}

function matchGlob(segs: readonly string[], raw: string): boolean {
  const clean = normalizeLocalMirrorGlob(raw);

  if (!clean) return false;
  const trail = clean.endsWith("/");
  const s = trail ? clean.replace(/\/+$/, "") : clean;

  if (!s) return false;
  const wild = s.includes("*") || s.includes("?");

  if (!s.includes("/")) {
    if (!wild) return segs.includes(s);
    const re = segRe(s);

    return re.test(segs.at(-1)!) || (trail && segs.some((x) => re.test(x)));
  }

  const ps = s.split("/").filter(Boolean);

  if (!ps.length) return false;

  if (ps.at(-1) === "**" && ps.length > 1 && matchSegs(segs, 0, ps.slice(0, -1), 0)) return true;

  if (matchSegs(segs, 0, ps, 0)) return true;

  return (
    (trail || !wild) && segs.length >= ps.length && matchSegs(segs.slice(0, ps.length), 0, ps, 0)
  );
}

function couldMatchInDir(dirSegs: readonly string[], raw: string): boolean {
  const s = normalizeLocalMirrorGlob(raw)?.replace(/\/+$/, "");

  if (!s) return false;

  if (!s.includes("/")) return true;
  const ps = s.split("/").filter(Boolean);

  for (let i = 0; i < dirSegs.length; i++) {
    const p = ps[i];

    if (p === undefined) return false;

    if (p === "**") return true;

    if (!segRe(p).test(dirSegs[i]!)) return false;
  }

  return true;
}

const anyGlob = (segs: readonly string[], globs?: readonly string[]) =>
  globs?.some((g) => matchGlob(segs, g)) ?? false;

export function isExcludedLocalMirrorDirectory(
  relDir: string,
  overrides?: LocalMirrorFilterOverrides | null,
): boolean {
  const segs = splitSegs(relDir);

  if (!segs || isHardBlocked(segs) || anyGlob(segs, overrides?.excludeGlobs)) return true;

  if (!isDefaultExcluded(segs)) return false;

  return !(overrides?.includeGlobs?.some((g) => couldMatchInDir(segs, g)) ?? false);
}

export function isExcludedLocalMirrorPath(
  rel: string,
  overrides?: LocalMirrorFilterOverrides | null,
): boolean {
  const segs = splitSegs(rel);

  if (!segs || isHardBlocked(segs) || anyGlob(segs, overrides?.excludeGlobs)) return true;

  if (anyGlob(segs, overrides?.includeGlobs)) return false;

  return isDefaultExcluded(segs);
}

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
  const topLimit = limits?.topDirsLimit ?? LOCAL_MIRROR_SAFETY_VALVE_TOP_DIRS_LIMIT;
  let totalFiles = 0;
  let totalBytes = 0;
  const stats = new Map<string, { fileCount: number; totalBytes: number }>();

  for (const f of files) {
    totalFiles++;
    totalBytes += f.sizeBytes;
    const i = f.relativePath.indexOf("/");

    if (i <= 0) continue;
    const top = f.relativePath.slice(0, i);
    const e = stats.get(top);

    if (e) {
      e.fileCount++;
      e.totalBytes += f.sizeBytes;
    } else stats.set(top, { fileCount: 1, totalBytes: f.sizeBytes });
  }

  const exF = totalFiles > maxFiles;
  const exB = totalBytes > maxBytes;

  const score = (d: LocalMirrorHeavyDirectory) =>
    Math.max(maxBytes > 0 ? d.totalBytes / maxBytes : 0, maxFiles > 0 ? d.fileCount / maxFiles : 0);

  const topDirectories = [...stats.entries()]
    .map(([path, s]): LocalMirrorHeavyDirectory => ({ path, ...s }))
    .sort((a, b) =>
      exB && !exF
        ? b.totalBytes - a.totalBytes || b.fileCount - a.fileCount || a.path.localeCompare(b.path)
        : exF && !exB
          ? b.fileCount - a.fileCount || b.totalBytes - a.totalBytes || a.path.localeCompare(b.path)
          : score(b) - score(a) ||
            b.totalBytes - a.totalBytes ||
            b.fileCount - a.fileCount ||
            a.path.localeCompare(b.path),
    )
    .slice(0, topLimit);

  return { exceeded: exF || exB, totalFiles, totalBytes, maxFiles, maxBytes, topDirectories };
}

export function isPrecompressedLocalMirrorPath(rel: string): boolean {
  const i = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
  const base = i === -1 ? rel : rel.slice(i + 1);
  const dot = base.lastIndexOf(".");

  return dot > 0 && PRECOMPRESSED_EXTS.has(base.slice(dot).toLowerCase());
}
