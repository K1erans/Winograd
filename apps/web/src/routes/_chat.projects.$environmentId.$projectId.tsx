import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { ProjectPage } from "../components/projects/ProjectPage";

export const Route = createFileRoute("/_chat/projects/$environmentId/$projectId")({
  component: ProjectRouteView,
});

function ProjectRouteView() {
  const params = Route.useParams();

  return (
    <ProjectPage
      key={`${params.environmentId}:${params.projectId}`}
      environmentId={EnvironmentId.make(params.environmentId)}
      projectId={ProjectId.make(params.projectId)}
    />
  );
}
