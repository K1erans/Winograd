import {
  CommandId,
  MessageId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationMessageContext,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  deriveThreadTitleSeed,
  threadTitleTextFromPrompt,
  type StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import type { Types } from "effect";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { trimCutPrefix } from "@t3tools/shared/String";
import { msg, plural, part } from "gt-react-native";

import { m, type MessageResolver } from "../i18n/messages";
import type { UploadedMobileAttachment } from "./attachmentUpload";

export interface ProjectThreadStartTurnSpec {
  readonly projectId: ProjectId;
  readonly projectCwd: string;
  readonly threadId: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly createdAt: string;
  readonly text: string;
  readonly titleText?: string;
  readonly context?: OrchestrationMessageContext;
  readonly uploadedAttachments: ReadonlyArray<UploadedMobileAttachment | ChatAttachment>;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly workspaceMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin: boolean;
  /** Tracked repositories a new worktree takes, by path; absent leaves the choice to the server. */
  readonly worktreeRepositories?: ReadonlyArray<string>;
  readonly worktreeBranchName: string;
}

type WorktreePreparation = NonNullable<
  NonNullable<StartThreadTurnInput["bootstrap"]>["prepareWorktree"]
>;

function worktreePreparation(spec: ProjectThreadStartTurnSpec) {
  const preparation: Types.Mutable<WorktreePreparation> = {
    projectCwd: spec.projectCwd,
    // The launch needs a base ref; the server ignores it for a plain project folder.
    baseBranch: spec.branch ?? "HEAD",
    branch: spec.worktreeBranchName,
  };

  if (spec.startFromOrigin) preparation.startFromOrigin = true;

  if (spec.worktreeRepositories !== undefined) {
    preparation.repositories = spec.worktreeRepositories.map((path) => ({ path }));
  }

  return preparation;
}

export function buildProjectThreadStartTurnInput(spec: ProjectThreadStartTurnSpec) {
  const title = deriveThreadTitleSeed(
    { text: spec.titleText ?? spec.text, attachments: spec.uploadedAttachments },
    m,
  );

  const isWorktree = spec.workspaceMode === "worktree";

  const createThread = {
    projectId: spec.projectId,
    title,
    modelSelection: spec.modelSelection,
    runtimeMode: spec.runtimeMode,
    interactionMode: spec.interactionMode,
    branch: spec.branch,
    worktreePath: isWorktree ? null : spec.worktreePath,
    createdAt: spec.createdAt,
  };

  return {
    commandId: CommandId.make(spec.commandId),
    creationSource: "mobile" as const,
    threadId: ThreadId.make(spec.threadId),
    message: spec.context
      ? {
          messageId: MessageId.make(spec.messageId),
          role: "user" as const,
          text: spec.text,
          context: spec.context,
          attachments: spec.uploadedAttachments,
        }
      : {
          messageId: MessageId.make(spec.messageId),
          role: "user" as const,
          text: spec.text,
          attachments: spec.uploadedAttachments,
        },
    modelSelection: spec.modelSelection,
    titleSeed: title,
    runtimeMode: spec.runtimeMode,
    interactionMode: spec.interactionMode,
    bootstrap: isWorktree
      ? { createThread, prepareWorktree: worktreePreparation(spec), runSetupScript: true }
      : { createThread },
    createdAt: spec.createdAt,
  };
}

export function deriveThreadTitleFromPrompt(value: string, resolve: MessageResolver = m): string {
  const title = threadTitleTextFromPrompt(value, resolve) || resolve(msg("New thread"));

  if (title.length <= 72) return title;
  const end = splitsSurrogatePair(title, 69) ? 68 : 69;

  return `${trimCutPrefix(title.slice(0, end), title.slice(end))}...`;
}

/** Titles a new task the server has not created yet; one with only attachments shows their count. */
export function deriveUnsentThreadTitle(
  input: { readonly text: string; readonly attachments: ReadonlyArray<unknown> },
  resolve: MessageResolver = m,
): string {
  if (input.text.trim().length > 0 || input.attachments.length === 0) {
    return deriveThreadTitleFromPrompt(input.text, resolve);
  }

  return resolve(
    msg`${plural(
      { count: input.attachments.length },
      {
        one: part`${{ count: input.attachments.length }} attachment`,
        other: part`${{ count: input.attachments.length }} attachments`,
      },
    )}`,
  );
}
