import { createFileRoute } from "@tanstack/react-router";

import { ScheduledTasksPage } from "../components/scheduled/ScheduledTasksPage";

export const Route = createFileRoute("/_chat/scheduled")({
  component: ScheduledTasksPage,
});
