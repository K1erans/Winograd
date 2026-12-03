export type ProfileActivityMode = "daily" | "weekly" | "cumulative";

export interface ProfileDay {
  readonly day: string;
  readonly totalTokens: number;
}

export interface ProfileStats {
  readonly totalTokens: number;
  readonly peakTokens: number;
  readonly activeDays: number;
  readonly longestStreak: number;
  readonly currentStreak: number;
}

export interface ProfileActivityCell {
  readonly day: string;
  /** Tokens the cell stands for in the chosen mode. */
  readonly value: number;
  /** 0 is no activity; 1–4 rise with the value. */
  readonly level: 0 | 1 | 2 | 3 | 4;
  readonly future: boolean;
}

export interface ProfileActivityGrid {
  /** One column per week, Sunday first. */
  readonly weeks: readonly (readonly ProfileActivityCell[])[];
  /** The week column where each month first appears. */
  readonly months: readonly { readonly week: number; readonly month: number }[];
}

const DAY_MS = 86_400_000;

function dayToUtc(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function utcToDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
  return utcToDay(dayToUtc(day) + days * DAY_MS);
}

function tokensByDay(days: readonly ProfileDay[]): ReadonlyMap<string, number> {
  const byDay = new Map<string, number>();

  for (const { day, totalTokens } of days) {
    byDay.set(day, (byDay.get(day) ?? 0) + totalTokens);
  }

  return byDay;
}

/** Totals and streaks over the days given; `today` ends the current streak. */
export function profileStats(days: readonly ProfileDay[], today: string): ProfileStats {
  const byDay = tokensByDay(days);
  const activeDays = [...byDay].flatMap(([day, tokens]) => (tokens > 0 ? [day] : []));
  activeDays.sort();

  let longestStreak = 0;
  let run = 0;
  let previous: string | null = null;

  for (const day of activeDays) {
    run = previous !== null && addDays(previous, 1) === day ? run + 1 : 1;
    longestStreak = Math.max(longestStreak, run);
    previous = day;
  }

  // A streak survives a today that has no activity yet.
  let cursor = (byDay.get(today) ?? 0) > 0 ? today : addDays(today, -1);
  let currentStreak = 0;

  while ((byDay.get(cursor) ?? 0) > 0) {
    currentStreak += 1;
    cursor = addDays(cursor, -1);
  }

  let totalTokens = 0;
  let peakTokens = 0;

  for (const tokens of byDay.values()) {
    totalTokens += tokens;
    peakTokens = Math.max(peakTokens, tokens);
  }

  return {
    totalTokens,
    peakTokens,
    activeDays: activeDays.length,
    longestStreak,
    currentStreak,
  };
}

function levelFor(value: number, max: number): ProfileActivityCell["level"] {
  if (value <= 0 || max <= 0) return 0;
  // Square root keeps one heavy day from washing out the rest of the year.
  const ratio = Math.sqrt(value / max);

  if (ratio > 0.75) return 4;

  if (ratio > 0.5) return 3;

  if (ratio > 0.25) return 2;

  return 1;
}

/** A year of weeks ending with the week that holds `today`. */
export function profileActivityGrid(
  days: readonly ProfileDay[],
  today: string,
  mode: ProfileActivityMode,
  weekCount = 53,
): ProfileActivityGrid {
  const byDay = tokensByDay(days);
  const todayWeekday = new Date(dayToUtc(today)).getUTCDay();
  const start = addDays(today, -todayWeekday - (weekCount - 1) * 7);
  const raw: { day: string; tokens: number; future: boolean }[] = [];

  for (let index = 0; index < weekCount * 7; index += 1) {
    const day = addDays(start, index);
    raw.push({ day, tokens: byDay.get(day) ?? 0, future: day > today });
  }

  const values = raw.map(() => 0);

  if (mode === "daily") {
    raw.forEach((cell, index) => (values[index] = cell.tokens));
  } else if (mode === "weekly") {
    for (let week = 0; week < weekCount; week += 1) {
      const slice = raw.slice(week * 7, week * 7 + 7);
      const total = slice.reduce((sum, cell) => sum + cell.tokens, 0);

      for (let day = 0; day < 7; day += 1) values[week * 7 + day] = total;
    }
  } else {
    let running = 0;
    raw.forEach((cell, index) => {
      running += cell.tokens;
      values[index] = running;
    });
  }

  const max = Math.max(0, ...values.filter((_, index) => !raw[index]?.future));
  const weeks: ProfileActivityCell[][] = [];
  const months: { week: number; month: number }[] = [];

  for (let week = 0; week < weekCount; week += 1) {
    const column: ProfileActivityCell[] = [];

    for (let weekday = 0; weekday < 7; weekday += 1) {
      const index = week * 7 + weekday;
      const cell = raw[index];

      if (!cell) continue;

      const value = cell.future ? 0 : (values[index] ?? 0);
      column.push({ day: cell.day, value, level: levelFor(value, max), future: cell.future });
    }

    weeks.push(column);
    const firstDay = column[0]?.day;
    const month = firstDay === undefined ? null : Number(firstDay.slice(5, 7)) - 1;

    if (month !== null && months.at(-1)?.month !== month) months.push({ week, month });
  }

  return { weeks, months };
}
