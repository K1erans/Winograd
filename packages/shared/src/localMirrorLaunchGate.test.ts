import { describe, expect, it } from "vite-plus/test";

import {
  classifyLocalMirrorEditorProfile,
  estimateWave1EtaMs,
  evaluateLocalMirrorLaunchGate,
  LOCAL_MIRROR_SLOW_WAN_THRESHOLD_MS,
} from "./localMirrorLaunchGate.ts";

describe("localMirrorLaunchGate", () => {
  it("classifies lightweight editors vs heavy whole-repo AST/vector indexers", () => {
    expect(classifyLocalMirrorEditorProfile({ editor: "file-manager" })).toBe("lightweight");
    expect(classifyLocalMirrorEditorProfile({ editor: "Emacs" })).toBe("lightweight");
    expect(classifyLocalMirrorEditorProfile({ editor: "neovim" })).toBe("lightweight");
    expect(classifyLocalMirrorEditorProfile({ editor: "nvim" })).toBe("lightweight");
    expect(classifyLocalMirrorEditorProfile({ isCustomTerminalProfile: true })).toBe("lightweight");
    expect(classifyLocalMirrorEditorProfile({ isTerminal: true })).toBe("lightweight");
    expect(classifyLocalMirrorEditorProfile({ editor: "vscode", isSingleFile: true })).toBe(
      "lightweight",
    );
    expect(
      classifyLocalMirrorEditorProfile({ editor: "vscode-insiders", isSingleFile: true }),
    ).toBe("lightweight");

    expect(classifyLocalMirrorEditorProfile({ editor: "cursor" })).toBe("heavy-indexer");
    expect(classifyLocalMirrorEditorProfile({ editor: "zed" })).toBe("heavy-indexer");
    expect(classifyLocalMirrorEditorProfile({ editor: "idea" })).toBe("heavy-indexer");
    expect(classifyLocalMirrorEditorProfile({ editor: "webstorm" })).toBe("heavy-indexer");
    expect(classifyLocalMirrorEditorProfile({ editor: "rustrover" })).toBe("heavy-indexer");
    expect(classifyLocalMirrorEditorProfile({ editor: "vscode", isSingleFile: false })).toBe(
      "heavy-indexer",
    );
    expect(classifyLocalMirrorEditorProfile({ editor: "vscode" })).toBe("heavy-indexer");
    expect(classifyLocalMirrorEditorProfile({})).toBe("heavy-indexer");
  });

  it("estimates remaining Wave 1 ETA from observed throughput and handles boundaries", () => {
    expect(
      estimateWave1EtaMs({
        wave1TotalBytes: 1_000_000,
        wave1ReceivedBytes: 1_000_000,
        elapsedMs: 100,
      }),
    ).toBe(0);

    expect(
      estimateWave1EtaMs({
        wave1TotalBytes: 0,
        wave1ReceivedBytes: 0,
        elapsedMs: 50,
      }),
    ).toBe(0);

    // 250 KB received in 250 ms => 1 MB/s => 750 KB remaining => 750 ms ETA
    expect(
      estimateWave1EtaMs({
        wave1TotalBytes: 1_000_000,
        wave1ReceivedBytes: 250_000,
        elapsedMs: 250,
      }),
    ).toBe(750);

    // Before Wave 1 bytes arrive, can fall back to Wave 0 observed throughput
    expect(
      estimateWave1EtaMs({
        wave1TotalBytes: 2_000_000,
        wave1ReceivedBytes: 0,
        elapsedMs: 0,
        observedBytesPerSec: 1_000_000,
      }),
    ).toBe(2000);

    // Insufficient data returns null
    expect(
      estimateWave1EtaMs({
        wave1TotalBytes: 1_000_000,
        wave1ReceivedBytes: 0,
        elapsedMs: 0,
      }),
    ).toBeNull();
  });

  it("launches at Wave 0+1 by default on fast links (Wave 1 ETA <= 600 ms)", () => {
    expect(LOCAL_MIRROR_SLOW_WAN_THRESHOLD_MS).toBe(600);

    const waitingFastLightweight = evaluateLocalMirrorLaunchGate({
      target: { editor: "file-manager" },
      wave0Complete: true,
      wave1Complete: false,
      wave1EtaMs: 250,
    });

    expect(waitingFastLightweight).toEqual({
      action: "wait",
      launchWave: null,
      editorClass: "lightweight",
      isSlowWan: false,
      showProgressUi: false,
      canOpenNow: true,
      reason: "waiting-wave1-fast",
    });

    const readyWave1 = evaluateLocalMirrorLaunchGate({
      target: { editor: "cursor" },
      wave0Complete: true,
      wave1Complete: true,
      wave1EtaMs: 0,
    });

    expect(readyWave1).toEqual({
      action: "launch",
      launchWave: 1,
      editorClass: "heavy-indexer",
      isSlowWan: false,
      showProgressUi: false,
      canOpenNow: false,
      reason: "wave1-ready",
    });
  });

  it("applies the slow-WAN (> 600 ms ETA) rule: auto-launches lightweight at Wave 0, gates heavy indexers with Open now override", () => {
    const slowLightweight = evaluateLocalMirrorLaunchGate({
      target: { editor: "Emacs", isCustomTerminalProfile: true },
      wave0Complete: true,
      wave1Complete: false,
      wave1EtaMs: 1400,
    });

    expect(slowLightweight).toEqual({
      action: "launch",
      launchWave: 0,
      editorClass: "lightweight",
      isSlowWan: true,
      showProgressUi: false,
      canOpenNow: false,
      reason: "slow-wan-lightweight-wave0",
    });

    const slowHeavy = evaluateLocalMirrorLaunchGate({
      target: { editor: "cursor" },
      wave0Complete: true,
      wave1Complete: false,
      wave1EtaMs: 1400,
    });

    expect(slowHeavy).toEqual({
      action: "wait",
      launchWave: null,
      editorClass: "heavy-indexer",
      isSlowWan: true,
      showProgressUi: true,
      canOpenNow: true,
      reason: "waiting-wave1-slow-wan",
    });

    const slowHeavyOpenNow = evaluateLocalMirrorLaunchGate({
      target: { editor: "cursor" },
      wave0Complete: true,
      wave1Complete: false,
      wave1EtaMs: 1400,
      openNowOverride: true,
    });

    expect(slowHeavyOpenNow).toEqual({
      action: "launch",
      launchWave: 0,
      editorClass: "heavy-indexer",
      isSlowWan: true,
      showProgressUi: false,
      canOpenNow: false,
      reason: "user-open-now-override",
    });

    // Cannot launch before Wave 0 finishes, even with openNowOverride
    const beforeWave0 = evaluateLocalMirrorLaunchGate({
      target: { editor: "cursor" },
      wave0Complete: false,
      wave1Complete: false,
      wave1EtaMs: 1400,
      openNowOverride: true,
    });

    expect(beforeWave0.action).toBe("wait");
    expect(beforeWave0.canOpenNow).toBe(false);
    expect(beforeWave0.reason).toBe("waiting-wave0");
  });
});
