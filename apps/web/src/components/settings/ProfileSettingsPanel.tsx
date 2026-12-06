import { lazy, Suspense, useState } from "react";
import { part, plural, T, useGT, useLocale } from "gt-react";
import {
  formatCount,
  formatPercent,
  formatTokens,
  formatUsd,
  makeWindow,
} from "@t3tools/shared/usageFormat";

import { cn } from "../../lib/utils";
import { useUsage } from "../../state/usage";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import { ProfileIdentityView } from "./ProfileIdentityView";
import { SettingsPageContainer } from "./settingsLayout";
import {
  profileActivityGrid,
  profileStats,
  type ProfileActivityCell,
  type ProfileActivityMode,
} from "./profileActivity";

const T3ConnectProfileIdentity = lazy(() =>
  import("../clerk/T3ConnectProfileIdentity").then((module) => ({
    default: module.T3ConnectProfileIdentity,
  })),
);

// 53 full weeks, so the heatmap's first column is never cut short.
const PROFILE_WINDOW_DAYS = 371;

const LEVEL_CLASS: Record<ProfileActivityCell["level"], string> = {
  0: "bg-foreground/8",
  1: "bg-primary/25",
  2: "bg-primary/45",
  3: "bg-primary/70",
  4: "bg-primary",
};

export function ProfileSettingsPanel() {
  const gt = useGT();
  const locale = useLocale();
  const [window] = useState(() => makeWindow(PROFILE_WINDOW_DAYS));
  const [mode, setMode] = useState<ProfileActivityMode>("daily");
  const { merged, isPending } = useUsage(window);
  const today = window.untilDay;
  const stats = profileStats(merged.daily, today);
  const grid = profileActivityGrid(merged.daily, today, mode);
  const monthFormat = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
  const providers = merged.providers.filter((provider) => provider.totalTokens > 0);
  const topModel = merged.models[0] ?? null;

  const inputTokens =
    merged.uncachedInputTokens + merged.cachedInputTokens + merged.cacheCreationTokens;

  const statTiles = [
    { value: formatTokens(stats.totalTokens), label: gt`Tokens this year` },
    { value: formatTokens(stats.peakTokens), label: gt`Peak day` },
    { value: formatCount(stats.activeDays, locale), label: gt`Active days` },
    {
      value: gt`${plural(
        { count: stats.longestStreak },
        {
          one: part`${{ count: stats.longestStreak }} day`,
          other: part`${{ count: stats.longestStreak }} days`,
        },
      )}`,
      label: gt`Longest streak`,
    },
    {
      value: gt`${plural(
        { count: stats.currentStreak },
        {
          one: part`${{ count: stats.currentStreak }} day`,
          other: part`${{ count: stats.currentStreak }} days`,
        },
      )}`,
      label: gt`Current streak`,
    },
  ];

  const insights = [
    { label: gt`Top model`, value: topModel?.model ?? gt`None` },
    { label: gt`Sessions`, value: formatCount(merged.sessions, locale) },
    {
      label: gt`Cached input`,
      value: inputTokens > 0 ? formatPercent(merged.cachedInputTokens / inputTokens) : gt`None`,
    },
    {
      label: gt`Reasoning share of output`,
      value:
        merged.outputTokens > 0
          ? formatPercent(merged.reasoningTokens / merged.outputTokens)
          : gt`None`,
    },
    { label: gt`Estimated cost`, value: formatUsd(merged.costUsd, locale) },
  ];

  return (
    <SettingsPageContainer>
      <div className={cn("flex flex-col gap-10 py-4", isPending && "opacity-60")}>
        <Suspense fallback={<ProfileIdentityView />}>
          <T3ConnectProfileIdentity />
        </Suspense>

        <dl className="grid grid-cols-2 overflow-hidden rounded-xl border sm:grid-cols-5">
          {statTiles.map((tile) => (
            <div
              key={tile.label}
              className="flex flex-col-reverse items-center gap-0.5 px-2 py-3 text-center max-sm:border-b sm:not-last:border-e"
            >
              <dt className="text-xs text-muted-foreground">{tile.label}</dt>
              <dd className="text-sm font-medium tabular-nums text-foreground">{tile.value}</dd>
            </div>
          ))}
        </dl>

        <section className="flex flex-col gap-3" aria-labelledby="profile-activity-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="profile-activity-heading" className="text-sm font-medium text-foreground">
              <T>Token activity</T>
            </h3>
            <ToggleGroup
              aria-label={gt`Token activity view`}
              variant="segmented"
              value={[mode]}
              onValueChange={(next) => {
                const value = next[0];

                if (value === "daily" || value === "weekly" || value === "cumulative") {
                  setMode(value);
                }
              }}
            >
              <Toggle value="daily">
                <T>Daily</T>
              </Toggle>
              <Toggle value="weekly">
                <T>Weekly</T>
              </Toggle>
              <Toggle value="cumulative">
                <T>Cumulative</T>
              </Toggle>
            </ToggleGroup>
          </div>
          <div
            role="img"
            aria-label={gt`${{ tokens: formatTokens(stats.totalTokens) }} tokens over the past year`}
            className="grid grid-flow-col grid-rows-7 gap-0.75"
            style={{ gridTemplateColumns: `repeat(${grid.weeks.length}, minmax(0, 1fr))` }}
          >
            {grid.weeks.flat().map((cell) => (
              <div
                key={cell.day}
                className={cn(
                  "aspect-square rounded-sm",
                  cell.future ? "invisible" : LEVEL_CLASS[cell.level],
                )}
              />
            ))}
          </div>
          <div
            aria-hidden
            className="relative h-4 text-xs text-muted-foreground"
            style={{ display: "grid", gridTemplateColumns: `repeat(${grid.weeks.length}, 1fr)` }}
          >
            {grid.months.map((entry, index) =>
              // A month with under three weeks on screen has no room for its label.
              (grid.months[index + 1]?.week ?? grid.weeks.length) - entry.week < 3 ? null : (
                <span
                  key={`${entry.week}:${entry.month}`}
                  className="whitespace-nowrap"
                  style={{ gridColumnStart: entry.week + 1 }}
                >
                  {monthFormat.format(Date.UTC(2000, entry.month, 1))}
                </span>
              ),
            )}
          </div>
        </section>

        {providers.length > 0 ? (
          <section className="flex flex-col gap-3" aria-labelledby="profile-providers-heading">
            <h3 id="profile-providers-heading" className="text-sm font-medium text-foreground">
              <T>Top providers</T>
            </h3>
            <ul className="flex flex-wrap gap-3">
              {providers.map((provider) => {
                const presentation = PROVIDER_PRESENTATION[provider.provider];

                return (
                  <li
                    key={provider.provider}
                    className="flex items-center gap-2.5 rounded-xl border px-3 py-2"
                  >
                    <ProviderInstanceIcon
                      driverKind={presentation.driverKind}
                      displayName={presentation.label}
                      iconClassName="size-5"
                    />
                    <span className="flex flex-col">
                      <span className="text-sm text-foreground">{presentation.label}</span>
                      <span className="text-xs text-muted-foreground">
                        {formatPercent(provider.tokenShare)}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <section className="flex flex-col gap-3" aria-labelledby="profile-insights-heading">
          <h3 id="profile-insights-heading" className="text-sm font-medium text-foreground">
            <T>Insights</T>
          </h3>
          <dl className="flex flex-col gap-2.5">
            {insights.map((insight) => (
              <div key={insight.label} className="flex items-center justify-between gap-4">
                <dt className="text-sm text-muted-foreground">{insight.label}</dt>
                <dd className="truncate text-sm tabular-nums text-foreground">{insight.value}</dd>
              </div>
            ))}
          </dl>
        </section>

        {!isPending && stats.totalTokens === 0 ? (
          <p className="text-center text-sm text-muted-foreground">
            <T>No agent activity yet. Your stats fill in as you use providers.</T>
          </p>
        ) : null}
      </div>
    </SettingsPageContainer>
  );
}
