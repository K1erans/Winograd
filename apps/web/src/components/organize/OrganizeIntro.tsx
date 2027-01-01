import { ORGANIZE_SWEEP_CAP, type OrganizePreview } from "@t3tools/contracts/organize";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { OrganizeBlocker } from "./organizePage.logic";

/**
 * Why Organize can't ask Jev, with the way to the setting that fixes it, and how far a stopped
 * sweep got.
 */
export function SweepNotice(props: {
  readonly blocker: OrganizeBlocker | null;
  readonly stopped: { readonly checked: number; readonly total: number } | null;
  /** The sweep stopped partway and its groups are on the board. */
  readonly keptGroups: boolean;
}) {
  const gt = useGT();
  const { blocker, stopped } = props;

  const explanations = {
    disabled: gt`Organize asks Jev, and chat routing is off. Turn it on to organize your chats.`,
    missingKey: gt`Organize needs a TypeSafe API key. Add one to organize your chats.`,
    keyRejected: gt`TypeSafe rejected the API key. Check it, then try again.`,
    unavailable: gt`Jev couldn't be reached. Try again later.`,
  } satisfies Record<OrganizeBlocker, string>;

  return (
    <Alert variant="warning" role="status">
      <TriangleAlertIcon aria-hidden />
      <AlertDescription>
        {stopped === null ? null : (
          <p>
            {gt`Jev looked at ${{ checked: stopped.checked }} of ${plural({ total: stopped.total }, { one: part`${{ total: stopped.total }} chat`, other: part`${{ total: stopped.total }} chats` })} before it stopped.`}
          </p>
        )}
        {blocker === null ? null : <p>{explanations[blocker]}</p>}
        {props.keptGroups ? <p>{gt`Jev kept the groups it found before it stopped.`}</p> : null}
        {stopped === null ? null : <p>{gt`Run Organize again to look at the rest.`}</p>}
      </AlertDescription>
      {blocker === null ? null : (
        <AlertAction>
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/settings/chat" hash="chat-routing" />}
          >
            <T>Chat routing settings</T>
          </Button>
        </AlertAction>
      )}
    </Alert>
  );
}

export function SweepLeftOut(props: { readonly leftOut: number }) {
  const gt = useGT();
  const { leftOut } = props;

  return (
    <p className="text-sm text-muted-foreground">
      {gt`${plural({ leftOut }, { one: part`Jev left out ${{ leftOut }} older chat.`, other: part`Jev left out ${{ leftOut }} older chats.` })} It looks at ${{ cap: ORGANIZE_SWEEP_CAP }} chats at most per sweep.`}
    </p>
  );
}

export function LoadFailed() {
  const gt = useGT();

  return (
    <Alert variant="error">
      <AlertDescription>
        <p>{gt`Couldn't load Organize from this server.`}</p>
        <p>{gt`Check the connection, then open the page again.`}</p>
      </AlertDescription>
    </Alert>
  );
}

/** What a sweep sends before the user starts one. */
export function SweepIntro(props: {
  readonly preview: OrganizePreview | null;
  readonly previewFailed: boolean;
  /** A sweep ran before and nothing is left to review. */
  readonly nothingToReview: boolean;
  /** The last sweep's left-out line is already on the page. */
  readonly leftOutReported: boolean;
  readonly canStart: boolean;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const { preview } = props;

  if (preview === null)
    return props.previewFailed ? <LoadFailed /> : <Spinner className="self-center" />;

  const count = preview.chatCount;
  const days = preview.lookbackDays;
  const leftOut = preview.leftOut;

  return (
    <div
      id="organize-intro"
      tabIndex={-1}
      className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card px-4 py-4 text-sm outline-none"
    >
      {props.nothingToReview ? (
        <p className="font-medium text-foreground">{gt`Nothing to review right now.`}</p>
      ) : null}
      <p className="text-foreground">
        <T>
          Jev proposes moving your chats into projects they match, and groups the rest by topic.
          Nothing moves until you accept.
        </T>
      </p>
      {count === 0 ? (
        <p className="text-muted-foreground">
          {gt`${plural({ days }, { one: part`There are no chats in Chats from the last ${{ days }} day.`, other: part`There are no chats in Chats from the last ${{ days }} days.` })}`}
        </p>
      ) : (
        <p className="text-muted-foreground">
          {gt`Jev will look at ${plural({ count }, { one: part`${{ count }} chat`, other: part`${{ count }} chats` })} from the last ${plural({ days }, { one: part`${{ days }} day`, other: part`${{ days }} days` })}. It sees their titles and first messages.`}
        </p>
      )}
      {leftOut > 0 && !props.leftOutReported ? (
        <p className="text-muted-foreground">
          {gt`${plural({ leftOut }, { one: part`${{ leftOut }} older chat is left out.`, other: part`${{ leftOut }} older chats are left out.` })}`}
        </p>
      ) : null}
      {preview.readiness === "ready" && count > 0 ? (
        <Button size="sm" disabled={!props.canStart} onClick={props.onStart}>
          {gt({ context: "start an Organize sweep" })`Start`}
        </Button>
      ) : null}
    </div>
  );
}

export function SweepProgress(props: { readonly checked: number; readonly total: number }) {
  const gt = useGT();
  const { checked, total } = props;

  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner size="sm" />
      <span>
        {gt`Looked at ${{ checked }} of ${plural({ total }, { one: part`${{ total }} chat`, other: part`${{ total }} chats` })}`}
      </span>
    </div>
  );
}
