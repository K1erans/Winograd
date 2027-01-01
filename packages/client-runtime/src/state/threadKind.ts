import * as Schema from "effect/Schema";

export type ThreadKind = "work" | "discussion";

export const ProjectThreadKindFilter = Schema.Literals(["all", "work", "discussion"]);

export type ProjectThreadKindFilter = typeof ProjectThreadKindFilter.Type;

export const DEFAULT_PROJECT_THREAD_KIND_FILTER: ProjectThreadKindFilter = "all";

export function threadKind(input: {
  readonly hasChangedFiles: boolean;
  readonly isChat: boolean;
}): ThreadKind | null {
  if (input.isChat) return null;

  return input.hasChangedFiles ? "work" : "discussion";
}

export function threadMatchesKindFilter(
  kind: ThreadKind | null,
  filter: ProjectThreadKindFilter,
): boolean {
  return filter === "all" || kind === filter;
}
