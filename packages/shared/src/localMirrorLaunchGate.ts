export const LOCAL_MIRROR_SLOW_WAN_THRESHOLD_MS = 600;

export type LocalMirrorEditorClass = "lightweight" | "heavy-indexer";

export interface LocalMirrorEditorLaunchTarget {
  readonly editor?: string;
  readonly isCustomTerminalProfile?: boolean;
  readonly isSingleFile?: boolean;
  readonly isTerminal?: boolean;
}

export interface LocalMirrorWave1EtaInput {
  readonly wave1TotalBytes: number;
  readonly wave1ReceivedBytes: number;
  readonly elapsedMs: number;
  readonly observedBytesPerSec?: number;
}

export interface LocalMirrorLaunchGateInput {
  readonly target: LocalMirrorEditorLaunchTarget;
  readonly wave0Complete: boolean;
  readonly wave1Complete: boolean;
  readonly wave1EtaMs: number | null;
  readonly openNowOverride?: boolean;
  readonly slowWanThresholdMs?: number;
}

export type LocalMirrorLaunchGateReason =
  | "wave1-ready"
  | "slow-wan-lightweight-wave0"
  | "user-open-now-override"
  | "waiting-wave0"
  | "waiting-wave1-fast"
  | "waiting-wave1-slow-wan";

export interface LocalMirrorLaunchGateDecision {
  readonly action: "launch" | "wait";
  readonly launchWave: 0 | 1 | null;
  readonly editorClass: LocalMirrorEditorClass;
  readonly isSlowWan: boolean;
  readonly showProgressUi: boolean;
  readonly canOpenNow: boolean;
  readonly reason: LocalMirrorLaunchGateReason;
}

const LIGHTWEIGHT_EDITOR_NAMES = new Set([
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

const SINGLE_FILE_LIGHTWEIGHT_EDITORS = new Set(["vscode", "vscode-insiders", "vscodium"]);

export function classifyLocalMirrorEditorProfile(
  target: LocalMirrorEditorLaunchTarget,
): LocalMirrorEditorClass {
  if (target.isCustomTerminalProfile === true || target.isTerminal === true) {
    return "lightweight";
  }

  const normalized = target.editor?.trim().toLowerCase() ?? "";

  if (normalized.length === 0) {
    return "heavy-indexer";
  }

  if (LIGHTWEIGHT_EDITOR_NAMES.has(normalized)) {
    return "lightweight";
  }

  // Match custom profile display names like "Emacs (terminal)" or "Neovim".
  for (const name of LIGHTWEIGHT_EDITOR_NAMES) {
    if (name.length >= 4 && normalized.includes(name)) {
      return "lightweight";
    }
  }

  if (target.isSingleFile === true && SINGLE_FILE_LIGHTWEIGHT_EDITORS.has(normalized)) {
    return "lightweight";
  }

  return "heavy-indexer";
}

export function estimateWave1EtaMs(input: LocalMirrorWave1EtaInput): number | null {
  const remainingBytes = Math.max(0, input.wave1TotalBytes - input.wave1ReceivedBytes);

  if (remainingBytes === 0) {
    return 0;
  }

  let bytesPerSec: number | null = null;

  if (input.wave1ReceivedBytes > 0 && input.elapsedMs > 0) {
    bytesPerSec = (input.wave1ReceivedBytes * 1000) / input.elapsedMs;
  } else if (
    input.observedBytesPerSec !== undefined &&
    Number.isFinite(input.observedBytesPerSec) &&
    input.observedBytesPerSec > 0
  ) {
    bytesPerSec = input.observedBytesPerSec;
  }

  if (bytesPerSec === null || bytesPerSec <= 0) {
    return null;
  }

  return Math.max(0, Math.round((remainingBytes / bytesPerSec) * 1000));
}

export function evaluateLocalMirrorLaunchGate(
  input: LocalMirrorLaunchGateInput,
): LocalMirrorLaunchGateDecision {
  const editorClass = classifyLocalMirrorEditorProfile(input.target);
  const thresholdMs = input.slowWanThresholdMs ?? LOCAL_MIRROR_SLOW_WAN_THRESHOLD_MS;
  const isSlowWan = input.wave1EtaMs !== null && input.wave1EtaMs > thresholdMs;

  if (input.wave0Complete && input.wave1Complete) {
    return {
      action: "launch",
      launchWave: 1,
      editorClass,
      isSlowWan,
      showProgressUi: false,
      canOpenNow: false,
      reason: "wave1-ready",
    };
  }

  if (!input.wave0Complete) {
    return {
      action: "wait",
      launchWave: null,
      editorClass,
      isSlowWan,
      showProgressUi: isSlowWan && editorClass === "heavy-indexer",
      canOpenNow: false,
      reason: "waiting-wave0",
    };
  }

  if (input.openNowOverride === true) {
    return {
      action: "launch",
      launchWave: 0,
      editorClass,
      isSlowWan,
      showProgressUi: false,
      canOpenNow: false,
      reason: "user-open-now-override",
    };
  }

  if (isSlowWan && editorClass === "lightweight") {
    return {
      action: "launch",
      launchWave: 0,
      editorClass,
      isSlowWan: true,
      showProgressUi: false,
      canOpenNow: false,
      reason: "slow-wan-lightweight-wave0",
    };
  }

  if (isSlowWan && editorClass === "heavy-indexer") {
    return {
      action: "wait",
      launchWave: null,
      editorClass,
      isSlowWan: true,
      showProgressUi: true,
      canOpenNow: true,
      reason: "waiting-wave1-slow-wan",
    };
  }

  return {
    action: "wait",
    launchWave: null,
    editorClass,
    isSlowWan: false,
    showProgressUi: false,
    canOpenNow: true,
    reason: "waiting-wave1-fast",
  };
}
