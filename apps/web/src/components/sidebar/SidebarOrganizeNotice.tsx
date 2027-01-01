import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { memo } from "react";

import { useEnvironmentIdentities } from "../../state/environments";
import { organizeEnvironment, useOrganizeBoard } from "../../state/organize";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";

/** Quiet footer notice: chats Jev noticed share a topic and could become a project. */
export const SidebarOrganizeNotice = memo(function SidebarOrganizeNotice() {
  const environments = useEnvironmentIdentities();

  return environments.map(({ environmentId }) => (
    <EnvironmentOrganizeNotice
      key={environmentId}
      environmentId={environmentId}
      nameEnvironment={environments.length > 1}
    />
  ));
});

function EnvironmentOrganizeNotice(props: {
  readonly environmentId: EnvironmentId;
  /** With several environments, the board page needs to know whose board to open. */
  readonly nameEnvironment: boolean;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const board = useOrganizeBoard(environmentId);
  const edit = useAtomCommand(organizeEnvironment.edit, { reportFailure: false });
  const canEdit = useAtomValue(organizeEnvironment.edit.permissionAtom(environmentId));

  const unseen = board?.groups.filter((group) => group.unseen) ?? [];

  if (unseen.length === 0) return null;

  const chatCount = unseen.reduce((total, group) => total + group.chats.length, 0);

  const summary =
    unseen.length === 1
      ? gt`${plural(
          { count: chatCount },
          {
            one: part`${{ count: chatCount }} chat could become a project`,
            other: part`${{ count: chatCount }} chats could become a project`,
          },
        )}`
      : gt`${plural(
          { count: unseen.length },
          {
            one: part`${{ count: unseen.length }} group of chats could become projects`,
            other: part`${{ count: unseen.length }} groups of chats could become projects`,
          },
        )}`;

  const review = () =>
    void (props.nameEnvironment
      ? navigate({ to: "/organize", search: { environment: environmentId } })
      : navigate({ to: "/organize" }));

  return (
    <div
      role="group"
      aria-label={gt`Organize chats`}
      className="mx-(--sidebar-row-content-inset) flex min-w-0 shrink-0 items-center gap-1 text-2xs leading-6 text-sidebar-muted-foreground"
    >
      <span className="min-w-0 flex-1">{summary}</span>
      <InlineButton className="shrink-0" onClick={review}>
        <T>Review</T>
      </InlineButton>
      {canEdit ? (
        <Button
          variant="ghost-muted"
          size="icon-tiny"
          className="shrink-0"
          aria-label={gt`Dismiss notice`}
          onClick={() => void edit({ environmentId, input: { type: "markSeen" } })}
        >
          <XIcon className="size-3" />
        </Button>
      ) : null}
    </div>
  );
}
