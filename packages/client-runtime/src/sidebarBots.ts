import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-i18n";

export const SIDEBAR_BOT_AVATARS = [
  "engineer",
  "designer",
  "reviewer",
  "release",
  "tutor",
  "researcher",
] as const;

export type SidebarBotAvatar = (typeof SIDEBAR_BOT_AVATARS)[number];

const SidebarBotAvatarSchema = Schema.Literals(SIDEBAR_BOT_AVATARS);

export type SidebarBotInteractionMode = "default" | "plan";

export const SIDEBAR_BOTS_COLLAPSED_STORAGE_KEY = "t3code:sidebar-bots-collapsed:v1";
export const SIDEBAR_BOT_THREAD_AVATARS_STORAGE_KEY = "t3code:sidebar-bot-thread-avatars:v1";

export const SidebarBotThreadAvatarsSchema = Schema.Record(Schema.String, SidebarBotAvatarSchema);

export const SIDEBAR_BOT_AVATAR_LABELS: Record<SidebarBotAvatar, string | Msg> = {
  engineer: msg({ context: "bot avatar name" })`Builder`,
  designer: msg({ context: "bot avatar name" })`Designer`,
  reviewer: msg({ context: "bot avatar name" })`Reviewer`,
  release: msg({ context: "bot avatar name" })`Release`,
  tutor: msg({ context: "bot avatar name" })`Tutor`,
  researcher: msg({ context: "bot avatar name" })`Researcher`,
};
