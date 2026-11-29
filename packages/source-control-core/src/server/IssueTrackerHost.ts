/**
 * What a standalone tracker package may ask of the server it runs in: the credential the user
 * saved in Settings. Git-host trackers never need it; their CLIs carry their own credentials.
 */
import type { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { IssueTrackerApi, IssueTrackerCredential, IssueTrackerError } from "./IssueTracker.ts";

export class IssueTrackerHost extends Context.Service<
  IssueTrackerHost,
  {
    readonly credentials: {
      /** Read fresh on each call, so a credential saved in Settings applies without a restart. */
      readonly get: (
        tracker: IssueTrackerKind,
      ) => Effect.Effect<Option.Option<IssueTrackerCredential>, IssueTrackerError>;
    };
  }
>()("@t3tools/source-control-core/server/IssueTrackerHost") {}

/**
 * The account a standalone tracker call is made as, set by the server around each call; null is
 * the tracker's first account. A tracker never reads it: `credentials.get` does.
 */
export const IssueTrackerAccount = Context.Reference<IssueTrackerAccountId | null>(
  "@t3tools/source-control-core/server/IssueTrackerHost/IssueTrackerAccount",
  { defaultValue: () => null },
);

type MutableIssueTrackerApi = {
  -readonly [K in keyof IssueTrackerApi]: IssueTrackerApi[K];
};

/** The tracker with every call made as one account, so no call site can forget to name it. */
export function asIssueTrackerAccount(
  api: IssueTrackerApi,
  accountId: IssueTrackerAccountId | null,
): IssueTrackerApi {
  if (accountId === null) return api;

  const as = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, IssueTrackerAccount, accountId);

  const {
    kind,
    capabilities,
    getViewer,
    listIssues,
    getIssue,
    getComments,
    getIssueLink,
    create,
    comment,
    update,
    setState,
    setReaction,
    listTemplates,
    listCandidates,
    ...unwrapped
  } = api;

  // Every key is destructured above, so a method added to IssueTrackerApi fails to compile until
  // it is wrapped instead of silently running as the first account.
  unwrapped satisfies Record<string, never>;

  const wrapped: MutableIssueTrackerApi = {
    kind,
    capabilities,
    getViewer: (input) => as(getViewer(input)),
    listIssues: (input) => as(listIssues(input)),
    getIssue: (input) => as(getIssue(input)),
    getComments: (input) => as(getComments(input)),
  };

  if (getIssueLink !== undefined) wrapped.getIssueLink = (input) => as(getIssueLink(input));

  if (create !== undefined) wrapped.create = (input) => as(create(input));

  if (comment !== undefined) wrapped.comment = (input) => as(comment(input));

  if (update !== undefined) wrapped.update = (input) => as(update(input));

  if (setState !== undefined) wrapped.setState = (input) => as(setState(input));

  if (setReaction !== undefined) wrapped.setReaction = (input) => as(setReaction(input));

  if (listTemplates !== undefined) wrapped.listTemplates = (input) => as(listTemplates(input));

  if (listCandidates !== undefined) wrapped.listCandidates = (input) => as(listCandidates(input));

  return wrapped;
}
