import { createFileRoute } from "@tanstack/react-router";

import { ProfileSettingsPanel } from "../components/settings/ProfileSettingsPanel";

export const Route = createFileRoute("/_chat/settings/profile")({
  component: ProfileSettingsPanel,
});
