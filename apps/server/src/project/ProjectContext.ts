// oxlint-disable effecttsgo/node-builtin-import -- lstat, symlinks and cross-device moves are filesystem boundaries missing from Effect's API.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type ProjectContextAddTextInput,
  type ProjectContextAddUploadsInput,
  type ProjectContextEntry,
  ProjectContextError,
  type ProjectContextLinkFolderInput,
  type ProjectContextListResult,
  type ProjectContextRemoveInput,
} from "@t3tools/contracts/projectContext";
import * as Effect from "effect/Effect";

import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";

/**
 * A project's context lives in a folder of its own under the server's state, not in the project
 * checkout: it stays out of the repository, reaches worktree threads too, and any client can add to
 * it by uploading through the host.
 */
const CONTEXT_FOLDER = "project-context";

// Characters Windows refuses in names, plus control characters.
const UNSAFE_NAME_CHARACTERS = /[<>:"|?*\u0000-\u001f\u007f]/g;

const fail = (projectId: ProjectId, message: string, cause?: unknown) =>
  new ProjectContextError(
    cause === undefined ? { projectId, message } : { projectId, message, cause },
  );

const attempt = <A>(projectId: ProjectId, message: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => fail(projectId, message, cause) });

const contextDirectory = Effect.fn("ProjectContext.directory")(function* (projectId: ProjectId) {
  const folder = projectId.replaceAll(/[^\w.-]/gu, "_");

  if (/^\.+$/u.test(folder)) {
    return yield* fail(projectId, "This project id cannot name a context folder.");
  }

  const config = yield* ServerConfig.ServerConfig;

  return NodePath.join(config.stateDir, CONTEXT_FOLDER, folder);
});

/** One path segment, safe on every host; null when nothing usable is left. */
export function safeContextName(name: string): string | null {
  const cleaned = name.replace(UNSAFE_NAME_CHARACTERS, " ").replaceAll(/\s+/g, " ").trim();

  // Leading dots would hide the entry, and trailing dots or spaces are dropped on Windows.
  const trimmed = cleaned.replace(/^\.+/u, "").replace(/[. ]+$/u, "");

  return trimmed === "" ? null : trimmed.slice(0, 200);
}

/** Splits an uploaded file's path into safe segments, dropping `.` and `..`. */
export function safeContextRelativePath(relativePath: string): ReadonlyArray<string> | null {
  const segments = relativePath
    .split(/[/\\]+/u)
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..")
    .map(safeContextName);

  if (segments.length === 0 || segments.some((segment) => segment === null)) return null;

  // SAFETY: the null segments were rejected above.
  return segments as ReadonlyArray<string>;
}

const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );

/** `name`, or `name (2)`, `name (3)`... before the extension, whichever is free. */
async function freeName(directory: string, name: string, taken: ReadonlySet<string>) {
  const extension = NodePath.extname(name);
  const stem = extension === "" ? name : name.slice(0, -extension.length);

  for (let attempt = 1; ; attempt += 1) {
    const candidate = attempt === 1 ? name : `${stem} (${attempt})${extension}`;

    if (!taken.has(candidate) && !(await exists(NodePath.join(directory, candidate))))
      return candidate;
  }
}

async function folderSize(path: string): Promise<number> {
  let total = 0;

  for (const entry of await NodeFSP.readdir(path, { withFileTypes: true })) {
    const child = NodePath.join(path, entry.name);

    if (entry.isDirectory()) total += await folderSize(child);
    else if (entry.isFile()) total += (await NodeFSP.stat(child)).size;
  }

  return total;
}

