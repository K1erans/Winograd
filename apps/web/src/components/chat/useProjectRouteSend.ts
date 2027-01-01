import { type M, msg, useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2CodingConfirmation } from "@t3tools/contracts/orchestrationV2";
import type { ProjectRouteResult } from "@t3tools/contracts/project";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ProjectRouteNotice,
  type ProjectRouteTarget,
  withProjectRoute,
} from "@t3tools/client-runtime/project-routing";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import * as Predicate from "effect/Predicate";
import { newMessageId } from "~/lib/utils";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProject, readProjects } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { recordPromptSent } from "../GitHubStarPrompt";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  boundAttachmentIds,
  type ComposerSendSnapshot,
  deriveComposerSendTitle,
  withMessageContext,
} from "../ChatView.logic";
import {
  draftProjectRoutePendingAtom,
  draftSendState,
  type prepareTurnAttachments,
  restoreComposerDraft,
  startFanoutThread,
} from "./chatViewSend";
import type { useLocalDispatchState } from "./useLocalDispatchState";

// A transport guard: the server bounds Jev itself, this only keeps a lost connection from holding a send.
const ROUTE_REQUEST_TIMEOUT_MS = 6_000;

/** A project the app may start a New chat in: in this environment, real, not archived. */
export function isRoutableProject(project: EnvironmentProject, environmentId: EnvironmentId) {
  return (
    project.environmentId === environmentId && project.isScratch !== true && !project.archivedAt
  );
}

export function knownRoutableProjectIds(environmentId: EnvironmentId): Set<ProjectId> {
  return new Set(
    readProjects()
      .filter((project) => isRoutableProject(project, environmentId))
      .map((project) => project.id),
  );
}

const NOTICE_DESCRIPTIONS = {
  disabled: msg(
    "Auto-routing isn't set up. Turn on Jev in Settings → Chat to route new chats to a project.",
  ),
  missingKey: msg("Add a TypeSafe API key in Settings → Chat to route chats with Jev."),
  keyRejected: msg(
    "Your message was sent as a chat. Update the key to route new chats to projects.",
  ),
  unavailable: msg("Jev couldn't pick a project in time."),
} satisfies Record<ProjectRouteNotice, string>;

/** Why an Auto send went out as a chat. A cause the user can fix links to the routing setting. */
export function notifyProjectRouteNotice(
  notice: ProjectRouteNotice,
  environmentId: EnvironmentId,
  navigate: ReturnType<typeof useNavigate>,
  m: M,
) {
  const rejected = notice === "keyRejected";

  const toast = stackedThreadToast({
    type: rejected ? "error" : "info",
    title: rejected ? m(msg("TypeSafe rejected the API key")) : m(msg("Sent as a chat")),
    description: m(NOTICE_DESCRIPTIONS[notice]),
    ...(notice !== "unavailable" && {
      actionProps: {
        children: m(msg("Open settings")),
        onClick: () => {
          toastManager.close(toastId);
          void navigate({
            to: "/settings/chat",
            search: { machine: environmentId },
            hash: notice === "disabled" ? "project-routing" : "project-routing-api-key",
            hashScrollIntoView: false,
          });
        },
      },
    }),
  });

  const toastId = toastManager.add(
    rejected
      ? {
          ...toast,
          id: `project-routing-key-rejected:${environmentId}`,
          timeout: 0,
          data: { ...toast.data, hideCopyButton: true },
        }
      : toast,
  );
}

export interface ProjectSendTarget extends ProjectRouteTarget {
  readonly runtimeMode: RuntimeMode;
  /** Set while the project is unconfirmed: the thread's first turn waits for the user's answer. */
  readonly codingConfirmation?: OrchestrationV2CodingConfirmation;
}

interface ProjectRouteSendInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
}

/**
 * Asks Jev which project a New chat's first message is about, and starts that message as a
 * thread there. A failed question is a chat, never a lost message; a failed start brings the
 * prompt back like a failed multiple-model send.
 */
