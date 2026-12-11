import { createFileRoute } from "@tanstack/react-router";

import { BudsPage } from "../components/buds/BudsPage";

export const Route = createFileRoute("/_chat/buds")({
  component: BudsPage,
});
