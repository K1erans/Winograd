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

export const SidebarBotAvatarSchema = Schema.Literals(SIDEBAR_BOT_AVATARS);

export const SidebarBotInteractionModeSchema = Schema.Literals(["default", "plan"]);

export type SidebarBotInteractionMode = typeof SidebarBotInteractionModeSchema.Type;

export const SidebarBotSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  avatar: SidebarBotAvatarSchema,
  prompt: Schema.String,
  interactionMode: SidebarBotInteractionModeSchema,
});

export type SidebarBot = typeof SidebarBotSchema.Type;

export const SidebarBotsSchema = Schema.Array(SidebarBotSchema);

export const SIDEBAR_BOTS_STORAGE_KEY = "t3code:sidebar-bots:v1";
export const SIDEBAR_BOTS_COLLAPSED_STORAGE_KEY = "t3code:sidebar-bots-collapsed:v1";
export const SIDEBAR_BOT_THREAD_AVATARS_STORAGE_KEY = "t3code:sidebar-bot-thread-avatars:v1";

export const SidebarBotThreadAvatarsSchema = Schema.Record(Schema.String, SidebarBotAvatarSchema);

export type SidebarBotThreadAvatars = typeof SidebarBotThreadAvatarsSchema.Type;

export const SIDEBAR_BOT_AVATAR_LABELS: Record<SidebarBotAvatar, string | Msg> = {
  engineer: msg({ context: "bot avatar name" })`Builder`,
  designer: msg({ context: "bot avatar name" })`Designer`,
  reviewer: msg({ context: "bot avatar name" })`Reviewer`,
  release: msg({ context: "bot avatar name" })`Release`,
  tutor: msg({ context: "bot avatar name" })`Tutor`,
  researcher: msg({ context: "bot avatar name" })`Researcher`,
};

export const DEFAULT_SIDEBAR_BOTS: ReadonlyArray<SidebarBot> = [
  {
    id: "lead-engineer",
    name: "Lead Engineer",
    avatar: "engineer",
    prompt:
      "Act as a lead engineer. Understand the real constraints, implement cleanly across affected surfaces, and verify your changes.\n\n",
    interactionMode: "default",
  },
  {
    id: "product-designer",
    name: "Product Designer",
    avatar: "designer",
    prompt:
      "Act as a product designer. Focus on visual hierarchy, layout ergonomics, and clear user flows.\n\n",
    interactionMode: "default",
  },
  {
    id: "pr-reviewer",
    name: "PR Reviewer",
    avatar: "reviewer",
    prompt:
      "Act as a code reviewer. Inspect the current diff for bugs, regressions, edge cases, and missing parity.\n\n",
    interactionMode: "plan",
  },
  {
    id: "release-manager",
    name: "Release Manager",
    avatar: "release",
    prompt:
      "Act as a release manager. Check readiness, summarize user-facing changes, and verify build checks.\n\n",
    interactionMode: "default",
  },
];

export function upsertSidebarBot(
  bots: readonly SidebarBot[],
  bot: SidebarBot,
): readonly SidebarBot[] {
  const index = bots.findIndex((candidate) => candidate.id === bot.id);

  if (index === -1) return [...bots, bot];

  return bots.map((candidate) => (candidate.id === bot.id ? bot : candidate));
}

export function removeSidebarBot(
  bots: readonly SidebarBot[],
  botId: string,
): readonly SidebarBot[] {
  return bots.filter((candidate) => candidate.id !== botId);
}
