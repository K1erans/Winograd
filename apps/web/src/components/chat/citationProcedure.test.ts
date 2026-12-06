import { MessageId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { TimelineEntry } from "../../session-logic";
import { Data } from "effect";
import {
  CitationPhase,
  CitedHistoryOutcome,
  type CitedThreadSnapshot,
  loadCitedHistory,
  resolveCitationPhase,
} from "./citationProcedure";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type HistoryPageResult = Awaited<ReturnType<Parameters<typeof loadCitedHistory>[0]["loadThrough"]>>;

const HistoryPageResult = Data.taggedEnum<HistoryPageResult>();

const failedWith = (title: string) =>
  CitedHistoryOutcome.failed({ title, description: expect.any(String) });

function scriptedHistory(snapshots: ReadonlyArray<CitedThreadSnapshot | null>) {
  const controller = new AbortController();
  let reads = 0;
  let loads = 0;

  return {
    controller,
    get loads() {
      return loads;
    },
    run: (results: ReadonlyArray<"loaded" | "noop" | "error"> = []) =>
      loadCitedHistory({
        signal: controller.signal,
        readThread: async () => snapshots[Math.min(reads++, snapshots.length - 1)] ?? null,
        loadThrough: async () => {
          const result = results[loads++] ?? "loaded";

          return result === "error"
            ? HistoryPageResult.error({ message: "offline" })
            : HistoryPageResult[result]();
        },
      }),
  };
}

const notLoaded = { message: null, hasMoreHistory: true } satisfies CitedThreadSnapshot;

describe("loadCitedHistory", () => {
  it("pages history toward a response outside the loaded window", async () => {
    const history = scriptedHistory([
      notLoaded,
      notLoaded,
      { message: "assistant", hasMoreHistory: true },
    ]);

    await expect(history.run()).resolves.toEqual(CitedHistoryOutcome.found());
    expect(history.loads).toBe(2);
  });

  it("reports an unavailable response once the thread has no more history", async () => {
    const history = scriptedHistory([notLoaded, { message: null, hasMoreHistory: false }]);
    await expect(history.run()).resolves.toMatchObject(
      failedWith("The cited response is unavailable"),
    );
  });
});

describe("resolveCitationPhase", () => {
  const at = "2026-01-01T00:00:00Z";
  const messageId = MessageId.make("cited");
  const runId = RunId.make("run-1");

  const entry: TimelineEntry = {
    kind: "message",
    id: "cited-entry",
    createdAt: at,
    message: {
      id: messageId,
      role: "assistant",
      text: "Answer",
      runId,
      streaming: false,
      createdAt: at,
      updatedAt: at,
    },
  };

  // SAFETY: resolveCitationPhase reads only a row's kind, id, and message id.
  const row = {
    kind: "message",
    id: "cited-row",
    message: entry.message,
  } as MessagesTimelineRow;

  const phase = (input: {
    history?: "loading" | "found" | "failed";
    entries?: ReadonlyArray<TimelineEntry>;
    rows?: ReadonlyArray<MessagesTimelineRow>;
  }) =>
    resolveCitationPhase({
      history: { _tag: input.history ?? "loading" },
      messageId,
      entries: input.entries ?? [],
      rows: input.rows ?? [],
    });

  it("expands the turn that folds the cited response", () => {
    expect(phase({ entries: [entry] })).toEqual(CitationPhase.expanding());
  });

  it("is ready once the cited response has a row, even before paging settles", () => {
    expect(phase({ entries: [entry], rows: [row] })).toEqual(
      CitationPhase.ready({ rowId: "cited-row" }),
    );
  });
});
