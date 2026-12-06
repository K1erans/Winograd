import { trimOptionalString } from "@t3tools/source-control-core/server/pullRequestUtils";
import type * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

export interface NormalizedGitHubPullRequestRecord {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headSha?: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft?: boolean;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly updatedAt: Option.Option<DateTime.Utc>;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

interface GitHubPullRequestInput {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headRefOid?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly isDraft?: boolean | undefined;
  readonly closedAt?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
  readonly updatedAt?: Option.Option<DateTime.Utc> | undefined;
  readonly isCrossRepository?: boolean | undefined;
  // gh < 2.47 omits headRepository.nameWithOwner.
  readonly headRepository?:
    | {
        readonly nameWithOwner?: string | null | undefined;
        readonly name?: string | null | undefined;
      }
    | null
    | undefined;
  readonly headRepositoryOwner?:
    | {
        readonly login?: string | null | undefined;
      }
    | null
    | undefined;
}

function normalizeGitHubPullRequestState(input: {
  state?: string | null | undefined;
  mergedAt?: string | null | undefined;
}): "open" | "closed" | "merged" {
  const normalizedState = input.state?.trim().toUpperCase();

  if (
    (Predicate.isString(input.mergedAt) && input.mergedAt.trim().length > 0) ||
    normalizedState === "MERGED"
  ) {
    return "merged";
  }

  if (normalizedState === "CLOSED") {
    return "closed";
  }

  return "open";
}

interface MutableNormalizedGitHubPullRequestRecord {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  headSha?: string;
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  closedAt?: string | null;
  mergedAt?: string | null;
  updatedAt: Option.Option<DateTime.Utc>;
  isCrossRepository?: boolean;
  headRepositoryNameWithOwner?: string | null;
  headRepositoryOwnerLogin?: string | null;
}

export function normalizeGitHubPullRequestRecord(
  raw: GitHubPullRequestInput,
): NormalizedGitHubPullRequestRecord {
  const explicitNameWithOwner = trimOptionalString(raw.headRepository?.nameWithOwner);
  const headRepositoryName = trimOptionalString(raw.headRepository?.name);

  const headRepositoryOwnerLogin =
    trimOptionalString(raw.headRepositoryOwner?.login) ??
    (explicitNameWithOwner?.includes("/") ? (explicitNameWithOwner.split("/")[0] ?? null) : null);

  const headRepositoryNameWithOwner =
    explicitNameWithOwner ??
    (headRepositoryOwnerLogin && headRepositoryName
      ? `${headRepositoryOwnerLogin}/${headRepositoryName}`
      : null);

  const headSha = trimOptionalString(raw.headRefOid);

  const record: MutableNormalizedGitHubPullRequestRecord = {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    baseRefName: raw.baseRefName,
    headRefName: raw.headRefName,
    state: normalizeGitHubPullRequestState(raw),
    closedAt: raw.closedAt ?? null,
    mergedAt: raw.mergedAt ?? null,
    updatedAt: raw.updatedAt ?? Option.none(),
  };

  if (headSha) record.headSha = headSha;

  if (raw.isDraft === true) record.isDraft = true;

  if (Predicate.isBoolean(raw.isCrossRepository)) record.isCrossRepository = raw.isCrossRepository;

  if (headRepositoryNameWithOwner) record.headRepositoryNameWithOwner = headRepositoryNameWithOwner;

  if (headRepositoryOwnerLogin) record.headRepositoryOwnerLogin = headRepositoryOwnerLogin;

  return record;
}
