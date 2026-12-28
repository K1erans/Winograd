import { describe, expect, it } from "@effect/vitest";

import {
  applyReviewerChanges,
  hostReviewerQuery,
  mergeReviewerCandidates,
  reviewerCandidateView,
  reviewerKey,
} from "./pullRequestReviewers.ts";

const reviewer = (
  login: string,
  { isRequested = false, name = null, kind = "user" } = {} as {
    isRequested?: boolean;
    name?: string | null;
    kind?: "user" | "team";
  },
) => ({ login, name, avatarUrl: null, id: login, kind, isRequested });

describe("applyReviewerChanges", () => {
  it("removes before adding and sends 26 additions in batches of 25 and 1", async () => {
    const additions = Array.from({ length: 26 }, (_, i) => reviewer(String(i)));
    const previous = reviewer("previous", { isRequested: true });
    const draft = new Map(
      [...additions, previous].map((item) => [
        reviewerKey(item),
        { item, selected: !item.isRequested },
      ]),
    );
    const writes: { requested: boolean; logins: string[] }[] = [];
    const changed = await applyReviewerChanges(
      { draft, loaded: null, searched: null },
      (people, requested) => {
        writes.push({ requested, logins: people.map((person) => person.login) });
        return Promise.resolve();
      },
    );

    expect(changed).toBe(true);
    expect(writes).toEqual([
      { requested: false, logins: ["previous"] },
      { requested: true, logins: additions.slice(0, 25).map((person) => person.login) },
      { requested: true, logins: ["25"] },
    ]);
  });

  it("skips a request already reflected in loaded rows despite a stale search result", async () => {
    const item = reviewer("ada");
    const changed = await applyReviewerChanges(
      {
        draft: new Map([[reviewerKey(item), { item, selected: true }]]),
        loaded: { candidates: [reviewer("ada", { isRequested: true })], truncated: true },
        searched: { candidates: [item], truncated: false },
      },
      () => expect.fail("Already requested reviewer was sent again"),
    );

    expect(changed).toBe(false);
  });

  it("sends nothing when the picker closes without edits", async () => {
    const changed = await applyReviewerChanges(
      { draft: new Map(), loaded: null, searched: null },
      () => expect.fail("Empty draft triggered a reviewer write"),
    );

    expect(changed).toBe(false);
  });
});

describe("mergeReviewerCandidates", () => {
  it("narrows the loaded candidates by login or name", () => {
    const loaded = [
      reviewer("ada"),
      reviewer("grace", { name: "Grace Hopper" }),
      reviewer("linus"),
    ];
    expect(mergeReviewerCandidates(loaded, [], "HOP").map((entry) => entry.login)).toEqual([
      "grace",
    ]);
  });

  it("matches accented names and logins from an unaccented query", () => {
    const loaded = [reviewer("jose", { name: "José Núñez" }), reviewer("zoë"), reviewer("noel")];
    expect(mergeReviewerCandidates(loaded, [], "nunez").map((entry) => entry.login)).toEqual([
      "jose",
    ]);
    expect(mergeReviewerCandidates(loaded, [], "zoe").map((entry) => entry.login)).toEqual(["zoë"]);
  });

  it("matches Greek sigma at the end of a query or a reviewer name", () => {
    const kostas = reviewer("kostas", { name: "Κωνσταντίνος" });
    const nikos = reviewer("nikos", { name: "Νίκος" });
    const loaded = [kostas, nikos];
    expect(mergeReviewerCandidates(loaded, [], "ΚΩΝΣ")).toEqual([kostas]);
    expect(mergeReviewerCandidates(loaded, [], "νίκοσ")).toEqual([nikos]);
  });

  it("adds candidates only the host's search found, after the loaded ones", () => {
    const loaded = [reviewer("ada"), reviewer("adam")];
    const searched = [reviewer("adam"), reviewer("adalbert")];
    expect(mergeReviewerCandidates(loaded, searched, "ada").map((entry) => entry.login)).toEqual([
      "ada",
      "adam",
      "adalbert",
    ]);
  });

  it("keeps a host match on a field absent from the loaded row", () => {
    const loaded = [reviewer("ada", { isRequested: true })];
    expect(mergeReviewerCandidates(loaded, [reviewer("ada")], "ada@example.com")).toEqual(loaded);
  });
});

describe("reviewerCandidateView", () => {
  const firstPage = { candidates: [reviewer("ada"), reviewer("grace")], truncated: true };
  const idle = { data: null, isPending: false, error: null };

  it.each([
    {
      name: "a host without search, as from an older server, narrows the loaded page itself",
      searchable: false,
      query: "zed",
      debouncedQuery: "zed",
      search: idle,
      expected: { hostQuery: null, logins: [], searchPending: false, truncation: "unsearchable" },
    },
    {
      name: "a searchable host is asked once the debounce catches up",
      searchable: true,
      query: "zed",
      debouncedQuery: "zed",
      search: {
        data: { candidates: [reviewer("zed")], truncated: false },
        isPending: false,
        error: null,
      },
      expected: { hostQuery: "zed", logins: ["zed"], searchPending: false, truncation: null },
    },
    {
      name: "an empty query lists the loaded page and offers search",
      searchable: true,
      query: "",
      debouncedQuery: "",
      search: idle,
      expected: {
        hostQuery: null,
        logins: ["ada", "grace"],
        searchPending: false,
        truncation: "searchable",
      },
    },
  ])("$name", ({ searchable, query, debouncedQuery, search, expected }) => {
    const input = { loaded: firstPage, searchable, query, debouncedQuery };
    const view = reviewerCandidateView({ ...input, search });
    expect({
      hostQuery: hostReviewerQuery(input),
      logins: view.candidates.map((entry) => entry.login),
      searchPending: view.searchPending,
      truncation: view.truncation,
    }).toEqual(expected);
  });
});