async function readEntries(directory: string): Promise<ReadonlyArray<ProjectContextEntry>> {
  const names = await NodeFSP.readdir(directory).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return [];
    throw cause;
  });

  const entries = await Promise.all(
    names
      .filter((name) => !name.startsWith("."))
      .map(async (name): Promise<ProjectContextEntry | null> => {
        const path = NodePath.join(directory, name);
        const stat = await NodeFSP.lstat(path).catch(() => null);

        if (stat === null) return null;
        const modifiedAt = stat.mtime.toISOString();

        if (stat.isSymbolicLink()) {
          const target = await NodeFSP.readlink(path).catch(() => undefined);

          return target
            ? { name, kind: "link", modifiedAt, target }
            : { name, kind: "link", modifiedAt };
        }

        if (stat.isDirectory()) {
          const sizeBytes = await folderSize(path).catch(() => undefined);

          return sizeBytes === undefined
            ? { name, kind: "folder", modifiedAt }
            : { name, kind: "folder", modifiedAt, sizeBytes };
        }

        return stat.isFile() ? { name, kind: "file", modifiedAt, sizeBytes: stat.size } : null;
      }),
  );

  return entries
    .filter((entry): entry is ProjectContextEntry => entry !== null)
    .sort((left, right) => (right.modifiedAt ?? "").localeCompare(left.modifiedAt ?? ""));
}

const listIn = (projectId: ProjectId, directory: string) =>
  attempt(
    projectId,
    "Could not read the project's context.",
    async (): Promise<ProjectContextListResult> => ({
      directory,
      entries: await readEntries(directory),
    }),
  );

const ensureDirectory = (projectId: ProjectId, directory: string) =>
  attempt(projectId, "Could not create the project's context folder.", () =>
    NodeFSP.mkdir(directory, { recursive: true }),
  );

/** Lists the project's context, creating its folder so a clone can land there. */
export const list = Effect.fn("ProjectContext.list")(function* (projectId: ProjectId) {
  const directory = yield* contextDirectory(projectId);
  yield* ensureDirectory(projectId, directory);

  return yield* listIn(projectId, directory);
});

/** The context agents see, without creating anything; empty when the project has none. */
export const readForAgents = Effect.fn("ProjectContext.readForAgents")(function* (
  projectId: ProjectId,
) {
  const directory = yield* contextDirectory(projectId);

  return yield* listIn(projectId, directory);
});

async function moveFile(from: string, to: string) {
  try {
    await NodeFSP.rename(from, to);
  } catch (cause) {
    // SAFETY: Node's fs promises reject with ErrnoException; `code` is only compared.
    if ((cause as NodeJS.ErrnoException).code !== "EXDEV") throw cause;
    await NodeFSP.copyFile(from, to);
    await NodeFSP.rm(from, { force: true });
  }
}

export const addUploads = Effect.fn("ProjectContext.addUploads")(function* (
  input: ProjectContextAddUploadsInput,
) {
  const config = yield* ServerConfig.ServerConfig;
  const directory = yield* contextDirectory(input.projectId);
  yield* ensureDirectory(input.projectId, directory);

  const files: Array<{ readonly source: string; readonly segments: ReadonlyArray<string> }> = [];

  for (const file of input.files) {
    const segments = safeContextRelativePath(file.relativePath);

    if (segments === null) {
      return yield* fail(input.projectId, `"${file.relativePath}" is not a usable file name.`);
    }

    const source =
      parseThreadSegmentFromAttachmentId(file.attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT
        ? resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: file.attachmentId,
          })
        : null;

    if (source === null) {
      return yield* fail(
        input.projectId,
        `The upload of "${file.relativePath}" expired. Add it again.`,
      );
    }

    files.push({ source, segments });
  }

  yield* attempt(input.projectId, "Could not add the uploaded files.", async () => {
    // A folder upload keeps its layout; only its top-level name moves aside for an existing entry.
    const renamedTop = new Map<string, string>();
    const taken = new Set<string>();

    for (const { source, segments } of files) {
      const [top = "", ...rest] = segments;
      let freeTop = renamedTop.get(top);

      if (freeTop === undefined) {
        freeTop = await freeName(directory, top, taken);
        renamedTop.set(top, freeTop);
        taken.add(freeTop);
      }

      const target = NodePath.join(directory, freeTop, ...rest);
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      await moveFile(source, target);
      await NodeFSP.rm(`${source}.txt`, { force: true });
    }
  });

  return yield* listIn(input.projectId, directory);
});

