import { createFileRoute } from "@tanstack/react-router";

import { LocalMirrorsSettings } from "../components/settings/LocalMirrorsSettings";

function SettingsLocalMirrorsRoute() {
  return <LocalMirrorsSettings />;
}

export const Route = createFileRoute("/_chat/settings/local-mirrors")({
  component: SettingsLocalMirrorsRoute,
});
