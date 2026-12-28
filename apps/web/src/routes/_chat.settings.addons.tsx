import { createFileRoute } from "@tanstack/react-router";
import { AddonsSettingsPanel } from "../components/settings/addons/AddonsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/addons")({ component: AddonsSettingsPanel });