export const addText = Effect.fn("ProjectContext.addText")(function* (
  input: ProjectContextAddTextInput,
) {
  const directory = yield* contextDirectory(input.projectId);
  const base = safeContextName(input.title);

  if (base === null) return yield* fail(input.projectId, "Give the text a usable title.");
  const name = NodePath.extname(base) === "" ? `${base}.md` : base;

  yield* ensureDirectory(input.projectId, directory);

  yield* attempt(input.projectId, "Could not save the text.", async () => {
    const free = await freeName(directory, name, new Set());
    await NodeFSP.writeFile(NodePath.join(directory, free), input.contents, { flag: "wx" });
  });

  return yield* listIn(input.projectId, directory);
});

export const linkFolder = Effect.fn("ProjectContext.linkFolder")(function* (
  input: ProjectContextLinkFolderInput,
) {
  const directory = yield* contextDirectory(input.projectId);

  if (!NodePath.isAbsolute(input.path)) {
    return yield* fail(input.projectId, "Pick a folder by its full path.");
  }

  const target = NodePath.resolve(input.path);

  const stat = yield* attempt(input.projectId, `${target} does not exist.`, () =>
    NodeFSP.stat(target),
  );

  if (!stat.isDirectory()) return yield* fail(input.projectId, `${target} is not a folder.`);

  const name = safeContextName(NodePath.basename(target)) ?? "folder";
  yield* ensureDirectory(input.projectId, directory);

  yield* attempt(input.projectId, "Could not link the folder.", async () => {
    const free = await freeName(directory, name, new Set());
    // Junctions need no elevation on Windows; other platforms ignore the type.
    await NodeFSP.symlink(target, NodePath.join(directory, free), "junction");
  });

  return yield* listIn(input.projectId, directory);
});

export const remove = Effect.fn("ProjectContext.remove")(function* (
  input: ProjectContextRemoveInput,
) {
  const directory = yield* contextDirectory(input.projectId);

  // Only a single entry name, exactly as listed, so nothing can resolve outside or to the folder.
  if (safeContextName(input.name) !== input.name || /[/\\]/u.test(input.name)) {
    return yield* fail(input.projectId, `"${input.name}" is not in this project's context.`);
  }

  const path = NodePath.join(directory, input.name);

  yield* attempt(input.projectId, `Could not remove "${input.name}".`, async () => {
    const stat = await NodeFSP.lstat(path).catch(() => null);

    if (stat === null) return;

    // Unlinking a linked folder leaves the folder itself alone.
    if (stat.isSymbolicLink()) await NodeFSP.unlink(path);
    else await NodeFSP.rm(path, { recursive: true, force: true });
  });

  return yield* listIn(input.projectId, directory);
});

async function linksInto(root: string, directory: string, skip: string): Promise<boolean> {
  const real = await NodeFSP.realpath(directory).catch(() => directory);

  const inside = (path: string) =>
    [directory, real].some((folder) => path === folder || path.startsWith(folder + NodePath.sep));

  for (const project of await NodeFSP.readdir(root).catch(() => [])) {
    if (project === skip) continue;

    const folder = NodePath.join(root, project);

    for (const name of await NodeFSP.readdir(folder).catch(() => [])) {
      const target = await NodeFSP.readlink(NodePath.join(folder, name)).catch(() => null);

      if (target !== null && inside(NodePath.resolve(folder, target))) return true;
    }
  }

  return false;
}

/**
 * Deletes a deleted project's context folder, unless another project linked it as context.
 * Linked folders are unlinked, never followed. Returns whether the folder is gone.
 */
export const removeAll = Effect.fn("ProjectContext.removeAll")(function* (projectId: ProjectId) {
  const directory = yield* contextDirectory(projectId);

  return yield* attempt(projectId, "Could not delete the project's context.", async () => {
    if (!(await exists(directory))) return true;

    if (await linksInto(NodePath.dirname(directory), directory, NodePath.basename(directory)))
      return false;

    for (const name of await NodeFSP.readdir(directory)) {
      const path = NodePath.join(directory, name);

      if ((await NodeFSP.lstat(path)).isSymbolicLink()) await NodeFSP.unlink(path);
    }

    await NodeFSP.rm(directory, { recursive: true, force: true });

    return true;
  });
});
