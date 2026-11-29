import {
  codexFeedbackNotice,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import { Match } from "effect";
import { msg } from "gt-react";
import { MessageSquareIcon } from "lucide-react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { m, type MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function feedbackBannerItem(
  submission: CodexFeedbackSubmission,
  onDismiss: () => void,
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const notice = codexFeedbackNotice(submission, resolve);

  if (!notice) return null;

  const item: ComposerBannerStackItem = {
    id: `feedback:${submission.id}`,
    variant: Match.value(submission.status).pipe(
      Match.when("failed", () => "error" as const),
      Match.when("sent", () => "success" as const),
      Match.orElse(() => "info" as const),
    ),
    icon: <MessageSquareIcon />,
    ...notice,
    actions:
      submission.status === "sent" ? (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            void writeTextToClipboard(submission.feedbackId, {
              target: "Codex feedback thread ID",
              unavailableMessage: msg(
                "Clipboard API is unavailable while copying Codex feedback thread ID.",
              ),
              failureMessage: msg("Failed to copy Codex feedback thread ID to the clipboard."),
            }).catch((cause: unknown) => {
              toastManager.add({
                type: "error",
                title: m(msg("Could not copy thread ID")),
                description: cause instanceof Error ? cause.message : m(msg("An error occurred.")),
              });
            });
          }}
        >
          {resolve(msg("Copy ID"))}
        </Button>
      ) : undefined,
  };

  return submission.status !== "uploading"
    ? { ...item, dismissLabel: resolve(msg("Dismiss feedback notice")), onDismiss }
    : item;
}
