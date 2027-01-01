import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrganizeChat,
  OrganizeEditInput,
  OrganizeGroup,
  OrganizeGroupId,
} from "@t3tools/contracts/organize";
import * as Predicate from "effect/Predicate";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useProjects } from "../../state/entities";
import {
  organizeEnvironment,
  useOrganizeBoard,
  useOrganizeBoardFailed,
} from "../../state/organize";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  chatTitle,
  DoneGroupCard,
  doneGroupDomId,
  LEAVE_IN_CHATS,
  LeaveInChatsTarget,
  OutcomeCard,
  ProposedGroupCard,
  proposedGroupDomId,
} from "./OrganizeGroupCard";
import { LoadFailed, SweepIntro, SweepLeftOut, SweepNotice, SweepProgress } from "./OrganizeIntro";
import {
  acceptOutcomes,
  groupLabel,
  moveTargets,
  organizeBlocker,
  organizePhase,
  organizeSections,
  orphanOutcomes,
  parentOptions,
  sweepReport,
  undoOutcome,
  type OrganizeOutcome,
} from "./organizePage.logic";

const REVIEW_SECTION = "organize-review";
const DONE_SECTION = "organize-done";
const INTRO = "organize-intro";

function RunAgainDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  return (
    <AlertDialog open={props.open} onOpenChange={props.onOpenChange}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Run Organize again?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              A new sweep replaces the open proposals and your edits to them. Groups and chats you
              dropped stay out.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button onClick={props.onConfirm}>
            <T>Run again</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** The board of one environment: what a sweep sends, its progress, the proposals and the done groups. */
export function OrganizeWorkspace(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props;
  const board = useOrganizeBoard(environmentId);
  const boardFailed = useOrganizeBoardFailed(environmentId);
  const previewResult = useAtomValue(organizeEnvironment.preview({ environmentId, input: {} }));
  const preview = AsyncResult.getOrElse(previewResult, () => null);
  const previewFailed = preview === null && AsyncResult.isFailure(previewResult);
  const projects = useProjects();
  const sweep = useAtomCommand(organizeEnvironment.sweep, { reportFailure: false });
  const edit = useAtomCommand(organizeEnvironment.edit, { reportFailure: false });
  const accept = useAtomCommand(organizeEnvironment.accept, { reportFailure: false });
  const undo = useAtomCommand(organizeEnvironment.undo, { reportFailure: false });
  const canSweep = useAtomValue(organizeEnvironment.sweep.permissionAtom(environmentId));
  const canEdit = useAtomValue(organizeEnvironment.edit.permissionAtom(environmentId));
  const canAccept = useAtomValue(organizeEnvironment.accept.permissionAtom(environmentId));
  const canUndo = useAtomValue(organizeEnvironment.undo.permissionAtom(environmentId));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingRerun, setConfirmingRerun] = useState(false);

  /** Where focus goes, the first that exists, once a board update takes the focused element away. */
  const focusAfter = useRef<ReadonlyArray<string>>([]);

  const [outcomes, setOutcomes] = useState<ReadonlyMap<OrganizeGroupId, OrganizeOutcome>>(
    () => new Map(),
  );

  const [dragging, setDragging] = useState<UniqueIdentifier | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  const hasUnseen = board?.groups.some((group) => group.unseen) ?? false;

  const markSeen = useEffectEvent(() => {
    void edit({ environmentId, input: { type: "markSeen" } });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server the user has seen the board's new groups, which clears the sidebar notice
  useEffect(() => {
    if (hasUnseen && canEdit) markSeen();
  }, [hasUnseen, canEdit]);

  const placeFocus = () => {
    const active = document.activeElement;

    if (focusAfter.current.length === 0 || (active !== null && active !== document.body)) return;

    const next = focusAfter.current
      .map((id) => document.getElementById(id))
      .find((element) => element !== null);

    if (next === undefined) return;
    next.focus();
    focusAfter.current = [];
  };

  const focusOnceGone = (ids: ReadonlyArray<string>) => {
    focusAfter.current = ids;
    placeFocus();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a board update unmounts the card that had focus, and DOM focus lives outside React
  useEffect(placeFocus);

  if (board === null) {
    return boardFailed ? <LoadFailed /> : <Spinner className="self-center" />;
  }

  const phase = organizePhase(board);
  const locked = phase.kind === "running" || busy;
  const editLocked = locked || !canEdit;
  const acceptLocked = locked || !canAccept;
  const { proposed, done } = organizeSections(board);
  const blocker = phase.kind === "running" ? null : organizeBlocker(board, preview);
  const report = sweepReport(board.sweep);
  const stopped = report?.stopped ?? null;
  const leftOut = report?.leftOut ?? 0;

  const labelOf = (group: OrganizeGroup) =>
    groupLabel(group, projects, environmentId) ?? gt`Unknown project`;

  const parents = parentOptions(projects, environmentId);
  const orphans = orphanOutcomes(outcomes.values(), board);
  const untitled = gt`Untitled chat`;

  const chatsByDragId = new Map<
    UniqueIdentifier,
    { readonly chat: OrganizeChat; readonly groupId: OrganizeGroupId }
  >(
    proposed.flatMap((group) =>
      group.chats.map((chat) => [chat.threadId, { chat, groupId: group.id }] as const),
    ),
  );

  const dropTargets = new Map<UniqueIdentifier, OrganizeGroupId | null>([
    ...proposed.map((group) => [group.id, group.id] as const),
    [LEAVE_IN_CHATS, null],
  ]);

  const draggedChat = dragging === null ? undefined : chatsByDragId.get(dragging)?.chat;

  const settle = <A, E>(result: AtomCommandResult<A, E>): A | null => {
    if (Predicate.isTagged(result, "Success")) return result.value;

    if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }

    return null;
  };

  const start = () => {
    setError(null);
    focusAfter.current = [];
  };

  /** Resolves false when the server refused the edit. */
  const runEdit = async (input: OrganizeEditInput, focusIds: ReadonlyArray<string> = []) => {
    start();
    const succeeded = settle(await edit({ environmentId, input })) !== null;

    if (succeeded) focusOnceGone(focusIds);

    return succeeded;
  };

  const recordOutcomes = (next: ReadonlyArray<OrganizeOutcome>) =>
    setOutcomes((current) => {
      const merged = new Map(current);

      for (const outcome of next) merged.set(outcome.group.id, outcome);

      return merged;
    });

  const runAccept = async (groups: ReadonlyArray<OrganizeGroup>) => {
    start();
    setBusy(true);

    const result = settle(
      await accept({ environmentId, input: { groupIds: groups.map((group) => group.id) } }),
    );

    setBusy(false);

    if (result === null) return;
    recordOutcomes(acceptOutcomes(result, groups));

    focusOnceGone([
      ...(groups.length === 1 ? groups.map((group) => doneGroupDomId(group.id)) : []),
      DONE_SECTION,
      REVIEW_SECTION,
      INTRO,
    ]);
  };

  const runUndo = async (group: OrganizeGroup) => {
    start();
    setBusy(true);
    const result = settle(await undo({ environmentId, input: { groupId: group.id } }));
    setBusy(false);

    if (result === null) return;
    recordOutcomes([undoOutcome(group, result)]);
    focusOnceGone([doneGroupDomId(group.id), DONE_SECTION, REVIEW_SECTION, INTRO]);
  };

  const runSweep = async () => {
    start();
    setBusy(true);
    settle(await sweep({ environmentId, input: {} }));
    setBusy(false);
  };

  const moveChat = (chat: OrganizeChat, from: OrganizeGroupId, to: OrganizeGroupId | null) =>
    void runEdit({ type: "moveChat", threadId: chat.threadId, toGroupId: to }, [
      proposedGroupDomId(to ?? from),
      REVIEW_SECTION,
      INTRO,
    ]);

  const dropGroup = (group: OrganizeGroup) => {
    const index = proposed.indexOf(group);
    const neighbour = proposed[index + 1] ?? proposed[index - 1];

    void runEdit({ type: "reject", groupId: group.id }, [
      ...(neighbour === undefined ? [] : [proposedGroupDomId(neighbour.id)]),
      REVIEW_SECTION,
      INTRO,
    ]);
  };

  return (
    <div className="flex flex-col gap-6">
      {phase.kind === "running" ? (
        <SweepProgress checked={phase.checked} total={phase.total} />
      ) : null}
      {blocker === null && stopped === null ? null : (
        <SweepNotice
          blocker={blocker}
          stopped={stopped}
          keptGroups={stopped !== null && proposed.length > 0}
        />
      )}
      {leftOut > 0 ? <SweepLeftOut leftOut={leftOut} /> : null}
      {phase.kind === "intro" ? (
        <SweepIntro
          preview={preview}
          previewFailed={previewFailed}
          nothingToReview={board.sweep !== null}
          leftOutReported={leftOut > 0}
          canStart={canSweep && !busy}
          onStart={() => void runSweep()}
        />
      ) : null}
      {error === null ? null : (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {proposed.length === 0 ? null : (
        <DndContext
          sensors={sensors}
          collisionDetection={pointerWithin}
          accessibility={{
            screenReaderInstructions: {
              draggable: gt`To move a chat with the keyboard, use its Move to menu.`,
            },
            announcements: {
              onDragStart: () => undefined,
              onDragOver: () => undefined,
              onDragEnd: () => undefined,
              onDragCancel: () => undefined,
            },
          }}
          onDragStart={({ active }) => setDragging(active.id)}
          onDragCancel={() => setDragging(null)}
          onDragEnd={({ active, over }) => {
            setDragging(null);
            const source = chatsByDragId.get(active.id);
            const toGroupId = over === null ? undefined : dropTargets.get(over.id);

            if (source === undefined || toGroupId === undefined || toGroupId === source.groupId) {
              return;
            }

            moveChat(source.chat, source.groupId, toGroupId);
          }}
        >
          <section
            id={REVIEW_SECTION}
            tabIndex={-1}
            aria-labelledby={`${REVIEW_SECTION}-title`}
            className="flex flex-col gap-3 outline-none"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id={`${REVIEW_SECTION}-title`}
                className="flex-1 text-sm font-medium text-muted-foreground"
              >
                {gt`${plural({ count: proposed.length }, { one: part`${{ count: proposed.length }} group to review`, other: part`${{ count: proposed.length }} groups to review` })}`}
              </h2>
              {preview?.readiness === "ready" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked || !canSweep}
                  onClick={() => setConfirmingRerun(true)}
                >
                  <T>Run again</T>
                </Button>
              ) : null}
              <Button size="sm" disabled={acceptLocked} onClick={() => void runAccept(proposed)}>
                <T>Accept all</T>
              </Button>
            </div>
            {proposed.map((group) => (
              <ProposedGroupCard
                key={group.id}
                group={group}
                label={labelOf(group)}
                editLocked={editLocked}
                acceptLocked={acceptLocked}
                parentOptions={parents}
                targets={moveTargets(proposed, group.id, labelOf)}
                outcome={outcomes.get(group.id)}
                onAccept={() => void runAccept([group])}
                onDrop={() => dropGroup(group)}
                onRename={(name) => runEdit({ type: "rename", groupId: group.id, name })}
                onSetParent={(parentProjectId) =>
                  void runEdit({ type: "setParent", groupId: group.id, parentProjectId })
                }
                onMove={(chat, toGroupId) => moveChat(chat, group.id, toGroupId)}
              />
            ))}
            <LeaveInChatsTarget locked={editLocked} />
          </section>
          <DragOverlay dropAnimation={null}>
            {draggedChat === undefined ? null : (
              <div
                data-testid="organize-drag-overlay"
                className="rounded-md border border-border bg-popover px-2 py-1 text-sm shadow-md"
              >
                {chatTitle(draggedChat.title, untitled)}
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}
      {done.length === 0 && orphans.length === 0 ? null : (
        <section
          id={DONE_SECTION}
          tabIndex={-1}
          aria-labelledby={`${DONE_SECTION}-title`}
          className="flex flex-col gap-3 outline-none"
        >
          <h2 id={`${DONE_SECTION}-title`} className="text-sm font-medium text-muted-foreground">
            {gt({ context: "accepted Organize groups" })`Done`}
          </h2>
          {done.map((group) => (
            <DoneGroupCard
              key={group.id}
              group={group}
              label={labelOf(group)}
              locked={busy || !canUndo}
              outcome={outcomes.get(group.id)}
              onUndo={() => void runUndo(group)}
            />
          ))}
          {orphans.map((outcome) => (
            <OutcomeCard key={outcome.group.id} label={labelOf(outcome.group)} outcome={outcome} />
          ))}
        </section>
      )}
      <RunAgainDialog
        open={confirmingRerun}
        onOpenChange={setConfirmingRerun}
        onConfirm={() => {
          setConfirmingRerun(false);
          void runSweep();
        }}
      />
    </div>
  );
}
