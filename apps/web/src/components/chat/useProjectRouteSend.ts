import { msg, part, plural } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2CodingConfirmation,
  type ProjectId,
  type ProjectRouteResult,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ProjectRouteNotice,
  type ProjectRouteTarget,
  withProjectRoute,
} from "@t3tools/client-runtime/project-routing";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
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
import { getClientSettings } from "../../hooks/useSettings";
import { readLastUsedProjectKey, resolveDefaultProjectRef } from "../../hooks/useHandleNewThread";
import { useUiStateStore } from "../../uiStateStore";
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

function routableProjects(environmentId: EnvironmentId) {
  return readProjects().filter((project) => isRoutableProject(project, environmentId));
}

export function knownRoutableProjectIds(environmentId: EnvironmentId): Set<ProjectId> {
  return new Set(routableProjects(environmentId).map((project) => project.id));
}

/** The project a New click would have chosen in this environment: the last used, else the first in sidebar order. */
export function readFallbackProjectId(environmentId: EnvironmentId): ProjectId | null {
  return (
    resolveDefaultProjectRef(
      routableProjects(environmentId),
      useUiStateStore.getState().projectOrder,
      readLastUsedProjectKey(),
      true,
      selectProjectGroupingSettings(getClientSettings()),
    )?.projectId ?? null
  );
}

const NOTICE_DESCRIPTIONS = {
  missingKey: msg("Add a TypeSafe API key in Settings → Chat to route chats with Jev."),
  keyRejected: msg("TypeSafe rejected the API key. Check it in Settings → Chat."),
  unavailable: msg("Jev couldn't pick a project in time."),
} satisfies Record<ProjectRouteNotice, string>;

/** Why Jev did not decide: the message went to a chat, or to the project named by `startedIn`. */
export function notifyProjectRouteNotice(notice: ProjectRouteNotice, startedIn: string | null) {
  toastManager.add(
    stackedThreadToast({
      type: "info",
      title:
        startedIn === null
          ? m(msg("Sent as a chat"))
          : m(msg`Started in ${{ project: startedIn }}`),
      description: m(NOTICE_DESCRIPTIONS[notice]),
    }),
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

  const sendToProjects = async ({
    threadId,
    targets,
    notice,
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
    /** Best first; the first one opens. */
    readonly targets: readonly [ProjectSendTarget, ...ProjectSendTarget[]];
    /** Why Jev did not decide, reported once a thread started. */
    readonly notice: ProjectRouteNotice | null;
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
    const [primary] = targets;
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
        targets.map(async (target) => {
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

          const usedThreadId = used.at(-1);

          if (!started || usedThreadId === undefined) return;
          startedThreadIds.set(target.projectId, usedThreadId);

          if (target === primary) navigations.push(openStartedThread(usedThreadId));
        }),
      );

      if (startedThreadIds.size === 0) return;

      const bestStarted = targets.flatMap((target) => startedThreadIds.get(target.projectId) ?? []);

      if (navigations.length === 0 && bestStarted[0]) {
        navigations.push(openStartedThread(bestStarted[0]));
      }

      const alsoStarted =
        primary.route.kind !== "jev"
          ? 0
          : startedThreadIds.size - (startedThreadIds.has(primary.projectId) ? 1 : 0);

      if (notice !== null) {
        const startedProject = targets.find((target) => startedThreadIds.has(target.projectId));

        notifyProjectRouteNotice(
          notice,
          readProject(
            scopeProjectRef(environmentId, startedProject?.projectId ?? primary.projectId),
          )?.title ?? m(msg("this project")),
        );
      }

      if (alsoStarted > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: m(
              msg`${plural(
                { count: alsoStarted },
                {
                  one: part`Jev also started it in ${{ count: alsoStarted }} other project`,
                  other: part`Jev also started it in ${{ count: alsoStarted }} other projects`,
                },
              )}`,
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
