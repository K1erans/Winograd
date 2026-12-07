import { describe, expect, it } from "vite-plus/test";
import {
  cancelDaysField,
  commitDaysField,
  daysField,
  type DaysField,
  editDaysField,
  failDaysField,
  syncDaysField,
} from "./SettingsPanels.logic";

const autoSettle = { min: 1, max: 90 };
const lookback = { min: 1, max: 365 };

const type = (field: DaysField, ...drafts: string[]) => drafts.reduce(editDaysField, field);

describe("days field", () => {
  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(daysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitDaysField(typed, autoSettle);
    expect(committed.submit).toBe(30);
    expect(commitDaysField(committed.field, autoSettle).submit).toBeNull();

    const confirmed = syncDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j outside 1-90", (draft) => {
    const committed = commitDaysField(type(daysField(14), draft), autoSettle);
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });

  it.each(["0", "366", "1.5", "", "-3", "abc"])(
    "restores the saved value for %j outside 1-365",
    (draft) => {
      const committed = commitDaysField(type(daysField(30), draft), lookback);
      expect(committed.submit).toBeNull();
      expect(committed.field).toMatchObject({ draft: "30", dirty: false });
    },
  );

  it.each([
    ["1", 1],
    ["365", 365],
    [" 91 ", 91],
  ])("saves %j inside 1-365", (draft, days) => {
    expect(commitDaysField(type(daysField(30), draft), lookback).submit).toBe(days);
  });

  it("puts back the saved value on cancel and after a failed save", () => {
    expect(cancelDaysField(type(daysField(30), "90"))).toMatchObject({
      draft: "30",
      dirty: false,
    });

    const committed = commitDaysField(type(daysField(30), "90"), lookback);
    expect(failDaysField(committed.field, committed.field.revision)).toMatchObject({
      draft: "30",
      pending: null,
    });
  });
});
