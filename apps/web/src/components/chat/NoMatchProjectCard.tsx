import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Predicate from "effect/Predicate";
import { useGT, useMessages } from "gt-react";
import { memo, useId, useState } from "react";

import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ParentProjectSelect } from "./ParentProjectSelect";

/** Offers to turn a chat into a project after Jev found no project for its first message. */
export const NoMatchProjectCard = memo(function NoMatchProjectCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  /** The thread has unfinished work, which the server refuses to move. */
  readonly busy: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const reasonId = useId();

  const createFromThread = useAtomCommand(projectEnvironment.createFromThread, {
    reportFailure: false,
  });

  const dismiss = useUiStateStore((state) => state.dismissNoMatchProjectCard);

  // null while the card only asks; a string once the user is naming the project.
  const [name, setName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [parentId, setParentId] = useState<ProjectId | null>(null);

  const environmentId = props.threadRef.environmentId;

  const trimmedName = name?.trim() ?? "";
  const canCreate = trimmedName !== "" && !props.busy && !creating;

  const create = async () => {
    if (!canCreate) return;

    setCreating(true);
    setError(null);

    const input = { threadId: props.threadRef.threadId, title: trimmedName };

    const result = await createFromThread({
      environmentId,
      input: parentId === null ? input : { ...input, parentProjectId: parentId },
    });

    // On success the thread leaves Chats and ChatView drops this card.
    if (Predicate.isTagged(result, "Success")) return;

    setCreating(false);

    if (!isAtomCommandInterrupted(result)) {
      setError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`);
    }
  };

  const cancel = () => {
    setName(null);
    setParentId(null);
    setError(null);
  };

  const busyReason = props.busy ? (
    <p id={reasonId} className="text-xs text-muted-foreground">
      {gt`Available when this turn finishes.`}
    </p>
  ) : null;

  return (
    <div className="chat-content-lane flex flex-col gap-2 py-2">
      <div
        role="group"
        className="flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-sm"
      >
        {name === null ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 break-words">
              <p className="text-foreground">{gt`No project matched`}</p>
              <p className="text-xs text-muted-foreground">
                {gt`Jev didn't find a project for this chat. Make it a project to keep its files together.`}
              </p>
              {busyReason}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => dismiss(scopedThreadKey(props.threadRef))}
              >
                {gt`Keep as chat`}
              </Button>
              <Button
                size="sm"
                disabled={props.busy}
                aria-describedby={props.busy ? reasonId : undefined}
                onClick={() => setName(props.title)}
              >
                {gt`Create project`}
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                autoFocus
                size="sm"
                aria-label={gt`Project name`}
                value={name}
                disabled={creating}
                onChange={(event) => setName(event.target.value)}
              />
              <div className="flex shrink-0 items-center gap-2">
                <Button size="sm" variant="outline" disabled={creating} onClick={cancel}>
                  {gt`Cancel`}
                </Button>
                <Button size="sm" type="submit" disabled={!canCreate}>
                  {gt`Create`}
                </Button>
              </div>
            </div>
            <ParentProjectSelect
              environmentId={environmentId}
              value={parentId}
              onChange={setParentId}
              disabled={creating}
            />
            {busyReason}
          </form>
        )}
        {error === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    </div>
  );
});
