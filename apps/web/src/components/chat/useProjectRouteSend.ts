import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProjectRouteResult,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ProjectRouteNotice,
  type ProjectRoutePlan,
  projectRouteMessage,
  withProjectRoute,
} from "@t3tools/client-runtime/project-routing";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { Predicate } from "effect";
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

export type ProjectsRoutePlan = Extract<ProjectRoutePlan, { readonly kind: "projects" }>;

/** The client's usable projects in an environment: real, not archived. */
export function knownRoutableProjectIds(environmentId: EnvironmentId): Set<ProjectId> {
  return new Set(
    readProjects().flatMap((project) =>
      project.environmentId === environmentId && project.isScratch !== true && !project.archivedAt
        ? [project.id]
        : [],
    ),
  );
}

const NOTICE_DESCRIPTIONS = {
  missingKey: msg("Add a TypeSafe API key in Settings → Chat to route chats with Jev."),
  keyRejected: msg("TypeSafe rejected the API key. Check it in Settings → Chat."),
  unavailable: msg("Jev couldn't pick a project in time."),
} satisfies Record<ProjectRouteNotice, ReturnType<typeof msg>>;

export function notifyProjectRouteNotice(notice: ProjectRouteNotice) {
  toastManager.add(
    stackedThreadToast({
      type: "info",
      title: m(msg("Sent as a chat")),
      description: m(NOTICE_DESCRIPTIONS[notice]),
    }),
  );
}

interface ProjectRouteSendInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly runtimeMode: RuntimeMode;
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
}

/**
 * Asks Jev which projects a New chat's first message is about, and starts that message as a
 * thread in each of them. A failed question is a chat, never a lost message; when every start
 * fails the prompt comes back like a failed multiple-model send.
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
    runtimeMode,
    resetLocalDispatch,
    setThreadError,
  } = input;

  const navigate = useNavigate();
  const routeProjects = useAtomCommand(projectEnvironment.route, { reportFailure: false });

  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const pendingAtom = draftProjectRoutePendingAtom(routeThreadKey);

  const { sendInFlight: sendInFlightRef, uncertainSubmissions: uncertainSubmissionsRef } =
    draftSendState(routeThreadKey);

  const requestRoute = async (text: string): Promise<ProjectRouteResult> => {
    const message = projectRouteMessage(text);

    if (message === null) return { matches: [] };
    appAtomRegistry.set(pendingAtom, true);

    const result = await routeProjects(
      { environmentId, input: { message } },
      { signal: AbortSignal.timeout(ROUTE_REQUEST_TIMEOUT_MS) },
    ).finally(() => appAtomRegistry.set(pendingAtom, false));

    return Predicate.isTagged(result, "Success")
      ? result.value
      : { matches: [], skipped: "unavailable" };
  };

  const sendToProjects = async ({
    threadId,
    plan,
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
    readonly plan: ProjectsRoutePlan;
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
    const matches = [plan.primary, ...plan.others];
    const startedThreadIds = new Map<ProjectId, ThreadId>();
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

    const navigations: Promise<unknown>[] = [];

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

      await Promise.all(
        matches.map(async (match) => {
          const projectTitle =
            readProject(scopeProjectRef(environmentId, match.projectId))?.title ??
            m(msg("this project"));

          const used: ThreadId[] = [];

          const started = await startFanoutThread({
            retryKey: JSON.stringify([
              "project-route",
              routeThreadKey,
              match.projectId,
              messageText,
              // Context IDs survive draft restoration and attachment re-uploads.
              context?.records.map((record) => record.contextId) ?? [],
            ]),
            model: projectTitle,
            failureTitle: m(msg("Could not start in {project}", { project: projectTitle })),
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
                      context: withProjectRoute(context, match.score),
                    }),
                  },
                  modelSelection,
                  titleSeed: title,
                  runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  bootstrap: {
                    createThread: {
                      projectId: match.projectId,
                      title,
                      modelSelection,
                      runtimeMode,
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

          const usedThreadId = used.at(-1);

          if (!started || usedThreadId === undefined) return;
          startedThreadIds.set(match.projectId, usedThreadId);

          if (match === plan.primary) navigations.push(openStartedThread(usedThreadId));
        }),
      );

      if (startedThreadIds.size === 0) return;

      const bestStarted = matches.flatMap((match) => startedThreadIds.get(match.projectId) ?? []);

      if (navigations.length === 0 && bestStarted[0]) {
        navigations.push(openStartedThread(bestStarted[0]));
      }

      const alsoStarted =
        startedThreadIds.size - (startedThreadIds.has(plan.primary.projectId) ? 1 : 0);

      if (alsoStarted > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: m(
              msg(
                "{count, plural, one {Jev also started it in {count} other project} other {Jev also started it in {count} other projects}}",
                { count: alsoStarted },
              ),
            ),
          }),
        );
      }

      if (usesAttachmentUploads) releaseDraftAttachments(attachmentsSnapshot);
      void recordPromptSent(environmentId);

      // The empty New chat draft has nothing left to hold; leaving it only after the route moved
      // on keeps the draft route from seeing its session vanish.
      await Promise.allSettled(navigations);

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

    if ((failed || startedThreadIds.size === 0) && clearedDraft) {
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

  return { requestRoute, sendToProjects };
}
