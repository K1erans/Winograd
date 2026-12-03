import { describe, expect, it } from "vite-plus/test";

import { addDays, profileActivityGrid, profileStats } from "./profileActivity";

describe("profileStats", () => {
  it("finds totals, the peak day and the longest streak", () => {
    const stats = profileStats(
      [
        { day: "2026-01-01", totalTokens: 10 },
        { day: "2026-01-02", totalTokens: 30 },
        { day: "2026-01-03", totalTokens: 5 },
        { day: "2026-01-05", totalTokens: 1 },
        { day: "2026-01-06", totalTokens: 0 },
      ],
      "2026-01-10",
    );

    expect(stats).toEqual({
      totalTokens: 46,
      peakTokens: 30,
      activeDays: 4,
      longestStreak: 3,
      currentStreak: 0,
    });
  });

  it("keeps the current streak alive through a quiet today", () => {
    const days = ["2026-03-07", "2026-03-08", "2026-03-09"].map((day) => ({
      day,
      totalTokens: 1,
    }));

    expect(profileStats(days, "2026-03-10").currentStreak).toBe(3);
    expect(profileStats(days, "2026-03-09").currentStreak).toBe(3);
    expect(profileStats(days, "2026-03-11").currentStreak).toBe(0);
  });

  it("merges duplicate days before counting", () => {
    const stats = profileStats(
      [
        { day: "2026-02-01", totalTokens: 4 },
        { day: "2026-02-01", totalTokens: 6 },
      ],
      "2026-02-01",
    );

    expect(stats.peakTokens).toBe(10);
    expect(stats.activeDays).toBe(1);
  });
});

describe("profileActivityGrid", () => {
  // 2026-12-03 is a Thursday.
  const today = "2026-12-03";

  it("ends on the week holding today, Sunday first, with later days marked future", () => {
    const grid = profileActivityGrid([], today, "daily", 2);
    const lastWeek = grid.weeks.at(-1) ?? [];

    expect(grid.weeks).toHaveLength(2);
    expect(lastWeek[0]?.day).toBe("2026-11-29");
    expect(lastWeek[4]).toMatchObject({ day: today, future: false });
    expect(lastWeek[5]).toMatchObject({ day: "2026-12-04", future: true });
  });

  it("scales levels against the busiest cell", () => {
    const grid = profileActivityGrid(
      [
        { day: today, totalTokens: 100 },
        { day: addDays(today, -1), totalTokens: 1 },
      ],
      today,
      "daily",
      1,
    );

    const week = grid.weeks[0] ?? [];

    expect(week[4]?.level).toBe(4);
    expect(week[3]?.level).toBe(1);
    expect(week[0]?.level).toBe(0);
  });

  it("fills a week with its total in weekly mode and accumulates in cumulative mode", () => {
    const days = [
      { day: "2026-11-30", totalTokens: 3 },
      { day: "2026-12-02", totalTokens: 7 },
    ];

    const weekly = profileActivityGrid(days, today, "weekly", 1).weeks[0] ?? [];

    expect(weekly.slice(0, 5).map((cell) => cell.value)).toEqual([10, 10, 10, 10, 10]);

    const cumulative = profileActivityGrid(days, today, "cumulative", 1).weeks[0] ?? [];

    expect(cumulative.slice(0, 5).map((cell) => cell.value)).toEqual([0, 3, 3, 10, 10]);
    expect(cumulative[6]?.value).toBe(0);
  });

  it("labels each month once, at its first week", () => {
    const grid = profileActivityGrid([], today, "daily", 6);

    expect(grid.months.map((entry) => entry.month)).toEqual([9, 10]);
  });
});
