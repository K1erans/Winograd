import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Predicate from "effect/Predicate";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { closeTurnIntoProjectDialog, turnIntoProjectDialogAtom } from "../../state/threadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { ParentProjectSelect } from "./ParentProjectSelect";

export function TurnIntoProjectDialogHost() {
  const thread = useAtomValue(turnIntoProjectDialogAtom);

  return thread === null ? null : (
    <TurnIntoProjectDialog key={scopedThreadKey(thread)} thread={thread} />
  );
}

function TurnIntoProjectDialog({ thread }: { readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const shell = useThreadShell(thread);

  const createFromThread = useAtomCommand(projectEnvironment.createFromThread, {
    reportFailure: false,
  });

  const [name, setName] = useState(shell?.title ?? "");
  const [parentId, setParentId] = useState<ProjectId | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = name.trim();
  const close = () => closeTurnIntoProjectDialog(thread);

  const submit = async () => {
    if (trimmedName === "" || pending) return;
    setPending(true);
    setError(null);

    const input = { threadId: thread.threadId, title: trimmedName };

    const result = await createFromThread({
      environmentId: thread.environmentId,
      input: parentId === null ? input : { ...input, parentProjectId: parentId },
    });

    setPending(false);

    if (Predicate.isTagged(result, "Success")) {
      toastManager.add({ type: "success", title: gt`Project created`, description: trimmedName });
      close();

      return;
    }

    if (!isAtomCommandInterrupted(result)) {
      setError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            <T>Turn into project</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The chat and its folder become a new project. Other chats in that folder move too.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="turn-into-project-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="space-y-3"
          >
            <Input
              autoFocus
              aria-label={gt`Project name`}
              placeholder={gt`Project name`}
              value={name}
              disabled={pending}
              onChange={(event) => setName(event.target.value)}
            />
            <ParentProjectSelect
              environmentId={thread.environmentId}
              value={parentId}
              onChange={setParentId}
              disabled={pending}
            />
            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={pending}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="turn-into-project-form"
            disabled={pending || trimmedName === ""}
          >
            {pending ? <T>Creating…</T> : <T>Create project</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
