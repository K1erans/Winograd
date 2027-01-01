import {
  DEFAULT_PROJECT_THREAD_KIND_FILTER,
  ProjectThreadKindFilter,
} from "@t3tools/client-runtime/state/thread-kind";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const projectThreadKindFilterKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `t3code:project:${environmentId}:${projectId}:thread-kind`;

export function useProjectThreadKindFilter(environmentId: EnvironmentId, projectId: ProjectId) {
  return useLocalStorage(
    projectThreadKindFilterKey(environmentId, projectId),
    DEFAULT_PROJECT_THREAD_KIND_FILTER,
    ProjectThreadKindFilter,
  );
}

const includeSubProjectsKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `t3code:project:${environmentId}:${projectId}:include-sub-projects`;

export function useProjectIncludeSubProjects(environmentId: EnvironmentId, projectId: ProjectId) {
  return useLocalStorage(includeSubProjectsKey(environmentId, projectId), true, Schema.Boolean);
}
