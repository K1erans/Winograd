import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  const headLength = Math.ceil((maxLength - 1) / 2);
  const tailStart = value.length - Math.floor((maxLength - 1) / 2);
  const headEnd = splitsSurrogatePair(value, headLength) ? headLength - 1 : headLength;
  const tailFrom = splitsSurrogatePair(value, tailStart) ? tailStart + 1 : tailStart;

  return `${value.slice(0, headEnd)}…${value.slice(tailFrom)}`;
}

export function compactMenuBranchLabel(branch: string): string {
  return truncateMiddle(branch, 24);
}

/**
 * A No project chat's folder is no repository and has no scripts, so its thread offers no git,
 * review or terminal; its files stay. Read from the thread's current project, so a chat turned
 * into a project gets them back.
 */
export function threadHasCodingTools(
  project: { readonly isScratch?: true } | null | undefined,
): boolean {
  return project?.isScratch !== true;
}