export function useProjectRouteSend(input: ProjectRouteSendInput) {
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    promptRef,
    resetLocalDispatch,
    setThreadError,
  } = input;

  const navigate = useNavigate();
  const m = useMessages();
  const routeProjects = useAtomCommand(projectEnvironment.route, { reportFailure: false });

  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const pendingAtom = draftProjectRoutePendingAtom(routeThreadKey);

  const { sendInFlight: sendInFlightRef, uncertainSubmissions: uncertainSubmissionsRef } =
    draftSendState(routeThreadKey);

  const requestRoute = async (message: string): Promise<ProjectRouteResult> => {
    appAtomRegistry.set(pendingAtom, true);

    const result = await routeProjects(
      { environmentId, input: { message } },
      { signal: AbortSignal.timeout(ROUTE_REQUEST_TIMEOUT_MS) },
    ).finally(() => appAtomRegistry.set(pendingAtom, false));

    return Predicate.isTagged(result, "Success")
      ? result.value
      : { matches: [], skipped: "unavailable" };
  };

  const sendToProject = async ({
    threadId,
    target,
    modelSelection,
    messageText,
    sendSnapshot,
    createdAt,
    attachmentsPromise,
    usesAttachmentUploads,
    readFileBlockReason,
    buildOutgoingMessageContext,
    isCurrentSend,
    draftChangedDuringPreparation,
  }: {
    readonly threadId: ThreadId;
    readonly target: ProjectSendTarget;
    readonly modelSelection: ModelSelection;
    readonly messageText: string;
    readonly sendSnapshot: ComposerSendSnapshot;
    readonly createdAt: string;
    readonly attachmentsPromise: ReturnType<typeof prepareTurnAttachments>;
    readonly usesAttachmentUploads: boolean;
    readonly readFileBlockReason: () => string | null;
    readonly buildOutgoingMessageContext: (
      attachmentIds: ReadonlyArray<string>,
    ) => ReturnType<typeof buildMessageContext>;
    /** False once a newer send from this composer started. */
    readonly isCurrentSend: () => boolean;
    readonly draftChangedDuringPreparation: () => boolean;
  }) => {
    const { attachments: attachmentsSnapshot } = sendSnapshot;
    let sent = false;
    let clearedDraft = false;
    let canRestoreDraft = () => false;

    // Only a composer still on this draft follows its message; anyone who moved on stays put.
    const openStartedThread = (startedThreadId: ThreadId) =>
      currentRouteThreadKeyRef.current === routeThreadKey
        ? navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(environmentId, startedThreadId)),
          })
        : Promise.resolve();

    const sendResult = await settlePromise(async () => {
      const attachments = await attachmentsPromise;

      if (draftChangedDuringPreparation())
        throw new Error(
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
      const fileBlockReason = readFileBlockReason();

      if (fileBlockReason !== null) throw new Error(fileBlockReason);

      const context = buildOutgoingMessageContext(
        boundAttachmentIds(attachments, attachmentsSnapshot),
      );

      const title = deriveComposerSendTitle(sendSnapshot);
      clearComposerDraftContent(composerDraftTarget);

      if (currentRouteThreadKeyRef.current === routeThreadKey) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }

      clearedDraft = true;

      const clearedDraftSnapshot = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);

      canRestoreDraft = () =>
        currentRouteThreadKeyRef.current === routeThreadKey &&
        isCurrentSend() &&
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
          clearedDraftSnapshot;
      setThreadError(threadId, null);

      const projectTitle =
        readProject(scopeProjectRef(environmentId, target.projectId))?.title ??
        m(msg("this project"));

      const used: ThreadId[] = [];

      const started = await startFanoutThread({
        retryKey: JSON.stringify([
          "project-route",
          routeThreadKey,
          target.projectId,
          messageText,
          // Context IDs survive draft restoration and attachment re-uploads.
          context?.records.map((record) => record.contextId) ?? [],
        ]),
        model: projectTitle,
        failureTitle: m(msg`Could not start in ${{ project: projectTitle }}`),
        uncertainSubmissions: uncertainSubmissionsRef.current,
        start: (targetThreadId) => {
          used.push(targetThreadId);

          return startThreadTurn({
            environmentId,
            input: {
              threadId: targetThreadId,
              message: {
                messageId: newMessageId(),
                role: "user",
                attachments,
                ...withMessageContext({
                  text: messageText,
                  context:
                    target.route.kind === "jev"
                      ? withProjectRoute(context, target.route.score)
                      : context,
                }),
              },
              modelSelection,
              titleSeed: title,
              runtimeMode: target.runtimeMode,
              interactionMode: DEFAULT_INTERACTION_MODE,
              codingConfirmation: target.codingConfirmation,
              bootstrap: {
                createThread: {
                  projectId: target.projectId,
                  title,
                  modelSelection,
                  runtimeMode: target.runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  branch: null,
                  worktreePath: null,
                  createdAt,
                },
              },
              createdAt,
            },
          });
        },
        openThread: (openedThreadId) => void openStartedThread(openedThreadId),
      });

      const startedThreadId = used.at(-1);

      if (!started || startedThreadId === undefined) return;
      sent = true;

      if (usesAttachmentUploads) releaseDraftAttachments(attachmentsSnapshot);
      void recordPromptSent(environmentId);

      // The empty New chat draft has nothing left to hold; leaving it only after the route moved
      // on keeps the draft route from seeing its session vanish.
      await Promise.allSettled([openStartedThread(startedThreadId)]);

      if (
        draftId &&
        !composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        )
      ) {
        useComposerDraftStore.getState().clearDraftThread(draftId);
      }
    });

    const failed = Predicate.isTagged(sendResult, "Failure");

    if (failed) {
      setThreadError(
        threadId,
        thrownErrorMessage(squashAtomCommandFailure(sendResult), m) ??
          m(msg("Failed to send messages.")),
      );
    }

    if ((failed || !sent) && clearedDraft) {
      const restoreFailedDraft = () => {
        restoreComposerDraft(composerDraftTarget, sendSnapshot);

        if (composerRef.current && currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = sendSnapshot.draftText;
          composerRef.current.resetCursorState({
            cursor: collapseExpandedComposerCursor(
              sendSnapshot.draftText,
              sendSnapshot.draftText.length,
            ),
            prompt: sendSnapshot.draftText,
            detectTrigger: true,
          });
        }
      };

      if (canRestoreDraft() && composerRef.current) {
        restoreFailedDraft();
      } else {
        const recoveryToastId = toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("A background prompt could not be sent")),
            description: m(
              msg(
                "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
              ),
            ),
            timeout: 0,
            actionProps: {
              children: m(msg("Restore prompt")),
              onClick: () => {
                if (
                  !draftId ||
                  !useComposerDraftStore.getState().getDraftSession(draftId) ||
                  sendInFlightRef.current ||
                  composerDraftHasUserContent(
                    useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                  )
                ) {
                  toastManager.update(recoveryToastId, {
                    description: m(
                      msg(
                        "Return to the original draft and send or clear its current prompt before restoring.",
                      ),
                    ),
                  });

                  return;
                }

                restoreFailedDraft();
                void navigate({ to: "/draft/$draftId", params: { draftId } });
                toastManager.close(recoveryToastId);
              },
            },
          }),
        );
      }
    }

    sendInFlightRef.current = false;
    resetLocalDispatch();
  };

  return { requestRoute, sendToProject };
}
