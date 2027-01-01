import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { isRoutableProject } from "./useProjectRouteSend";

const here = EnvironmentId.make("here");

const project = (extra: Partial<EnvironmentProject> = {}) =>
  // SAFETY: the predicate reads only these fields of a project.
  ({ environmentId: here, id: ProjectId.make("p"), ...extra }) as EnvironmentProject;

it("routes only real, live projects in the environment", () => {
  expect(isRoutableProject(project(), here)).toBe(true);
  expect(isRoutableProject(project(), EnvironmentId.make("elsewhere"))).toBe(false);
  expect(isRoutableProject(project({ isScratch: true }), here)).toBe(false);
  expect(isRoutableProject(project({ archivedAt: "2026-01-01T00:00:00.000Z" }), here)).toBe(false);
});
