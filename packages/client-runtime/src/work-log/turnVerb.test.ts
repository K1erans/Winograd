import { describe, expect, it } from "vite-plus/test";

import { workedTurnLabel, workingTurnLabel } from "./turnVerb.ts";

describe("turn verb", () => {
  it("keeps one verb from the live row to the finished fold", () => {
    for (const runId of ["run-1", "run-2", "turn-1", "runless:abc", null]) {
      const working = workingTurnLabel(runId);
      const stem = working.replace(/ing$/, "");

      expect(working).toMatch(/ing$/);
      expect(workedTurnLabel(runId, "2m 13s")).toMatch(new RegExp(`^${stem}\\S* for 2m 13s$`));
      expect(workedTurnLabel(runId, null)).toMatch(new RegExp(`^${stem}\\S*$`));
    }
  });

  it("rotates verbs across runs", () => {
    const verbs = new Set(Array.from({ length: 40 }, (_, i) => workingTurnLabel(`run-${i}`)));

    expect(verbs.size).toBeGreaterThan(1);
  });
});
