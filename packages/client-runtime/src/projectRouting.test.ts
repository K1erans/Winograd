import { PROJECT_ROUTE_MESSAGE_MAX_LENGTH, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  effectiveDraftProjectChoice,
  isRoutableFirstSend,
  planFirstSend,
  projectRouteMessage,
  shouldAskJev,
  withProjectRoute,
} from "./projectRouting.ts";

const alpha = ProjectId.make("alpha");
const beta = ProjectId.make("beta");
const gamma = ProjectId.make("gamma");
const known = new Set([alpha, beta]);

const routable = {
  isFirstSendFromDraft: true,
  isScratchProject: true,
  isMultiModelSend: false,
  isPlainAutoSend: true,
};

const askable = {
  choice: { kind: "auto" },
  serverRoutingEnabled: true,
  permitted: true,
  message: "fix the login bug",
} as const;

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

describe("isRoutableFirstSend", () => {
  it("allows a first, plain, single-model send from a New draft", () => {
    expect(isRoutableFirstSend(routable)).toBe(true);
  });

  it.each([
    ["a follow-up message", { isFirstSendFromDraft: false }],
    ["a project draft", { isScratchProject: false }],
    ["a multiple-model send", { isMultiModelSend: true }],
    ["a queued or steering send", { isPlainAutoSend: false }],
  ])("rejects %s", (_name, patch) => {
    expect(isRoutableFirstSend({ ...routable, ...patch })).toBe(false);
  });
});

describe("effectiveDraftProjectChoice", () => {
  it("keeps a chosen project this machine knows, and every other choice", () => {
    const project = { kind: "project", projectId: alpha } as const;
    expect(effectiveDraftProjectChoice(project, known)).toBe(project);
    expect(effectiveDraftProjectChoice({ kind: "chat" }, known)).toEqual({ kind: "chat" });
    expect(effectiveDraftProjectChoice({ kind: "auto" }, known)).toEqual({ kind: "auto" });
  });

  it("treats a chosen project it does not know as Auto, so Jev is asked", () => {
    const choice = effectiveDraftProjectChoice({ kind: "project", projectId: gamma }, known);
    expect(choice).toEqual({ kind: "auto" });
    expect(shouldAskJev({ ...askable, choice })).toBe(true);
  });
});

describe("shouldAskJev", () => {
  it("asks for Auto with routing on, permitted and a message", () => {
    expect(shouldAskJev(askable)).toBe(true);
  });

  it.each([
    ["a chat choice", { choice: { kind: "chat" } }],
    ["a chosen project", { choice: { kind: "project", projectId: alpha } }],
    ["routing disabled on the server", { serverRoutingEnabled: false }],
    ["a connection that cannot operate", { permitted: false }],
    ["an attachment-only message", { message: null }],
  ] as const)("does not ask for %s", (_name, patch) => {
    expect(shouldAskJev({ ...askable, ...patch })).toBe(false);
  });
});

