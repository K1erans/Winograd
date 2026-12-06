import {
  ComposerContextId,
  GuestMessageId,
  PROJECT_ROUTE_MESSAGE_MAX_LENGTH,
  ProjectId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  effectiveDraftProjectChoice,
  isRoutableFirstSend,
  planFirstSend,
  projectRouteMessage,
  shouldAskJev,
  withProjectRoute,
  withProjectRouteNoMatch,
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
  hasProjects: true,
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
    ["a client that knows no projects", { hasProjects: false }],
    ["a connection that cannot operate", { permitted: false }],
    ["an attachment-only message", { message: null }],
  ] as const)("does not ask for %s", (_name, patch) => {
    expect(shouldAskJev({ ...askable, ...patch })).toBe(false);
  });
});

describe("planFirstSend", () => {
  const base = {
    choice: { kind: "auto" },
    routeResult: null,
    routingEnabled: true,
    knownProjectIds: known,
  } as const;

  const matchAlpha = { matches: [{ projectId: alpha, score: 0.9 }] };

  it("sends Auto as a chat with the disabled notice when routing is off", () => {
    const skipped = { kind: "skipped", notice: "disabled" };
    expect(planFirstSend({ ...base, routingEnabled: false })).toEqual(skipped);
    expect(planFirstSend({ ...base, routingEnabled: false, routeResult: matchAlpha })).toEqual(
      skipped,
    );
  });

  it.each([true, false])(
    "sends a chat choice as a chat whatever Jev said (routing on: %s)",
    (routingEnabled) => {
      expect(
        planFirstSend({
          ...base,
          choice: { kind: "chat" },
          routeResult: matchAlpha,
          routingEnabled,
        }),
      ).toEqual({ kind: "chat" });
    },
  );

  it.each([true, false])("starts a chosen project as picked (routing on: %s)", (routingEnabled) => {
    const routeResult = { matches: [{ projectId: beta, score: 0.9 }] };
    const choice = { kind: "project", projectId: alpha } as const;
    expect(planFirstSend({ ...base, choice, routeResult, routingEnabled })).toEqual({
      kind: "project",
      target: { projectId: alpha, route: { kind: "picked" } },
    });
  });

  it("treats a chosen project the client does not know as Auto", () => {
    const choice = { kind: "project", projectId: gamma } as const;
    expect(planFirstSend({ ...base, choice, routingEnabled: false })).toEqual({
      kind: "skipped",
      notice: "disabled",
    });
    expect(planFirstSend({ ...base, choice, routeResult: matchAlpha })).toEqual({
      kind: "project",
      target: { projectId: alpha, route: { kind: "jev", score: 0.9 } },
    });
  });

  it.each([true, false])(
    "sends Auto as a plain chat when the client knows no projects (routing on: %s)",
    (routingEnabled) => {
      expect(
        planFirstSend({ ...base, routingEnabled, knownProjectIds: new Set(), routeResult: null }),
      ).toEqual({ kind: "chat" });
    },
  );

  it("sends a plain chat when routing is on but Jev was not asked", () => {
    expect(planFirstSend(base)).toEqual({ kind: "chat" });
  });

  it.each(["disabled", "missingKey", "keyRejected", "unavailable"] as const)(
    "sends a chat with the %s notice when Jev skipped",
    (skipped) => {
      expect(planFirstSend({ ...base, routeResult: { matches: [], skipped } })).toEqual({
        kind: "skipped",
        notice: skipped,
      });
    },
  );

  it("starts the matched project with Jev's score", () => {
    expect(planFirstSend({ ...base, routeResult: matchAlpha })).toEqual({
      kind: "project",
      target: { projectId: alpha, route: { kind: "jev", score: 0.9 } },
    });
  });

  it("starts only the first known match when Jev returned several", () => {
    const matches = [
      { projectId: gamma, score: 0.95 },
      { projectId: beta, score: 0.8 },
      { projectId: alpha, score: 0.75 },
    ];

    expect(planFirstSend({ ...base, routeResult: { matches } })).toEqual({
      kind: "project",
      target: { projectId: beta, route: { kind: "jev", score: 0.8 } },
    });
  });

  it("flags a no-match chat when Jev answered with no matches", () => {
    expect(planFirstSend({ ...base, routeResult: { matches: [] } })).toEqual({ kind: "noMatch" });
  });

  it("sends a plain chat when Jev matched only projects the client does not know", () => {
    const routeResult = { matches: [{ projectId: gamma, score: 0.9 }] };
    expect(planFirstSend({ ...base, routeResult })).toEqual({ kind: "chat" });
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

describe("withProjectRouteNoMatch", () => {
  it("creates the context when the message had none", () => {
    expect(withProjectRouteNoMatch(undefined)).toEqual({
      version: 1,
      records: [],
      projectRouteNoMatch: true,
    });
  });

  it("keeps the records, guest and route the message already had", () => {
    const context = {
      version: 1,
      records: [
        {
          version: 1,
          kind: "file",
          contextId: ComposerContextId.make("readme"),
          label: "README.md",
          attachmentId: "readme",
          name: "README.md",
          mimeType: "text/markdown",
          sizeBytes: 12,
        },
      ],
      guest: { guestMessageId: GuestMessageId.make("g1"), name: "Ada", text: "hi" },
      projectRoute: { score: 0.4 },
    } as const;

    expect(withProjectRouteNoMatch(context)).toEqual({ ...context, projectRouteNoMatch: true });
  });
});
