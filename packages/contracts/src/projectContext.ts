import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const PROJECT_CONTEXT_NAME_MAX_LENGTH = 255;
const PROJECT_CONTEXT_RELATIVE_PATH_MAX_LENGTH = 1024;
const PROJECT_CONTEXT_TEXT_MAX_LENGTH = 1_000_000;
export const PROJECT_CONTEXT_MAX_UPLOADS = 500;

/** A file or folder the user added to a project's context, or a link to a folder on the host. */
export const ProjectContextEntry = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_CONTEXT_NAME_MAX_LENGTH)),
  kind: Schema.Literals(["file", "folder", "link"]),
  sizeBytes: Schema.optional(NonNegativeInt),
  /** The linked folder, for `link` entries. */
  target: Schema.optional(Schema.String),
  modifiedAt: Schema.NullOr(IsoDateTime),
});

export type ProjectContextEntry = typeof ProjectContextEntry.Type;

export const ProjectContextListInput = Schema.Struct({ projectId: ProjectId });

export type ProjectContextListInput = typeof ProjectContextListInput.Type;

export const ProjectContextListResult = Schema.Struct({
  /** The folder on the host that holds this project's context. */
  directory: TrimmedNonEmptyString,
  entries: Schema.Array(ProjectContextEntry),
});

export type ProjectContextListResult = typeof ProjectContextListResult.Type;

export const ProjectContextAddUploadsInput = Schema.Struct({
  projectId: ProjectId,
  /** Uploaded attachments to move in; a folder upload keeps each file's path inside the folder. */
  files: Schema.Array(
    Schema.Struct({
      attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      relativePath: TrimmedNonEmptyString.check(
        Schema.isMaxLength(PROJECT_CONTEXT_RELATIVE_PATH_MAX_LENGTH),
      ),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(PROJECT_CONTEXT_MAX_UPLOADS)),
});

export type ProjectContextAddUploadsInput = typeof ProjectContextAddUploadsInput.Type;

export const ProjectContextAddTextInput = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  contents: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PROJECT_CONTEXT_TEXT_MAX_LENGTH),
  ),
});

export type ProjectContextAddTextInput = typeof ProjectContextAddTextInput.Type;

export const ProjectContextLinkFolderInput = Schema.Struct({
  projectId: ProjectId,
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});

export type ProjectContextLinkFolderInput = typeof ProjectContextLinkFolderInput.Type;

export const ProjectContextRemoveInput = Schema.Struct({
  projectId: ProjectId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_CONTEXT_NAME_MAX_LENGTH)),
});

export type ProjectContextRemoveInput = typeof ProjectContextRemoveInput.Type;

export class ProjectContextError extends Schema.TaggedError<ProjectContextError>()(
  "ProjectContextError",
  {
    projectId: ProjectId,
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