describe("planFirstSend", () => {
  const auto = { kind: "auto" } as const;
  const base = { choice: auto, routeResult: null, knownProjectIds: known, fallbackProjectId: null };

  const picked = (projectId: ProjectId) => ({ projectId, route: { kind: "picked" } });
  const lastUsed = (projectId: ProjectId) => ({ projectId, route: { kind: "last_used" } });

  const jev = (projectId: ProjectId, score: number) => ({
    projectId,
    route: { kind: "jev", score },
  });

  it("sends a chat choice as a chat whatever Jev said", () => {
    const routeResult = { matches: [{ projectId: alpha, score: 0.9 }] };
    expect(
      planFirstSend({ ...base, choice: { kind: "chat" }, routeResult, fallbackProjectId: beta }),
    ).toEqual({ kind: "chat", notice: null });
  });

  it("starts a chosen project as picked, without a notice", () => {
    const routeResult = { matches: [{ projectId: beta, score: 0.9 }] };
    expect(
      planFirstSend({ ...base, choice: { kind: "project", projectId: alpha }, routeResult }),
    ).toEqual({ kind: "projects", targets: [picked(alpha)], notice: null });
  });

  it("treats a chosen project the client does not know as Auto", () => {
    const choice = { kind: "project", projectId: gamma } as const;
    expect(planFirstSend({ ...base, choice, fallbackProjectId: beta })).toEqual({
      kind: "projects",
      targets: [lastUsed(beta)],
      notice: null,
    });
    expect(planFirstSend({ ...base, choice })).toEqual({ kind: "chat", notice: null });
  });

  it("starts the single matched project with Jev's score", () => {
    const match = { projectId: alpha, score: 0.9 };
    expect(planFirstSend({ ...base, routeResult: { matches: [match] } })).toEqual({
      kind: "projects",
      targets: [jev(alpha, 0.9)],
      notice: null,
    });
  });

  it("keeps the best match first and the rest in order", () => {
    const first = { projectId: beta, score: 0.8 };
    const second = { projectId: alpha, score: 0.6 };
    expect(planFirstSend({ ...base, routeResult: { matches: [first, second] } })).toEqual({
      kind: "projects",
      targets: [jev(beta, 0.8), jev(alpha, 0.6)],
      notice: null,
    });
  });

  it("starts no more than the top three matches", () => {
    const ids = ["p1", "p2", "p3", "p4"].map((id) => ProjectId.make(id));
    const matches = ids.map((projectId, index) => ({ projectId, score: 0.9 - index * 0.05 }));

    const plan = planFirstSend({
      ...base,
      routeResult: { matches },
      knownProjectIds: new Set(ids),
    });

    expect(plan).toEqual({
      kind: "projects",
      targets: matches.slice(0, 3).map((match) => jev(match.projectId, match.score)),
      notice: null,
    });
  });

  it("drops projects the client does not know and repeated matches", () => {
    const unknown = { projectId: gamma, score: 0.9 };
    const match = { projectId: alpha, score: 0.5 };
    expect(planFirstSend({ ...base, routeResult: { matches: [unknown, match, match] } })).toEqual({
      kind: "projects",
      targets: [jev(alpha, 0.5)],
      notice: null,
    });
  });

  it("sends a chat when Jev answered with no known match, even with a fallback", () => {
    const unknown = { projectId: gamma, score: 0.9 };
    expect(
      planFirstSend({ ...base, routeResult: { matches: [] }, fallbackProjectId: alpha }),
    ).toEqual({ kind: "chat", notice: null });
    expect(
      planFirstSend({ ...base, routeResult: { matches: [unknown] }, fallbackProjectId: alpha }),
    ).toEqual({ kind: "chat", notice: null });
  });

  it.each(["missingKey", "keyRejected", "unavailable"] as const)(
    "falls back to the last-used project when Jev skipped with %s",
    (skipped) => {
      expect(
        planFirstSend({ ...base, routeResult: { matches: [], skipped }, fallbackProjectId: alpha }),
      ).toEqual({ kind: "projects", targets: [lastUsed(alpha)], notice: skipped });
    },
  );

  it.each(["missingKey", "keyRejected", "unavailable"] as const)(
    "sends a chat with the %s notice when there is no fallback",
    (skipped) => {
      expect(planFirstSend({ ...base, routeResult: { matches: [], skipped } })).toEqual({
        kind: "chat",
        notice: skipped,
      });
    },
  );

  it.each([
    ["Jev disabled", { matches: [], skipped: "disabled" }],
    ["Jev not asked", null],
  ] as const)("falls back quietly when %s", (_name, routeResult) => {
    expect(planFirstSend({ ...base, routeResult, fallbackProjectId: alpha })).toEqual({
      kind: "projects",
      targets: [lastUsed(alpha)],
      notice: null,
    });
    expect(planFirstSend({ ...base, routeResult })).toEqual({ kind: "chat", notice: null });
  });

  it("counts a fallback the client does not know as no fallback", () => {
    expect(planFirstSend({ ...base, fallbackProjectId: gamma })).toEqual({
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
