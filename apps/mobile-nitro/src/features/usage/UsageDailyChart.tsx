import { useMemo } from "react";

import { useTheme } from "../../ui/theme.ts";
import { UsageChartView } from "../../ui/UsageChartView.tsx";
import type { UsageChartDay } from "./usageChartData.ts";
import { useProviderColors } from "./usageColors.ts";

export interface UsageDailyChartProps {
  readonly chartDays: readonly UsageChartDay[];
  readonly height: number;
  readonly onSelectIndex?: (index: number | null) => void;
}

/**
 * Interactive stacked-bar usage chart backed by native Swift Charts on iOS and native Canvas
 * scrubbing on Android.
 */
export function UsageDailyChart(props: UsageDailyChartProps) {
  const theme = useTheme();
  const colors = useProviderColors();

  const dataJson = useMemo(() => {
    return JSON.stringify(
      props.chartDays.map((bucket) => ({
        day: bucket.day,
        total: bucket.total,
        segments: bucket.values.map((entry) => ({
          provider: entry.provider,
          value: entry.value,
          color: colors[entry.provider],
        })),
      })),
    );
  }, [props.chartDays, colors]);

  return (
    <UsageChartView
      dataJson={dataJson}
      ruleColor={theme.muted}
      onSelectIndex={(index) => props.onSelectIndex?.(index >= 0 ? index : null)}
      layout={{ height: props.height, width: "100%" }}
    />
  );
}
