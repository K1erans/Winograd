import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { THREAD_NOTE_MAX_LENGTH } from "@t3tools/contracts/orchestrationV2";
import * as Predicate from "effect/Predicate";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useThreadShell } from "../../state/entities";
import { closeThreadNoteDialog, threadNoteDialogAtom } from "../../state/threadNote";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { NestingDialog } from "./ProjectNestingDialogs";

export function ThreadNoteDialogHost() {
  const thread = useAtomValue(threadNoteDialogAtom);

  return thread === null ? null : (
    <ThreadNoteDialog key={scopedThreadKey(thread)} thread={thread} />
  );
}

function ThreadNoteDialog({ thread }: { readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const shell = useThreadShell(thread);
  const setNote = useOrchestrationCommand(threadEnvironment.setNote, { reportFailure: false });
  const existing = shell?.note ?? "";
  const [text, setText] = useState(existing);
  const [pending, setPending] = useState(false);
  const trimmed = text.trim();
  const close = () => closeThreadNoteDialog(thread);

  const submit = async () => {
    setPending(true);

    const result = await setNote({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, note: trimmed === "" ? null : trimmed },
    });

    setPending(false);

    if (Predicate.isTagged(result, "Failure")) {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to save note`,
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
          }),
        );
      }

      return;
    }

    close();
  };

  return (
    <NestingDialog
      title={existing === "" ? gt`Add note` : gt`Edit note`}
      description={gt`Shown under the thread in the sidebar. Leave it empty to remove the note.`}
      formId="thread-note-form"
      pending={pending}
      canSubmit={trimmed !== existing}
      submitLabel={pending ? gt`Saving…` : gt`Save note`}
      onSubmit={() => void submit()}
      onClose={close}
    >
      <Textarea
        aria-label={gt`Note`}
        placeholder={gt`What's left to do, why it's paused…`}
        value={text}
        rows={4}
        maxLength={THREAD_NOTE_MAX_LENGTH}
        autoFocus
        disabled={pending}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
    </NestingDialog>
  );
}
