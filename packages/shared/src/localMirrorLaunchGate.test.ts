import { describe, expect, it } from "vite-plus/test";
import * as G from "./localMirrorLaunchGate.ts";

describe("localMirrorLaunchGate", () => {
  it("classifies editors, estimates ETA, and evaluates fast-link & slow-WAN launch gates", () => {
    expect(
      [
        { editor: "file-manager" },
        { editor: "Emacs" },
        { isTerminal: true },
        { editor: "vscode", isSingleFile: true },
        { editor: "cursor" },
        { editor: "zed" },
        {},
      ].map(G.classifyLocalMirrorEditorProfile),
    ).toEqual([
      "lightweight",
      "lightweight",
      "lightweight",
      "lightweight",
      "heavy-indexer",
      "heavy-indexer",
      "heavy-indexer",
    ]);

    const eta = (
      wave1TotalBytes: number,
      wave1ReceivedBytes: number,
      elapsedMs: number,
      observedBytesPerSec?: number,
    ) =>
      G.estimateWave1EtaMs({ wave1TotalBytes, wave1ReceivedBytes, elapsedMs, observedBytesPerSec });

    expect([eta(1e6, 1e6, 100), eta(1e6, 25e4, 250), eta(2e6, 0, 0, 1e6), eta(1e6, 0, 0)]).toEqual([
      0,
      750,
      2000,
      null,
    ]);

    const gate = (
      target: G.LocalMirrorEditorLaunchTarget,
      wave0Complete: boolean,
      wave1Complete: boolean,
      wave1EtaMs: number,
      openNowOverride = false,
    ) =>
      G.evaluateLocalMirrorLaunchGate({
        target,
        wave0Complete,
        wave1Complete,
        wave1EtaMs,
        openNowOverride,
      });

    expect([
      gate({ editor: "file-manager" }, true, false, 250),
      gate({ editor: "cursor" }, true, true, 0),
      gate({ editor: "Emacs" }, true, false, 1400),
      gate({ editor: "cursor" }, true, false, 1400),
      gate({ editor: "cursor" }, true, false, 1400, true),
      gate({ editor: "cursor" }, false, false, 1400, true),
    ]).toMatchObject([
      { action: "wait", reason: "waiting-wave1-fast" },
      { action: "launch", launchWave: 1, reason: "wave1-ready" },
      { action: "launch", launchWave: 0, reason: "slow-wan-lightweight-wave0" },
      { action: "wait", showProgressUi: true, canOpenNow: true, reason: "waiting-wave1-slow-wan" },
      { action: "launch", launchWave: 0, reason: "user-open-now-override" },
      { action: "wait", canOpenNow: false, reason: "waiting-wave0" },
    ]);
  });
});
