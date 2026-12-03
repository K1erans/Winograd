const SLOW_WAN_THRESHOLD_MS = 600;

const LIGHTWEIGHT = new Set([
  "file-manager",
  "finder",
  "explorer",
  "files",
  "emacs",
  "neovim",
  "nvim",
  "vim",
  "vi",
  "helix",
  "hx",
  "nano",
  "micro",
  "kakoune",
]);

const SINGLE_FILE_LIGHT = new Set(["vscode", "vscode-insiders", "vscodium"]);

export interface LocalMirrorEditorLaunchTarget {
  readonly editor?: string | undefined;
  readonly isCustomTerminalProfile?: boolean | undefined;
  readonly isSingleFile?: boolean | undefined;
  readonly isTerminal?: boolean | undefined;
}

export interface LocalMirrorLaunchGateDecision {
  readonly action: "launch" | "wait";
  readonly launchWave: 0 | 1 | null;
  readonly editorClass: "lightweight" | "heavy-indexer";
  readonly isSlowWan: boolean;
  readonly showProgressUi: boolean;
  readonly canOpenNow: boolean;
  readonly reason:
    | "wave1-ready"
    | "slow-wan-lightweight-wave0"
    | "user-open-now-override"
    | "waiting-wave0"
    | "waiting-wave1-fast"
    | "waiting-wave1-slow-wan";
}

export function classifyLocalMirrorEditorProfile(
  t: LocalMirrorEditorLaunchTarget,
): "lightweight" | "heavy-indexer" {
  if (t.isCustomTerminalProfile || t.isTerminal) return "lightweight";
  const name = t.editor?.trim().toLowerCase() ?? "";

  return name &&
    (LIGHTWEIGHT.has(name) ||
      [...LIGHTWEIGHT].some((n) => n.length >= 4 && name.includes(n)) ||
      (t.isSingleFile && SINGLE_FILE_LIGHT.has(name)))
    ? "lightweight"
    : "heavy-indexer";
}

export function estimateWave1EtaMs(i: {
  readonly wave1TotalBytes: number;
  readonly wave1ReceivedBytes: number;
  readonly elapsedMs: number;
  readonly observedBytesPerSec?: number | undefined;
}): number | null {
  const rem = Math.max(0, i.wave1TotalBytes - i.wave1ReceivedBytes);

  if (rem === 0) return 0;

  const rate =
    i.wave1ReceivedBytes > 0 && i.elapsedMs > 0
      ? (i.wave1ReceivedBytes * 1000) / i.elapsedMs
      : i.observedBytesPerSec && Number.isFinite(i.observedBytesPerSec) && i.observedBytesPerSec > 0
        ? i.observedBytesPerSec
        : null;

  return rate && rate > 0 ? Math.max(0, Math.round((rem / rate) * 1000)) : null;
}

export function evaluateLocalMirrorLaunchGate(i: {
  readonly target: LocalMirrorEditorLaunchTarget;
  readonly wave0Complete: boolean;
  readonly wave1Complete: boolean;
  readonly wave1EtaMs: number | null;
  readonly openNowOverride?: boolean;
}): LocalMirrorLaunchGateDecision {
  const editorClass = classifyLocalMirrorEditorProfile(i.target);
  const isSlowWan = i.wave1EtaMs !== null && i.wave1EtaMs > SLOW_WAN_THRESHOLD_MS;

  const mk = (
    action: "launch" | "wait",
    launchWave: 0 | 1 | null,
    showProgressUi: boolean,
    canOpenNow: boolean,
    reason: LocalMirrorLaunchGateDecision["reason"],
  ): LocalMirrorLaunchGateDecision => ({
    action,
    launchWave,
    editorClass,
    isSlowWan,
    showProgressUi,
    canOpenNow,
    reason,
  });

  if (i.wave0Complete && i.wave1Complete) return mk("launch", 1, false, false, "wave1-ready");

  if (!i.wave0Complete)
    return mk("wait", null, isSlowWan && editorClass === "heavy-indexer", false, "waiting-wave0");

  if (i.openNowOverride) return mk("launch", 0, false, false, "user-open-now-override");

  if (isSlowWan && editorClass === "lightweight")
    return mk("launch", 0, false, false, "slow-wan-lightweight-wave0");

  return isSlowWan
    ? mk("wait", null, true, true, "waiting-wave1-slow-wan")
    : mk("wait", null, false, true, "waiting-wave1-fast");
}
