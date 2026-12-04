import { describe, expect, it } from "vite-plus/test";

import { githubCloneTarget, joinHostPath } from "./projectContext.logic";

describe("githubCloneTarget", () => {
  it("reads owner/repository shorthand and clone URLs", () => {
    expect(githubCloneTarget("pingdotgg/t3code")).toEqual({
      remoteUrl: "https://github.com/pingdotgg/t3code.git",
      name: "t3code",
    });
    expect(githubCloneTarget("https://github.com/pingdotgg/t3code.git")).toEqual({
      remoteUrl: "https://github.com/pingdotgg/t3code.git",
      name: "t3code",
    });
    expect(githubCloneTarget("git@github.com:pingdotgg/t3code.git")?.name).toBe("t3code");
  });

  it("rejects text that names no repository", () => {
    expect(githubCloneTarget("")).toBeNull();
    expect(githubCloneTarget("just words")).toBeNull();
    expect(githubCloneTarget("file:///etc")).toBeNull();
  });
});

describe("joinHostPath", () => {
  it("uses the host's separator", () => {
    expect(joinHostPath("/state/ctx", "repo")).toBe("/state/ctx/repo");
    expect(joinHostPath("C:\\state\\ctx", "repo")).toBe("C:\\state\\ctx\\repo");
  });
});
