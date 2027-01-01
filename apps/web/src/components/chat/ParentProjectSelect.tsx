import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { buildProjectTree } from "@t3tools/shared/projectTree";
import { useGT } from "gt-react";

import { useProjectNestingSupported } from "../../projectNesting";
import { useProjects } from "../../state/entities";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { isRoutableProject } from "./useProjectRouteSend";

const TOP_LEVEL = "top-level";

/** Picks the parent for a project made from a chat. Renders nothing where nesting is unavailable. */
export function ParentProjectSelect(props: {
  readonly environmentId: EnvironmentId;
  readonly value: ProjectId | null;
  readonly onChange: (parentId: ProjectId | null) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const nestingSupported = useProjectNestingSupported(props.environmentId);

  const environmentProjects = useProjects().filter(
    (project) => project.environmentId === props.environmentId,
  );

  // The tree sees every project, so a parent that cannot be picked still names its children's path.
  const tree = buildProjectTree(environmentProjects);

  const parents = environmentProjects
    .filter((project) => isRoutableProject(project, props.environmentId))
    .map((project) => ({ id: project.id, label: tree.pathLabel(project.id) }))
    .toSorted((left, right) => left.label.localeCompare(right.label));

  if (!nestingSupported || parents.length === 0) return null;

  const parent = parents.find((candidate) => candidate.id === props.value);

  return (
    <div className="flex items-center gap-2">
      <span className="shrink-0 text-xs text-muted-foreground">{gt`Parent project`}</span>
      <Select
        value={parent?.id ?? TOP_LEVEL}
        disabled={props.disabled}
        onValueChange={(next) =>
          props.onChange(parents.find((candidate) => candidate.id === next)?.id ?? null)
        }
      >
        <SelectTrigger size="sm" aria-label={gt`Parent project`} className="min-w-0 sm:w-64">
          <SelectValue>{parent?.label ?? gt`Top level`}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          <SelectItem value={TOP_LEVEL}>{gt`Top level`}</SelectItem>
          {parents.map((candidate) => (
            <SelectItem key={candidate.id} value={candidate.id}>
              {candidate.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
