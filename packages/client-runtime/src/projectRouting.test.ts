import { PROJECT_ROUTE_MESSAGE_MAX_LENGTH, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  planProjectRoute,
  projectRouteMessage,
  shouldRouteFirstSend,
  withProjectRoute,
} from "./projectRouting.ts";

const alpha = ProjectId.make("alpha");
const beta = ProjectId.make("beta");
const gamma = ProjectId.make("gamma");
const known = new Set([alpha, beta]);

const routable = {
  isFirstSendFromDraft: true,
  isScratchProject: true,
  serverRoutingEnabled: true,
  toggledOn: true,
  permitted: true,
  isMultiModelSend: false,
  isPlainAutoSend: true,
  message: "fix the login bug",
};

describe("projectRouteMessage", () => {
  it("trims, cuts to the limit and drops empty text", () => {
    expect(projectRouteMessage("  hello  ")).toBe("hello");
    expect(projectRouteMessage("   ")).toBeNull();
    expect(projectRouteMessage("")).toBeNull();
    expect(projectRouteMessage("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH + 50))).toHaveLength(
      PROJECT_ROUTE_MESSAGE_MAX_LENGTH,
    );
  });

  it("never ends on half a surrogate pair or on whitespace", () => {
    const cut = projectRouteMessage("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1) + "😀");
    expect(cut).toBe("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1));
    expect(projectRouteMessage("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1) + " b")).toBe(
      "a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1),
    );
  });
});

describe("shouldRouteFirstSend", () => {
  it("asks for a first send from a No-project draft", () => {
    expect(shouldRouteFirstSend(routable)).toBe(true);
  });

  it("sends without routing when the toggle is off", () => {
    expect(shouldRouteFirstSend({ ...routable, toggledOn: false })).toBe(false);
  });

  it.each([
    ["a follow-up message", { isFirstSendFromDraft: false }],
    ["a project draft", { isScratchProject: false }],
    ["routing disabled on the server", { serverRoutingEnabled: false }],
    ["a connection that cannot operate", { permitted: false }],
    ["a multiple-model send", { isMultiModelSend: true }],
    ["a queued or steering send", { isPlainAutoSend: false }],
    ["an attachment-only message", { message: null }],
  ])("does not ask for %s", (_name, patch) => {
    expect(shouldRouteFirstSend({ ...routable, ...patch })).toBe(false);
  });
});

describe("planProjectRoute", () => {
  it("sends a chat when nothing matched", () => {
    expect(planProjectRoute({ matches: [] }, known)).toEqual({ kind: "chat", notice: null });
  });

  it("starts the single matched project", () => {
    const match = { projectId: alpha, score: 0.9 };
    expect(planProjectRoute({ matches: [match] }, known)).toEqual({
      kind: "projects",
      primary: match,
      others: [],
    });
  });

  it("keeps the best match as primary and the rest in order", () => {
    const first = { projectId: beta, score: 0.8 };
    const second = { projectId: alpha, score: 0.6 };
    expect(planProjectRoute({ matches: [first, second] }, known)).toEqual({
      kind: "projects",
      primary: first,
      others: [second],
    });
  });

  it("starts no more than the top three matches", () => {
    const ids = ["p1", "p2", "p3", "p4"].map((id) => ProjectId.make(id));
    const matches = ids.map((projectId, index) => ({ projectId, score: 0.9 - index * 0.05 }));
    const plan = planProjectRoute({ matches }, new Set(ids));

    expect(plan).toEqual({ kind: "projects", primary: matches[0], others: matches.slice(1, 3) });
  });

  it("drops projects the client does not know and repeated matches", () => {
    const unknown = { projectId: gamma, score: 0.9 };
    const match = { projectId: alpha, score: 0.5 };
    expect(planProjectRoute({ matches: [unknown, match, match] }, known)).toEqual({
      kind: "projects",
      primary: match,
      others: [],
    });
    expect(planProjectRoute({ matches: [unknown] }, known)).toEqual({ kind: "chat", notice: null });
  });

  it.each(["missingKey", "keyRejected", "unavailable"] as const)(
    "reports %s as a notice on the chat",
    (skipped) => {
      expect(planProjectRoute({ matches: [], skipped }, known)).toEqual({
        kind: "chat",
        notice: skipped,
      });
    },
  );

  it("stays quiet when routing is disabled", () => {
    expect(planProjectRoute({ matches: [], skipped: "disabled" }, known)).toEqual({
      kind: "chat",
      notice: null,
    });
  });
});

describe("withProjectRoute", () => {
  it("creates the context when the message had none", () => {
    expect(withProjectRoute(undefined, 0.7)).toEqual({
      version: 1,
      records: [],
      projectRoute: { score: 0.7 },
    });
  });

  it("keeps the context the message already had", () => {
    const context = { version: 1, records: [] } as const;
    expect(withProjectRoute(context, 0.4)).toEqual({ ...context, projectRoute: { score: 0.4 } });
  });
});
