import * as Schema from "effect/Schema";
import type { DatabaseMigrationProgress } from "./server.ts";
import type { PreviewCaptureFailureEncoded } from "./previewCapture.ts";

import { SnapShotSource } from "./chatAttachment.ts";
import {
  EnvironmentId,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BrowserProfileId } from "./browserProfile.ts";
import type {
  BrowserImportResult,
  BrowserImportSource,
  BrowserImportSourceId,
} from "./browserImport.ts";
import { AuthAccessTokenResult, AuthSessionState } from "./auth.ts";
import { AdvertisedEndpoint } from "./remoteAccess.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { type ClientSettings, type QuitConfirmationMode, SnapShotShortcut } from "./settings.ts";
import { EditorId } from "./editor.ts";
import { CustomOpenProfileId } from "./customOpenProfile.ts";
import {
  LocalMirrorFilterOverridesSchema,
  LocalMirrorSafetyValveSummarySchema,
  LocalMirrorSkippedLargeFileSchema,
  LocalMirrorSkippedSymlinkSchema,
} from "./localMirror.ts";
import { KeybindingShortcut, type PreviewForwardedShortcut } from "./keybindings.ts";

import type {
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
} from "./desktopAppActivation.ts";

export interface ContextMenuItem<T extends string = string> {
  id: T;
  label: string;
  detail?: string;
  destructive?: boolean;
  disabled?: boolean;
  header?: boolean;
  icon?: string;
  /** PNG data URL; takes precedence over `icon`. */
  iconImage?: string;
  separatorBefore?: boolean;
  checked?: boolean;
  children?: readonly ContextMenuItem<T>[];
}

export type QuitShortcutHintEvent =
  | { readonly state: "down"; readonly mode: Exclude<QuitConfirmationMode, "direct"> }
  | { readonly state: "up" };

export interface ContextMenuItemSchemaType {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly header?: boolean;
  readonly icon?: string;
  readonly iconImage?: string;
  readonly separatorBefore?: boolean;
  readonly checked?: boolean;
  readonly children?: readonly ContextMenuItemSchemaType[];
}

export const ContextMenuItemSchema: Schema.Codec<ContextMenuItemSchemaType> = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  destructive: Schema.optionalKey(Schema.Boolean),
  disabled: Schema.optionalKey(Schema.Boolean),
  header: Schema.optionalKey(Schema.Boolean),
  icon: Schema.optionalKey(Schema.String),
  iconImage: Schema.optionalKey(Schema.String),
  separatorBefore: Schema.optionalKey(Schema.Boolean),
  checked: Schema.optionalKey(Schema.Boolean),
  children: Schema.optionalKey(
    Schema.Array(
      Schema.suspend((): Schema.Codec<ContextMenuItemSchemaType> => ContextMenuItemSchema),
    ),
  ),
});

// Native menus opened from the keyboard select their first item, which is what
// moves a screen reader into the menu. Electron assumes a mouse unless told.
export const ContextMenuSource = Schema.Literals(["mouse", "keyboard"]);

export type ContextMenuSource = typeof ContextMenuSource.Type;

export type DesktopUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export type DesktopRuntimeArch = "arm64" | "x64" | "other";

export type DesktopTheme = "light" | "dark" | "system";

export type DesktopUpdateChannel = "latest" | "nightly";

export type DesktopAppStageLabel = "Alpha" | "Beta" | "Dev" | "Nightly";

export const DesktopUpdateStatusSchema = Schema.Literals([
  "disabled",
  "idle",
  "checking",
  "up-to-date",
  "available",
  "downloading",
  "downloaded",
  "error",
]);

export const DesktopRuntimeArchSchema = Schema.Literals(["arm64", "x64", "other"]);
export const DesktopThemeSchema = Schema.Literals(["light", "dark", "system"]);
export const DesktopUpdateChannelSchema = Schema.Literals(["latest", "nightly"]);
export const DesktopAppStageLabelSchema = Schema.Literals(["Alpha", "Beta", "Dev", "Nightly"]);

export interface DesktopAppBranding {
  baseName: string;
  stageLabel: DesktopAppStageLabel;
  displayName: string;
}

export const DesktopAppBrandingSchema = Schema.Struct({
  baseName: Schema.String,
  stageLabel: DesktopAppStageLabelSchema,
  displayName: Schema.String,
});

export const DesktopSnapShotMode = Schema.Literals(["direct", "portal", "unavailable"]);

export type DesktopSnapShotMode = typeof DesktopSnapShotMode.Type;

export const DesktopCaptureExtensionState = Schema.Struct({
  status: Schema.Literals([
    "not-installed",
    "disabled",
    "enabled",
    "restart-required",
    "update-required",
    "extensions-disabled",
    "unsupported",
    "error",
  ]),
  message: Schema.String,
});

export type DesktopCaptureExtensionState = typeof DesktopCaptureExtensionState.Type;

export const DesktopCaptureHelperState = Schema.Struct({
  status: Schema.Literals(["not-installed", "update-required", "ready", "error"]),
  message: Schema.String,
  feedbackAvailable: Schema.optional(Schema.Boolean),
});

export type DesktopCaptureHelperState = typeof DesktopCaptureHelperState.Type;

export const DesktopSnapShotSetupAction = Schema.Literals([
  "install-extension",
  "enable-extension",
  "disable-extension",
  "install-kde-helper",
  "remove-kde-helper",
  "install-hyprland-helper",
  "remove-hyprland-helper",
  "test-mac-capture",
  "allow-screen-recording",
  "allow-accessibility",
  "retry-shortcut",
]);

export type DesktopSnapShotSetupAction = typeof DesktopSnapShotSetupAction.Type;

export const DesktopCaptureConfigRequest = Schema.Struct({
  operation: Schema.Literals(["install", "remove"]),
  chooseFile: Schema.Boolean,
  shortcut: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
});

export type DesktopCaptureConfigRequest = typeof DesktopCaptureConfigRequest.Type;

export const DesktopCaptureConfigPreview = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  resolvedPath: Schema.String,
  before: Schema.String,
  after: Schema.String,
  shortcut: Schema.String,
  operation: Schema.Literals(["install", "remove"]),
});

export type DesktopCaptureConfigPreview = typeof DesktopCaptureConfigPreview.Type;

export const DesktopCaptureConfigApplied = Schema.Struct({
  backupPath: Schema.NullOr(Schema.String),
  warning: Schema.NullOr(Schema.String),
});

export type DesktopCaptureConfigApplied = typeof DesktopCaptureConfigApplied.Type;

export const DesktopSnapShotState = Schema.Struct({
  mode: DesktopSnapShotMode,
  windows: Schema.optional(Schema.Boolean),
  linuxDesktop: Schema.optional(Schema.Literals(["gnome", "kde", "niri", "hyprland"])),
  linuxBackend: Schema.optional(
    Schema.Literals(["screenshot-portal", "gnome-extension", "niri", "kde", "hyprland", "picker"]),
  ),
  linuxFeedbackAvailable: Schema.optional(Schema.Boolean),
  shortcut: SnapShotShortcut,
  shortcutRegistered: Schema.Boolean,
  shortcutPending: Schema.optional(Schema.Boolean),
  shortcutCanRetry: Schema.optional(Schema.Boolean),
  shortcutLabel: Schema.optional(Schema.String),
  shortcutMessage: Schema.NullOr(Schema.String),
  shortcutBinding: Schema.optional(Schema.String),
  shortcutConfigPath: Schema.optional(Schema.String),
  shortcutActionRegistered: Schema.optional(Schema.Boolean),
  gnomeExtension: Schema.optional(DesktopCaptureExtensionState),
  kdeHelper: Schema.optional(DesktopCaptureHelperState),
  hyprlandHelper: Schema.optional(DesktopCaptureHelperState),
  macPermissions: Schema.optional(
    Schema.Struct({ screenRecording: Schema.Boolean, accessibility: Schema.Boolean }),
  ),
  shortcutVerified: Schema.optional(Schema.Boolean),
  message: Schema.NullOr(Schema.String),
});

export type DesktopSnapShotState = typeof DesktopSnapShotState.Type;

export const DesktopSnapShotShortcutAvailability = Schema.Struct({
  available: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});

export type DesktopSnapShotShortcutAvailability = typeof DesktopSnapShotShortcutAvailability.Type;

export const DesktopSnapShotId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-f0-9-]+$/i),
);

export type DesktopSnapShotId = typeof DesktopSnapShotId.Type;

/** `id` is absent for failures before a capture exists. */
export const DesktopSnapShotEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("requested"), id: DesktopSnapShotId }),
  Schema.Struct({ type: Schema.Literal("started"), id: DesktopSnapShotId }),
  Schema.Struct({ type: Schema.Literal("ready"), id: DesktopSnapShotId }),
  Schema.Struct({ type: Schema.Literal("failed"), id: Schema.optional(DesktopSnapShotId) }),
  Schema.Struct({ type: Schema.Literal("shortcut-changed") }),
]);

export type DesktopSnapShotEvent = typeof DesktopSnapShotEvent.Type;

export const DesktopPendingSnapShot = Schema.Struct({
  id: DesktopSnapShotId,
  name: Schema.String,
  mimeType: Schema.Literal("image/png"),
  sizeBytes: Schema.Int,
  source: SnapShotSource,
});

export type DesktopPendingSnapShot = typeof DesktopPendingSnapShot.Type;

export const DesktopSnapShot = Schema.Struct({
  ...DesktopPendingSnapShot.fields,
  dataUrl: Schema.String,
});

export type DesktopSnapShot = typeof DesktopSnapShot.Type;

export const DesktopSnapShotAnimationDestination = Schema.Struct({
  id: DesktopSnapShotId,
  viewportFrame: Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
  }),
  backgroundColor: Schema.String,
  borderColor: Schema.String,
  borderWidth: Schema.Number,
  cornerRadius: Schema.Number,
  details: Schema.optional(
    Schema.Struct({
      appName: SnapShotSource.fields.appName,
      windowTitle: SnapShotSource.fields.windowTitle,
      appIconDataUrl: SnapShotSource.fields.appIconDataUrl,
    }),
  ),
});

export type DesktopSnapShotAnimationDestination = typeof DesktopSnapShotAnimationDestination.Type;

export interface DesktopRuntimeInfo {
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
}

export interface DesktopUpdateState {
  enabled: boolean;
  status: DesktopUpdateStatus;
  channel: DesktopUpdateChannel;
  currentVersion: string;
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
  availableVersion: string | null;
  downloadedVersion: string | null;
  releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote>;
  omittedReleaseCount: number;
  downloadPercent: number | null;
  checkedAt: string | null;
  message: string | null;
  errorContext: "check" | "download" | "install" | null;
  canRetry: boolean;
  notAppliedVersion?: string;
  /** Off only because a managed policy rules out this channel; switching channels turns it on. */
  channelBlockedByPolicy?: true;
  /** The check failed only because this build's track differs from the saved `channel`. */
  trackMismatch?: { readonly buildChannel: DesktopUpdateChannel };
}

export interface DesktopUpdateReleaseNote {
  version: string;
  items: ReadonlyArray<string>;
  totalItems: number;
  /** ISO time from the update feed for the offered version, else `YYYY-MM-DD` from a prerelease version. */
  releasedAt?: string;
  /** Paragraph-style summaries from older releases keep their fixes in `items`. */
  intro?: string;
  /** Generated summaries only, for example "275 changes from 22 contributors". */
  stats?: string;
  footer?: string;
}

export const DesktopUpdateReleaseNoteSchema = Schema.Struct({
  version: Schema.String,
  items: Schema.Array(Schema.String),
  totalItems: Schema.Number,
  releasedAt: Schema.optionalKey(Schema.String),
  intro: Schema.optionalKey(Schema.String),
  stats: Schema.optionalKey(Schema.String),
  footer: Schema.optionalKey(Schema.String),
});

export const DesktopUpdateStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  status: DesktopUpdateStatusSchema,
  channel: DesktopUpdateChannelSchema,
  currentVersion: Schema.String,
  hostArch: DesktopRuntimeArchSchema,
  appArch: DesktopRuntimeArchSchema,
  runningUnderArm64Translation: Schema.Boolean,
  availableVersion: Schema.NullOr(Schema.String),
  downloadedVersion: Schema.NullOr(Schema.String),
  releaseNotes: Schema.Array(DesktopUpdateReleaseNoteSchema),
  omittedReleaseCount: Schema.Number,
  downloadPercent: Schema.NullOr(Schema.Number),
  checkedAt: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  errorContext: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
  canRetry: Schema.Boolean,
  notAppliedVersion: Schema.optionalKey(Schema.String),
  channelBlockedByPolicy: Schema.optionalKey(Schema.Literal(true)),
  trackMismatch: Schema.optionalKey(Schema.Struct({ buildChannel: DesktopUpdateChannelSchema })),
});

export const DesktopCliCommandStateSchema = Schema.Struct({
  supported: Schema.Boolean,
  installedPath: Schema.NullOr(Schema.String),
  onPath: Schema.Boolean,
  shadowedBy: Schema.optionalKey(Schema.String),
  /** For an installed `wino` that is off PATH: the shell startup file that adds it, and whether it has. */
  pathSetup: Schema.optionalKey(Schema.Struct({ file: Schema.String, added: Schema.Boolean })),
  /** The app's bundled `wino` launcher, which runs without Node or a PATH entry. */
  launcherPath: Schema.NullOr(Schema.String),
});

export type DesktopCliCommandState = typeof DesktopCliCommandStateSchema.Type;

export interface DesktopUpdateActionResult {
  accepted: boolean;
  completed: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateActionResultSchema = Schema.Struct({
  accepted: Schema.Boolean,
  completed: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export interface DesktopUpdateCheckResult {
  checked: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateCheckResultSchema = Schema.Struct({
  checked: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export const PRIMARY_LOCAL_ENVIRONMENT_ID = "primary";

export interface DesktopEnvironmentBootstrap {
  // Stable backend identity used to reopen routed projects.
  id: string;
  label: string;
  // Actual distro for this run; id stays wsl:default when tracking the default.
  runningDistro?: string | null;
  httpBaseUrl: string | null;
  wsBaseUrl: string | null;
  bootstrapToken?: string;
}

export const DesktopEnvironmentBootstrapSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  runningDistro: Schema.optionalKey(Schema.NullOr(Schema.String)),
  httpBaseUrl: Schema.NullOr(Schema.String),
  wsBaseUrl: Schema.NullOr(Schema.String),
  bootstrapToken: Schema.optionalKey(Schema.String),
});

export const DesktopSshEnvironmentTargetSchema = Schema.Struct({
  alias: Schema.String,
  hostname: Schema.String,
  username: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
});

export type DesktopSshEnvironmentTarget = typeof DesktopSshEnvironmentTargetSchema.Type;

export type DesktopSshHostSource = "ssh-config" | "known-hosts";

export const DesktopSshHostSourceSchema = Schema.Literals(["ssh-config", "known-hosts"]);

export interface DesktopDiscoveredSshHost extends DesktopSshEnvironmentTarget {
  source: DesktopSshHostSource;
}

export const DesktopDiscoveredSshHostSchema = Schema.Struct({
  alias: Schema.String,
  hostname: Schema.String,
  username: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  source: DesktopSshHostSourceSchema,
});

export interface DesktopSshEnvironmentBootstrap {
  target: DesktopSshEnvironmentTarget;
  httpBaseUrl: string;
  wsBaseUrl: string;
  pairingToken: string | null;
  remotePort?: number;
  remoteServerKind?: "external" | "managed";
}

export const DesktopSshEnvironmentBootstrapSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  pairingToken: Schema.NullOr(Schema.String),
  remotePort: Schema.optionalKey(Schema.Number),
  remoteServerKind: Schema.optionalKey(Schema.Literals(["external", "managed"])),
});

export interface DesktopSshPasswordPromptRequest {
  requestId: string;
  destination: string;
  username: string | null;
  prompt: string;
  expiresAt: string;
}

export const DesktopSshPasswordPromptCancelledType = "ssh-password-prompt-cancelled" as const;

export const DesktopSshPasswordPromptCancelledResultSchema = Schema.Struct({
  type: Schema.Literal(DesktopSshPasswordPromptCancelledType),
  message: Schema.String,
});

export const DesktopSshEnvironmentEnsureOptionsSchema = Schema.Struct({
  issuePairingToken: Schema.optionalKey(Schema.Boolean),
});

export const DesktopSshEnvironmentEnsureInputSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  options: Schema.optionalKey(DesktopSshEnvironmentEnsureOptionsSchema),
});

export const DesktopSshEnvironmentEnsureResultSchema = Schema.Union([
  DesktopSshEnvironmentBootstrapSchema,
  DesktopSshPasswordPromptCancelledResultSchema,
]);

export const DesktopSshHttpBaseUrlInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
});

export const DesktopSshBearerRequestInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  bearerToken: Schema.String,
});

export const DesktopSshBearerBootstrapInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  credential: Schema.String,
});

export const DesktopSshPasswordPromptResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  password: Schema.NullOr(Schema.String),
});

export const PersistedSavedEnvironmentRecordSchema = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  wsBaseUrl: Schema.String,
  httpBaseUrl: Schema.String,
  createdAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  desktopSsh: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
  relayManaged: Schema.optionalKey(
    Schema.Struct({
      relayUrl: Schema.String,
    }),
  ),
});

export type PersistedSavedEnvironmentRecord = typeof PersistedSavedEnvironmentRecordSchema.Type;

export type DesktopServerExposureMode = "local-only" | "network-accessible";

export const DesktopServerExposureModeSchema = Schema.Literals([
  "local-only",
  "network-accessible",
]);

export interface DesktopServerExposureState {
  mode: DesktopServerExposureMode;
  endpointUrl: string | null;
  advertisedHost: string | null;
  tailscaleServeEnabled: boolean;
  tailscaleServePort: number;
}

export const DesktopServerExposureStateSchema = Schema.Struct({
  mode: DesktopServerExposureModeSchema,
  endpointUrl: Schema.NullOr(Schema.String),
  advertisedHost: Schema.NullOr(Schema.String),
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: Schema.Number,
});

export interface PickFolderOptions {
  initialPath?: string | null;
  targetEnvironmentId?: string;
}

export const PickFolderOptionsSchema = Schema.Struct({
  initialPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  targetEnvironmentId: Schema.optionalKey(Schema.String),
});

/** Oversized files have empty text so the main process never loads their contents. */
export interface PickedThemeFile {
  name: string;
  size: number;
  text: string;
}

export const PickedThemeFileSchema = Schema.Struct({
  name: Schema.String,
  size: Schema.Number,
  text: Schema.String,
});

export interface DesktopWslDistro {
  name: string;
  isDefault: boolean;
  version: 1 | 2;
}

export const DesktopWslDistroSchema = Schema.Struct({
  name: Schema.String,
  isDefault: Schema.Boolean,
  version: Schema.Literals([1, 2]),
});

export interface DesktopWslState {
  enabled: boolean;
  // null means "track the current WSL default distro".
  distro: string | null;
  available: boolean;
  wslOnly: boolean;
  distros: readonly DesktopWslDistro[];
  // Always null in wsl-only mode, which falls back to Windows with a dialog.
  preflightError: string | null;
}

export const DesktopWslStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  distro: Schema.NullOr(Schema.String),
  available: Schema.Boolean,
  wslOnly: Schema.Boolean,
  distros: Schema.Array(DesktopWslDistroSchema),
  preflightError: Schema.NullOr(Schema.String),
});

export type DesktopPreviewNavStatus =
  | { kind: "Idle" }
  | { kind: "Loading"; url: string; title: string }
  | { kind: "Success"; url: string; title: string }
  | {
      kind: "LoadFailed";
      url: string;
      title: string;
      code: number;
      description: string;
    };

export type DesktopPreviewColorScheme = "system" | "light" | "dark";

export const DesktopPreviewColorSchemeSchema: Schema.Codec<DesktopPreviewColorScheme> =
  Schema.Literals(["system", "light", "dark"]);

export const FAVICON_DATA_URL_MAX_LENGTH = 8192;
export const FAVICON_CAPTURED_AT_MAX = 8_640_000_000_000_000;

export interface DesktopPreviewFavicon {
  dataUrl: string;
  pageUrl: string;
  capturedAt: number;
}

export interface DesktopPreviewTabState {
  tabId: string;
  webContentsId: number | null;
  navStatus: DesktopPreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  audioMuted: boolean;
  /** Chromium reports playback even when audioMuted is true. */
  audible: boolean;
  controller: "human" | "agent" | "none";
  /** A screenshot or stream of the guest is pending, so the client keeps it painting while hidden. */
  capturing: boolean;
  favicon?: DesktopPreviewFavicon;
  updatedAt: string;
}

export const DesktopPreviewTabIdSchema = Schema.String.check(Schema.isTrimmed()).check(
  Schema.isNonEmpty(),
);

export interface DesktopPreviewPointerEvent {
  tabId: string;
  phase: "move" | "click";
  x: number;
  y: number;
  sequence: number;
  createdAt: string;
}

export interface DesktopPreviewOpenLinkEvent {
  tabId: string;
  url: string;
  background: boolean;
}

export interface DesktopPreviewFindResultEvent {
  tabId: string;
  activeMatchOrdinal: number;
  matches: number;
}

export const DesktopPreviewRecordingInputSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pointer"),
    phase: Schema.Literals(["move", "down", "up", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
    width: Schema.Finite.check(Schema.isGreaterThan(0)),
    height: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    label: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
    held: Schema.Boolean,
    width: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({ type: Schema.Literal("clear") }),
]);

export type DesktopPreviewRecordingInput = typeof DesktopPreviewRecordingInputSchema.Type;

export interface DesktopPreviewRecordingInputEvent {
  readonly tabId: string;
  readonly input: DesktopPreviewRecordingInput;
}

export interface DesktopPreviewWebviewConfig {
  partition: string;
  /** Sandboxed and context-isolated; the picker preload reaches React through a function it runs in the page. */
  webPreferences: string;
  /** Absolute file:// preload URL; null requires disabling element picking. */
  preloadUrl: string | null;
}

export const DesktopPreviewWebviewConfigSchema: Schema.Codec<DesktopPreviewWebviewConfig> =
  Schema.Struct({
    partition: Schema.String,
    webPreferences: Schema.String,
    preloadUrl: Schema.NullOr(Schema.String),
  });

export interface DesktopPreviewAnnotationTheme {
  colorScheme: "light" | "dark";
  radius: string;
  background: string;
  foreground: string;
  popover: string;
  popoverForeground: string;
  primary: string;
  primaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  border: string;
  input: string;
  ring: string;
  fontSans: string;
  fontMono: string;
}

export const DesktopPreviewAnnotationThemeSchema: Schema.Codec<DesktopPreviewAnnotationTheme> =
  Schema.Struct({
    colorScheme: Schema.Literals(["light", "dark"]),
    radius: Schema.String,
    background: Schema.String,
    foreground: Schema.String,
    popover: Schema.String,
    popoverForeground: Schema.String,
    primary: Schema.String,
    primaryForeground: Schema.String,
    muted: Schema.String,
    mutedForeground: Schema.String,
    accent: Schema.String,
    accentForeground: Schema.String,
    border: Schema.String,
    input: Schema.String,
    ring: Schema.String,
    fontSans: Schema.String,
    fontMono: Schema.String,
  });

export interface DesktopPreviewRecordingFrame {
  tabId: string;
  data: string;
  width: number;
  height: number;
  receivedAt: string;
}

export interface DesktopPreviewRecordingArtifact {
  id: string;
  tabId: string;
  path: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export const DesktopPreviewRecordingArtifactSchema: Schema.Codec<DesktopPreviewRecordingArtifact> =
  Schema.Struct({
    id: Schema.String,
    tabId: DesktopPreviewTabIdSchema,
    path: Schema.String,
    mimeType: Schema.String,
    sizeBytes: Schema.Int,
    createdAt: Schema.String,
  });

export interface DesktopPreviewScreenshotArtifact {
  id: string;
  tabId: string;
  path: string;
  mimeType: "image/png";
  sizeBytes: number;
  createdAt: string;
}

export const DesktopPreviewScreenshotArtifactSchema: Schema.Codec<DesktopPreviewScreenshotArtifact> =
  Schema.Struct({
    id: Schema.String,
    tabId: DesktopPreviewTabIdSchema,
    path: Schema.String,
    mimeType: Schema.Literal("image/png"),
    sizeBytes: Schema.Int,
    createdAt: Schema.String,
  });

export interface PickedElementStackFrame {
  functionName: string | null;
  fileName: string | null;
  lineNumber: number | null;
  columnNumber: number | null;
}

export const PickedElementStackFrameSchema: Schema.Codec<PickedElementStackFrame> = Schema.Struct({
  functionName: Schema.NullOr(Schema.String),
  fileName: Schema.NullOr(Schema.String),
  lineNumber: Schema.NullOr(Schema.Number),
  columnNumber: Schema.NullOr(Schema.Number),
});

export interface PickedElementPayload {
  pageUrl: string;
  pageTitle: string | null;
  tagName: string;
  selector: string | null;
  htmlPreview: string;
  componentName: string | null;
  source: PickedElementStackFrame | null;
  stack: ReadonlyArray<PickedElementStackFrame>;
  styles: string;
  pickedAt: string;
}

export const PickedElementPayloadSchema: Schema.Codec<PickedElementPayload> = Schema.Struct({
  pageUrl: Schema.String,
  pageTitle: Schema.NullOr(Schema.String),
  tagName: Schema.String,
  selector: Schema.NullOr(Schema.String),
  htmlPreview: Schema.String,
  componentName: Schema.NullOr(Schema.String),
  source: Schema.NullOr(PickedElementStackFrameSchema),
  stack: Schema.Array(PickedElementStackFrameSchema),
  styles: Schema.String,
  pickedAt: Schema.String,
});

export interface PreviewAnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const PreviewAnnotationRectSchema: Schema.Codec<PreviewAnnotationRect> = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

export interface PreviewAnnotationPoint {
  x: number;
  y: number;
}

export const PreviewAnnotationPointSchema: Schema.Codec<PreviewAnnotationPoint> = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

export interface PreviewAnnotationElementTarget {
  id: string;
  element: PickedElementPayload;
  rect: PreviewAnnotationRect;
}

export const PreviewAnnotationElementTargetSchema: Schema.Codec<PreviewAnnotationElementTarget> =
  Schema.Struct({
    id: Schema.String,
    element: PickedElementPayloadSchema,
    rect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationRegionTarget {
  id: string;
  rect: PreviewAnnotationRect;
}

export const PreviewAnnotationRegionTargetSchema: Schema.Codec<PreviewAnnotationRegionTarget> =
  Schema.Struct({
    id: Schema.String,
    rect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationStrokeTarget {
  id: string;
  color: string;
  width: number;
  points: ReadonlyArray<PreviewAnnotationPoint>;
  bounds: PreviewAnnotationRect;
}

export const PreviewAnnotationStrokeTargetSchema: Schema.Codec<PreviewAnnotationStrokeTarget> =
  Schema.Struct({
    id: Schema.String,
    color: Schema.String,
    width: Schema.Number,
    points: Schema.Array(PreviewAnnotationPointSchema),
    bounds: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationStyleChange {
  targetId: string;
  selector: string | null;
  property: string;
  previousValue: string;
  value: string;
}

export const PreviewAnnotationStyleChangeSchema: Schema.Codec<PreviewAnnotationStyleChange> =
  Schema.Struct({
    targetId: Schema.String,
    selector: Schema.NullOr(Schema.String),
    property: Schema.String,
    previousValue: Schema.String,
    value: Schema.String,
  });

export interface PreviewAnnotationScreenshot {
  dataUrl: string;
  width: number;
  height: number;
  cropRect: PreviewAnnotationRect;
}

export const PreviewAnnotationScreenshotSchema: Schema.Codec<PreviewAnnotationScreenshot> =
  Schema.Struct({
    dataUrl: Schema.String,
    width: Schema.Number,
    height: Schema.Number,
    cropRect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationPayload {
  id: string;
  pageUrl: string;
  pageTitle: string | null;
  comment: string;
  elements: ReadonlyArray<PreviewAnnotationElementTarget>;
  regions: ReadonlyArray<PreviewAnnotationRegionTarget>;
  strokes: ReadonlyArray<PreviewAnnotationStrokeTarget>;
  styleChanges: ReadonlyArray<PreviewAnnotationStyleChange>;
  screenshot: PreviewAnnotationScreenshot | null;
  createdAt: string;
}

export const PreviewAnnotationPayloadSchema: Schema.Codec<PreviewAnnotationPayload> = Schema.Struct(
  {
    id: Schema.String,
    pageUrl: Schema.String,
    pageTitle: Schema.NullOr(Schema.String),
    comment: Schema.String,
    elements: Schema.Array(PreviewAnnotationElementTargetSchema),
    regions: Schema.Array(PreviewAnnotationRegionTargetSchema),
    strokes: Schema.Array(PreviewAnnotationStrokeTargetSchema),
    styleChanges: Schema.Array(PreviewAnnotationStyleChangeSchema),
    screenshot: Schema.NullOr(PreviewAnnotationScreenshotSchema),
    createdAt: Schema.String,
  },
);

export type PreviewAnnotationSubmission = "attach" | "send";

export const PreviewAnnotationSubmissionSchema: Schema.Codec<PreviewAnnotationSubmission> =
  Schema.Literals(["attach", "send"]);

export interface PreviewAnnotationSubmissionResult {
  annotation: PreviewAnnotationPayload;
  submission: PreviewAnnotationSubmission;
  screenshotFailed?: boolean;
}

export const PreviewAnnotationSubmissionResultSchema: Schema.Codec<PreviewAnnotationSubmissionResult> =
  Schema.Struct({
    annotation: PreviewAnnotationPayloadSchema,
    submission: PreviewAnnotationSubmissionSchema,
    screenshotFailed: Schema.optionalKey(Schema.Boolean),
  });

export const DesktopPreviewTabInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
});

/** Apply zoom and color scheme at creation to avoid flashing browser defaults. */
export const DesktopPreviewCreateTabInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  zoomFactor: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
  colorScheme: Schema.optional(DesktopPreviewColorSchemeSchema),
  serverTab: Schema.optional(
    Schema.Struct({ threadId: TrimmedNonEmptyString, tabId: TrimmedNonEmptyString }),
  ),
});

export interface DesktopPreviewTabDefaults {
  readonly zoomFactor?: number | undefined;
  readonly colorScheme?: DesktopPreviewColorScheme | undefined;
  readonly serverTab?: { readonly threadId: string; readonly tabId: string } | undefined;
}

export const DesktopPreviewRegisterWebviewInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  webContentsId: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const DesktopPreviewNavigateInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  url: Schema.String,
});

export const DesktopPreviewConfigInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  /** Main must derive the partition to ensure its session has UA rewrites and permission handlers. */
  profileId: Schema.optional(BrowserProfileId),
  /** Carry the partition's loopback traffic to the environment instead of this machine. */
  tunnelLoopback: Schema.optional(Schema.Boolean),
});

export interface DesktopPreviewTunnelAccessRequest {
  readonly requestId: string;
  readonly environmentId: EnvironmentId;
}

export const DesktopPreviewTunnelAccessResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  /** The environment's tunnel WebSocket URL with its ticket, or null when it cannot be reached. */
  url: Schema.NullOr(Schema.String),
});

/** A loopback port of another environment, reachable on this machine's 127.0.0.1. */
export const DesktopPortForwardSchema = Schema.Struct({
  environmentId: EnvironmentId,
  remotePort: PortSchema,
  /** The same as `remotePort` unless that port was taken here. */
  localPort: PortSchema,
});

export type DesktopPortForward = typeof DesktopPortForwardSchema.Type;

export const DesktopSharesLoopbackInputSchema = Schema.Struct({ environmentId: EnvironmentId });

export const DesktopPortForwardInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  remotePort: PortSchema,
});

export const DesktopPreviewClearDataInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  /** Omit to clear every profile; otherwise only this profile's partition. */
  profileId: Schema.optional(BrowserProfileId),
});

export const DesktopPreviewSetColorSchemeInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  colorScheme: DesktopPreviewColorSchemeSchema,
});

export const DesktopPreviewSetZoomFactorInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  zoomFactor: Schema.Number.check(Schema.isGreaterThan(0)),
});

export const DesktopPreviewFindInPageInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  text: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  forward: Schema.Boolean,
  newSession: Schema.Boolean,
});

export const DesktopPreviewSetAudioMutedInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  audioMuted: Schema.Boolean,
});

export const DesktopPreviewSetShownInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  shown: Schema.Boolean,
});

export const DesktopPreviewSetCaptureDrawnInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  drawn: Schema.Boolean,
});

export const DesktopPreviewAnnotationThemeInputSchema = Schema.Struct({
  theme: DesktopPreviewAnnotationThemeSchema,
});

export const DesktopPreviewAnnotationSendEnabledInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  enabled: Schema.Boolean,
});

export const DesktopPreviewArtifactInputSchema = Schema.Struct({
  path: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
});

export const DesktopPreviewRecordingSaveInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  mimeType: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
  data: Schema.Uint8Array,
});

export const DesktopMediaReadSchema = Schema.Struct({
  status: Schema.Number,
  mimeType: Schema.String,
  data: Schema.Uint8Array,
});

export type DesktopMediaRead = typeof DesktopMediaReadSchema.Type;

/** `value` is the resolved locale from `prepare` and the transcript from `transcribe`. */
export const DesktopAppleSpeechResultSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.String }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals(["unavailable", "unsupported-locale", "failed"]),
  }),
]);

export type DesktopAppleSpeechResult = typeof DesktopAppleSpeechResultSchema.Type;

export const DesktopAppleSpeechTranscribeInputSchema = Schema.Struct({
  locale: Schema.String.check(Schema.isMaxLength(64)),
  // 16 kHz mono Float32 PCM, at most five minutes.
  pcm: Schema.Uint8Array,
});

export const SystemSettingsPaneSchema = Schema.Literals(["full-disk-access"]);

export type SystemSettingsPane = typeof SystemSettingsPaneSchema.Type;

const S = Schema;
const T = TrimmedNonEmptyString;
const B = S.Boolean;
const Str = S.String;
const Num = S.Number;
const NI = NonNegativeInt;
const PI = PositiveInt;
const Opt = S.optional;
const OptK = S.optionalKey;
const Arr = S.Array;
const Lit = S.Literal;
const Nul = S.NullOr;
const OptT = Opt(T);
const OptB = Opt(B);
const OptN = Opt(NI);
const OptStr = Opt(Str);
const OptNum = Opt(Num);
const NullStr = Nul(Str);
const NullNum = Nul(Num);
const WsKey = { environmentId: EnvironmentId, workspaceRoot: T };
const FileKey = { ...WsKey, relativePath: T };
const WsKeySchema = S.Struct(WsKey);
const FileKeySchema = S.Struct(FileKey);
const PrewarmBase = { ...WsKey, projectId: T, environmentLabel: OptT, workspaceLabel: OptT };

type Split<A extends string> = A extends `${infer H} ${infer R}` ? H | Split<R> : A;

const same = <const K extends string, V>(keys: K, v: V) =>
  // SAFETY: Every space-separated key in `keys` maps to `v`.
  Object.fromEntries(keys.split(" ").map((k) => [k, v])) as { readonly [P in Split<K>]: V };

const lits = <const K extends string>(keys: K): Schema.Literals<readonly [Split<K>]> =>
  // SAFETY: Splitting a non-empty literal string produces the exact `Split<K>` literal union.
  S.Literals(keys.split(" ")) as never;

const errOf = <const K extends string>(codes: K) =>
  S.Struct({ ok: Lit(false), code: lits(codes), message: Str });

export const DesktopOpenLocalPathInputSchema = S.Struct({
  path: T,
  editor: EditorId,
  position: Opt(S.Struct({ line: Opt(PI), column: Opt(PI) })),
  projectRoot: OptT,
  reveal: OptB,
});

export type DesktopOpenLocalPathInput = typeof DesktopOpenLocalPathInputSchema.Type;

export const DesktopOpenLocalTerminalInputSchema = S.Struct({ path: T });

export type DesktopOpenLocalTerminalInput = typeof DesktopOpenLocalTerminalInputSchema.Type;

export const DesktopOpenLocalProfileInputSchema = S.Struct({
  path: T,
  profileId: CustomOpenProfileId,
  isFile: OptB,
});

export type DesktopOpenLocalProfileInput = typeof DesktopOpenLocalProfileInputSchema.Type;

export const DesktopLocalLauncherResultSchema = S.Union([
  S.Struct({ ok: Lit(true) }),
  errOf(
    "invalid-path missing-target command-not-found profile-not-found unsupported-editor unsupported-target launch-failed",
  ),
]);

export type DesktopLocalLauncherResult = typeof DesktopLocalLauncherResultSchema.Type;

export interface DesktopLocalLauncherBridge {
  probeEditors: () => Promise<readonly EditorId[]>;
  openPath: (input: DesktopOpenLocalPathInput) => Promise<DesktopLocalLauncherResult>;
  openProfile: (input: DesktopOpenLocalProfileInput) => Promise<DesktopLocalLauncherResult>;
  copyPath: (path: string) => Promise<DesktopLocalLauncherResult>;
  openInTerminal: (input: DesktopOpenLocalTerminalInput) => Promise<DesktopLocalLauncherResult>;
}

const LM0 = {
  AccessCredentials: S.Struct({
    httpBaseUrl: T,
    ticket: T,
    expiresAtMillis: Num,
    dpopProof: OptT,
    environmentId: Opt(EnvironmentId),
    readOnly: OptB,
  }),
  MaterializeFileInput: S.Struct({ ...FileKey, environmentLabel: OptT }),
  FileSyncState: lits("synced syncing paused conflict halted disconnected error"),
  WorkspaceConflictReason: lits(
    "divergent-edit modify-delete-local modify-delete-remote type-mismatch case-conflict nfc-collision",
  ),
  CircuitBreakerKind: lits("root-emptied local-mass-delete"),
  CircuitBreakerDirection: lits("local-to-remote remote-to-local"),
  ConflictResolutionAction: lits("keep-local keep-remote keep-modified confirm-delete"),
  CacheEntry: S.Struct({
    ...WsKey,
    ...same("key localPath", T),
    kind: lits("mirror single-file"),
    ...same("environmentLabel relativePath projectId", OptT),
    ...same("openCount sizeBytes conflictCount", NI),
    ...same("lastOpenedAt lastActivityAt", Num),
    ...same("pinned active dirty", B),
  }),
  PreservedEntry: S.Struct({
    ...same("key workspaceRoot recoveryPath", T),
    kind: lits("mirror single-file"),
    relativePath: OptT,
    reason: lits("dirty conflicted dirty-and-conflicted"),
  }),
  PrewarmStatus: lits(
    "warmed already-warm skipped-disabled skipped-safety-valve skipped-no-standby cancelled failed",
  ),
  DiagnosticsEventKind: lits(
    "pack-hydrate wave-complete manifest-reconcile file-push file-pull inline-delta echo-absorbed watcher-overflow conflict-held conflict-resolved pause resume disconnect reconnect",
  ),
  DiagnosticsReason: lits(
    "backpressure watcher_overflow watcher_error divergent-edit modify-delete-local modify-delete-remote type-mismatch case-conflict nfc-collision network user",
  ),
  WaveTimings: S.Struct(same("wave0Ms wave1Ms wave2Ms wave3Ms totalMs", NullNum)),
};

const LM1 = {
  WorkspaceConflict: S.Struct({
    ...same("relativePath localPath conflictDirPath", T),
    reason: LM0.WorkspaceConflictReason,
    collidingPaths: OptK(Arr(Str)),
    detectedAtMs: OptNum,
  }),
  CircuitBreaker: S.Struct({
    kind: LM0.CircuitBreakerKind,
    direction: LM0.CircuitBreakerDirection,
    ...same("ancestorFileCount deletedFileCount remainingFileCount", NI),
    ...same("ratio triggeredAtMs", Num),
    sampleDeletedPaths: Arr(T),
  }),
  // Strictly PII-safe: omits paths, filenames, workspace roots, environment names, and contents.
  DiagnosticsEntry: S.Struct({
    id: NI,
    timestampMs: Num,
    kind: LM0.DiagnosticsEventKind,
    ...same("durationMs rttMs", OptNum),
    wave: Opt(S.Literals([0, 1, 2, 3])),
    ...same("fileCount bytesTransferred skippedLargeFiles conflictCount", OptN),
    reason: Opt(LM0.DiagnosticsReason),
  }),
};

const LM = {
  ...LM0,
  ...LM1,
  AccessRequest: S.Struct({
    requestId: T,
    environmentId: EnvironmentId,
    method: Opt(lits("GET PUT POST DELETE WS")),
    path: OptT,
    forceRefresh: OptB,
  }),
  AccessResolutionInput: S.Struct({ requestId: T, access: Nul(LM0.AccessCredentials) }),
  RouteUpdateInput: S.Struct({
    environmentId: EnvironmentId,
    httpBaseUrl: Nul(T),
    verifiedEnvironmentId: Opt(EnvironmentId),
    readOnly: OptB,
  }),
  MaterializeFileResult: S.Union([
    S.Struct({
      ok: Lit(true),
      localPath: T,
      sha256: Str,
      executable: B,
      sizeBytes: NI,
      ...same("reusedWorkspaceMirror readOnly", OptB),
    }),
    errOf("no-access not-found too-large blocked unauthorized conflict sync-failed"),
  ]),
  CloseFileInput: FileKeySchema,
  FileStatus: S.Struct({
    ...FileKey,
    localPath: T,
    state: LM0.FileSyncState,
    ancestorSha256: Str,
    readOnly: OptB,
    pendingLocalChanges: OptN,
    lastError: OptStr,
  }),
  OpenWorkspaceInput: S.Struct({
    ...WsKey,
    ...same(
      "environmentLabel workspaceLabel projectId baseWorkspaceRoot baseCommitSha targetCommitSha openSessionId editor",
      OptT,
    ),
    ...same("isCustomTerminalProfile isSingleFile isTerminal proceedDespiteSafetyValve", OptB),
    filterOverrides: Opt(LocalMirrorFilterOverridesSchema),
  }),
  OpenWorkspaceResult: S.Union([
    S.Struct({
      ok: Lit(true),
      localPath: T,
      ...same("syncedFiles skippedLargeFiles conflictCount", NI),
      ...same("readOnly backgroundSyncing", OptB),
      launchWave: Opt(S.Literals([0, 1])),
      hydrationSource: Opt(lits("warm pack standby-hit standby-miss-cow")),
    }),
    S.Struct({
      ok: Lit(false),
      code: Lit("safety-valve-exceeded"),
      message: Str,
      safetyValve: LocalMirrorSafetyValveSummarySchema,
    }),
    S.Struct({
      ok: Lit(false),
      code: lits("no-access not-found blocked unauthorized cancelled sync-failed"),
      message: Str,
    }),
  ]),
  OpenProgress: S.Struct({
    openSessionId: T,
    ...WsKey,
    phase: lits("wave0 wave1 launching background complete cancelled error"),
    ...same("wave0Complete wave1Complete isSlowWan showProgressUi canOpenNow", B),
    ...same("completedFiles totalFiles wave1BytesReceived wave1TotalBytes", NI),
    etaMs: Nul(NI),
    editorClass: lits("lightweight heavy-indexer"),
  }),
  OpenControlInput: S.Struct({ openSessionId: T }),
  DownloadSkippedFileInput: LM0.MaterializeFileInput,
  StopMirrorInput: S.Struct({ ...WsKey, removeFiles: OptB }),
  GetMirrorStateInput: WsKeySchema,
  WorkspaceStatus: S.Struct({
    ...WsKey,
    localPath: T,
    state: LM0.FileSyncState,
    ...same("syncedFiles skippedLargeFiles", NI),
    ...same("totalFiles pendingLocalChanges", OptN),
    skippedSymlinks: OptK(Arr(LocalMirrorSkippedSymlinkSchema)),
    notices: OptK(Arr(Str)),
    skippedLargeFileEntries: OptK(Arr(LocalMirrorSkippedLargeFileSchema)),
    conflicts: Arr(LM1.WorkspaceConflict),
    readOnly: OptB,
    circuitBreaker: Opt(Nul(LM1.CircuitBreaker)),
    lastError: OptStr,
  }),
  ListConflictsInput: WsKeySchema,
  ConflictDiffInput: FileKeySchema,
  ConflictDiffResult: S.Union([
    S.Struct({
      ok: Lit(true),
      relativePath: T,
      reason: LM0.WorkspaceConflictReason,
      ...same("localExists remoteExists ancestorExists isBinary", B),
      ...same(
        "localContent remoteContent ancestorContent unifiedDiff localSha256 remoteSha256 ancestorSha256",
        NullStr,
      ),
    }),
    errOf("not-found read-failed"),
  ]),
  ResolveConflictInput: S.Struct({ ...FileKey, action: LM0.ConflictResolutionAction }),
  ResolveConflictResult: S.Union([
    S.Struct({ ok: Lit(true), relativePath: T, resolvedAction: lits("keep-local keep-remote") }),
    errOf("not-found no-access sync-failed conflict-changed"),
  ]),
  CircuitBreakerActionInput: WsKeySchema,
  CircuitBreakerActionResult: S.Union([
    S.Struct({ ok: Lit(true) }),
    errOf("not-found no-access sync-failed"),
  ]),
  CacheStats: S.Struct({
    ...same(
      "totalBytes configuredCapBytes effectiveCapBytes mirrorCount singleFileCount pinnedCount dirtyCount conflictedCount standbyCount pendingTrashCount",
      NI,
    ),
    freeDiskBytes: Nul(NI),
    entries: Arr(LM0.CacheEntry),
  }),
  PinMirrorInput: S.Struct({ ...WsKey, pinned: B }),
  RemoveMirrorInput: S.Struct({ ...WsKey, force: OptB }),
  RemoveMirrorResult: S.Struct({
    removed: B,
    action: lits("trashed recycled not-found protected"),
    reclaimedBytes: NI,
    standbyPath: OptT,
    reason: OptStr,
  }),
  ClearCacheInput: S.Struct({ includePinned: OptB }),
  ClearCacheResult: S.Struct(same("removedCount recycledCount skippedCount reclaimedBytes", NI)),
  PurgeEnvironmentInput: S.Struct({
    environmentId: EnvironmentId,
    environmentLabel: OptT,
    reason: Opt(lits("revoked unlinked signed-out")),
  }),
  PurgeEnvironmentResult: S.Struct({
    environmentId: EnvironmentId,
    ...same("purgedCount reclaimedBytes preservedCount", NI),
    recoveryDirPath: Nul(T),
    preservedEntries: Arr(LM0.PreservedEntry),
    warning: NullStr,
  }),
  PrewarmProjectInput: S.Struct({
    ...PrewarmBase,
    filterOverrides: Opt(LocalMirrorFilterOverridesSchema),
    baseCommitSha: OptT,
  }),
  PrewarmWorktreeInput: S.Struct({ ...PrewarmBase, targetCommitSha: OptT }),
  CancelPrewarmInput: S.Struct({
    environmentId: Opt(EnvironmentId),
    ...same("projectId workspaceRoot", OptT),
    kind: Opt(lits("project worktree all")),
  }),
  SetPrewarmEnabledInput: S.Struct({ enabled: B }),
  PrewarmResult: S.Struct({ status: LM0.PrewarmStatus, reason: OptStr }),
  PauseMirrorInput: WsKeySchema,
  ResumeMirrorInput: WsKeySchema,
  DiagnosticsSnapshot: S.Struct({
    ...same(
      "capacity recordedCount droppedCount activeMirrorCount activeSingleFileCount activeConflictCount totalSkippedLargeFiles echoesAbsorbed watcherOverflows",
      NI,
    ),
    ...same("lastRttMs avgRttMs", NullNum),
    lastWaveTimings: Nul(LM0.WaveTimings),
    entries: Arr(LM1.DiagnosticsEntry),
  }),
  NotifyWorktreeDeletedInput: S.Struct({ environmentId: EnvironmentId, workspaceRoot: Str }),
  NotifyWorktreeDeletedResult: S.Struct({
    action: lits("recycled trashed preserved-dirty not-found"),
    standbyPath: OptStr,
  }),
};

export const DesktopLocalMirrorAccessRequestSchema = LM.AccessRequest;
export const DesktopLocalMirrorAccessCredentialsSchema = LM.AccessCredentials;
export const DesktopLocalMirrorAccessResolutionInputSchema = LM.AccessResolutionInput;
export const DesktopLocalMirrorRouteUpdateInputSchema = LM.RouteUpdateInput;
export const DesktopLocalMirrorMaterializeFileInputSchema = LM.MaterializeFileInput;
export const DesktopLocalMirrorMaterializeFileResultSchema = LM.MaterializeFileResult;
export const DesktopLocalMirrorCloseFileInputSchema = LM.CloseFileInput;
export const DesktopLocalMirrorFileSyncState = LM.FileSyncState;
export const DesktopLocalMirrorFileStatusSchema = LM.FileStatus;
export const DesktopLocalMirrorOpenWorkspaceInputSchema = LM.OpenWorkspaceInput;
export const DesktopLocalMirrorOpenWorkspaceResultSchema = LM.OpenWorkspaceResult;
export const DesktopLocalMirrorOpenProgressSchema = LM.OpenProgress;
export const DesktopLocalMirrorOpenControlInputSchema = LM.OpenControlInput;
export const DesktopLocalMirrorDownloadSkippedFileInputSchema = LM.DownloadSkippedFileInput;
export const DesktopLocalMirrorStopMirrorInputSchema = LM.StopMirrorInput;
export const DesktopLocalMirrorGetMirrorStateInputSchema = LM.GetMirrorStateInput;
export const DesktopLocalMirrorWorkspaceConflictReason = LM.WorkspaceConflictReason;
export const DesktopLocalMirrorWorkspaceConflictSchema = LM.WorkspaceConflict;
export const DesktopLocalMirrorCircuitBreakerKind = LM.CircuitBreakerKind;
export const DesktopLocalMirrorCircuitBreakerDirection = LM.CircuitBreakerDirection;
export const DesktopLocalMirrorCircuitBreakerSchema = LM.CircuitBreaker;
export const DesktopLocalMirrorWorkspaceStatusSchema = LM.WorkspaceStatus;
export const DesktopLocalMirrorListConflictsInputSchema = LM.ListConflictsInput;
export const DesktopLocalMirrorConflictDiffInputSchema = LM.ConflictDiffInput;
export const DesktopLocalMirrorConflictDiffResultSchema = LM.ConflictDiffResult;
export const DesktopLocalMirrorConflictResolutionAction = LM.ConflictResolutionAction;
export const DesktopLocalMirrorResolveConflictInputSchema = LM.ResolveConflictInput;
export const DesktopLocalMirrorResolveConflictResultSchema = LM.ResolveConflictResult;
export const DesktopLocalMirrorCircuitBreakerActionInputSchema = LM.CircuitBreakerActionInput;
export const DesktopLocalMirrorCircuitBreakerActionResultSchema = LM.CircuitBreakerActionResult;
export const DesktopLocalMirrorCacheEntrySchema = LM.CacheEntry;
export const DesktopLocalMirrorCacheStatsSchema = LM.CacheStats;
export const DesktopLocalMirrorPinMirrorInputSchema = LM.PinMirrorInput;
export const DesktopLocalMirrorRemoveMirrorInputSchema = LM.RemoveMirrorInput;
export const DesktopLocalMirrorRemoveMirrorResultSchema = LM.RemoveMirrorResult;
export const DesktopLocalMirrorClearCacheInputSchema = LM.ClearCacheInput;
export const DesktopLocalMirrorClearCacheResultSchema = LM.ClearCacheResult;
export const DesktopLocalMirrorPurgeEnvironmentInputSchema = LM.PurgeEnvironmentInput;
export const DesktopLocalMirrorPreservedEntrySchema = LM.PreservedEntry;
export const DesktopLocalMirrorPurgeEnvironmentResultSchema = LM.PurgeEnvironmentResult;
export const DesktopLocalMirrorPrewarmProjectInputSchema = LM.PrewarmProjectInput;
export const DesktopLocalMirrorPrewarmWorktreeInputSchema = LM.PrewarmWorktreeInput;
export const DesktopLocalMirrorCancelPrewarmInputSchema = LM.CancelPrewarmInput;
export const DesktopLocalMirrorSetPrewarmEnabledInputSchema = LM.SetPrewarmEnabledInput;
export const DesktopLocalMirrorPrewarmStatusSchema = LM.PrewarmStatus;
export const DesktopLocalMirrorPrewarmResultSchema = LM.PrewarmResult;
export const DesktopLocalMirrorPauseMirrorInputSchema = LM.PauseMirrorInput;
export const DesktopLocalMirrorResumeMirrorInputSchema = LM.ResumeMirrorInput;
export const DesktopLocalMirrorDiagnosticsEventKind = LM.DiagnosticsEventKind;
export const DesktopLocalMirrorDiagnosticsReason = LM.DiagnosticsReason;
export const DesktopLocalMirrorWaveTimingsSchema = LM.WaveTimings;
export const DesktopLocalMirrorDiagnosticsEntrySchema = LM.DiagnosticsEntry;
export const DesktopLocalMirrorDiagnosticsSnapshotSchema = LM.DiagnosticsSnapshot;
export const DesktopLocalMirrorNotifyWorktreeDeletedInputSchema = LM.NotifyWorktreeDeletedInput;
export const DesktopLocalMirrorNotifyWorktreeDeletedResultSchema = LM.NotifyWorktreeDeletedResult;

type LMT<K extends keyof typeof LM> = (typeof LM)[K]["Type"];

export type DesktopLocalMirrorAccessRequest = LMT<"AccessRequest">;

export type DesktopLocalMirrorAccessCredentials = LMT<"AccessCredentials">;

export type DesktopLocalMirrorAccessResolutionInput = LMT<"AccessResolutionInput">;

export type DesktopLocalMirrorRouteUpdateInput = LMT<"RouteUpdateInput">;

export type DesktopLocalMirrorMaterializeFileInput = LMT<"MaterializeFileInput">;

export type DesktopLocalMirrorMaterializeFileResult = LMT<"MaterializeFileResult">;

export type DesktopLocalMirrorCloseFileInput = LMT<"CloseFileInput">;

export type DesktopLocalMirrorFileSyncState = LMT<"FileSyncState">;

export type DesktopLocalMirrorFileStatus = LMT<"FileStatus">;

export type DesktopLocalMirrorOpenWorkspaceInput = LMT<"OpenWorkspaceInput">;

export type DesktopLocalMirrorOpenWorkspaceResult = LMT<"OpenWorkspaceResult">;

export type DesktopLocalMirrorOpenProgress = LMT<"OpenProgress">;

export type DesktopLocalMirrorOpenControlInput = LMT<"OpenControlInput">;

export type DesktopLocalMirrorDownloadSkippedFileInput = LMT<"DownloadSkippedFileInput">;

export type DesktopLocalMirrorStopMirrorInput = LMT<"StopMirrorInput">;

export type DesktopLocalMirrorGetMirrorStateInput = LMT<"GetMirrorStateInput">;

export type DesktopLocalMirrorWorkspaceConflictReason = LMT<"WorkspaceConflictReason">;

export type DesktopLocalMirrorWorkspaceConflict = LMT<"WorkspaceConflict">;

export type DesktopLocalMirrorCircuitBreakerKind = LMT<"CircuitBreakerKind">;

export type DesktopLocalMirrorCircuitBreakerDirection = LMT<"CircuitBreakerDirection">;

export type DesktopLocalMirrorCircuitBreaker = LMT<"CircuitBreaker">;

export type DesktopLocalMirrorWorkspaceStatus = LMT<"WorkspaceStatus">;

export type DesktopLocalMirrorListConflictsInput = LMT<"ListConflictsInput">;

export type DesktopLocalMirrorConflictDiffInput = LMT<"ConflictDiffInput">;

export type DesktopLocalMirrorConflictDiffResult = LMT<"ConflictDiffResult">;

export type DesktopLocalMirrorConflictResolutionAction = LMT<"ConflictResolutionAction">;

export type DesktopLocalMirrorResolveConflictInput = LMT<"ResolveConflictInput">;

export type DesktopLocalMirrorResolveConflictResult = LMT<"ResolveConflictResult">;

export type DesktopLocalMirrorCircuitBreakerActionInput = LMT<"CircuitBreakerActionInput">;

export type DesktopLocalMirrorCircuitBreakerActionResult = LMT<"CircuitBreakerActionResult">;

export type DesktopLocalMirrorCacheEntry = LMT<"CacheEntry">;

export type DesktopLocalMirrorCacheStats = LMT<"CacheStats">;

export type DesktopLocalMirrorPinMirrorInput = LMT<"PinMirrorInput">;

export type DesktopLocalMirrorRemoveMirrorInput = LMT<"RemoveMirrorInput">;

export type DesktopLocalMirrorRemoveMirrorResult = LMT<"RemoveMirrorResult">;

export type DesktopLocalMirrorClearCacheInput = LMT<"ClearCacheInput">;

export type DesktopLocalMirrorClearCacheResult = LMT<"ClearCacheResult">;

export type DesktopLocalMirrorPurgeEnvironmentInput = LMT<"PurgeEnvironmentInput">;

export type DesktopLocalMirrorPreservedEntry = LMT<"PreservedEntry">;

export type DesktopLocalMirrorPurgeEnvironmentResult = LMT<"PurgeEnvironmentResult">;

export type DesktopLocalMirrorPrewarmProjectInput = LMT<"PrewarmProjectInput">;

export type DesktopLocalMirrorPrewarmWorktreeInput = LMT<"PrewarmWorktreeInput">;

export type DesktopLocalMirrorCancelPrewarmInput = LMT<"CancelPrewarmInput">;

export type DesktopLocalMirrorSetPrewarmEnabledInput = LMT<"SetPrewarmEnabledInput">;

export type DesktopLocalMirrorPrewarmStatus = LMT<"PrewarmStatus">;

export type DesktopLocalMirrorPrewarmResult = LMT<"PrewarmResult">;

export type DesktopLocalMirrorPauseMirrorInput = LMT<"PauseMirrorInput">;

export type DesktopLocalMirrorResumeMirrorInput = LMT<"ResumeMirrorInput">;

export type DesktopLocalMirrorDiagnosticsEventKind = LMT<"DiagnosticsEventKind">;

export type DesktopLocalMirrorDiagnosticsReason = LMT<"DiagnosticsReason">;

export type DesktopLocalMirrorWaveTimings = LMT<"WaveTimings">;

export type DesktopLocalMirrorDiagnosticsEntry = LMT<"DiagnosticsEntry">;

export type DesktopLocalMirrorDiagnosticsSnapshot = LMT<"DiagnosticsSnapshot">;

export type DesktopLocalMirrorNotifyWorktreeDeletedInput = LMT<"NotifyWorktreeDeletedInput">;

export type DesktopLocalMirrorNotifyWorktreeDeletedResult = LMT<"NotifyWorktreeDeletedResult">;

type LmCall<I, O> = (i: I) => Promise<O>;

type LmSub<T> = (l: (v: T) => void) => () => void;

export interface DesktopLocalMirrorBridge {
  materializeFile: LmCall<LMT<"MaterializeFileInput">, LMT<"MaterializeFileResult">>;
  downloadSkippedFile?: LmCall<LMT<"DownloadSkippedFileInput">, LMT<"MaterializeFileResult">>;
  closeFile: LmCall<LMT<"CloseFileInput">, void>;
  listStatus: () => Promise<readonly LMT<"FileStatus">[]>;
  openWorkspace: LmCall<LMT<"OpenWorkspaceInput">, LMT<"OpenWorkspaceResult">>;
  stopMirror: LmCall<LMT<"StopMirrorInput">, void>;
  pauseMirror?: LmCall<LMT<"PauseMirrorInput">, boolean>;
  resumeMirror?: LmCall<LMT<"ResumeMirrorInput">, boolean>;
  getMirrorState: LmCall<LMT<"GetMirrorStateInput">, LMT<"WorkspaceStatus"> | null>;
  listMirrors: () => Promise<readonly LMT<"WorkspaceStatus">[]>;
  listConflicts?: LmCall<LMT<"ListConflictsInput">, readonly LMT<"WorkspaceConflict">[]>;
  getConflictDiff?: LmCall<LMT<"ConflictDiffInput">, LMT<"ConflictDiffResult">>;
  resolveConflict?: LmCall<LMT<"ResolveConflictInput">, LMT<"ResolveConflictResult">>;
  confirmMassDelete?: LmCall<LMT<"CircuitBreakerActionInput">, LMT<"CircuitBreakerActionResult">>;
  abortMassDelete?: LmCall<LMT<"CircuitBreakerActionInput">, LMT<"CircuitBreakerActionResult">>;
  pinMirror?: LmCall<LMT<"PinMirrorInput">, boolean>;
  removeMirror?: LmCall<LMT<"RemoveMirrorInput">, LMT<"RemoveMirrorResult">>;
  clearCache?: (i?: LMT<"ClearCacheInput">) => Promise<LMT<"ClearCacheResult">>;
  getCacheStats?: () => Promise<LMT<"CacheStats">>;
  getDiagnostics?: () => Promise<LMT<"DiagnosticsSnapshot">>;
  purgeEnvironment?: LmCall<LMT<"PurgeEnvironmentInput">, LMT<"PurgeEnvironmentResult">>;
  notifyWorktreeDeleted?: LmCall<
    LMT<"NotifyWorktreeDeletedInput">,
    LMT<"NotifyWorktreeDeletedResult">
  >;
  onAccessRequest: LmSub<LMT<"AccessRequest">>;
  resolveAccess: LmCall<LMT<"AccessResolutionInput">, void>;
  notifyRouteChange?: LmCall<LMT<"RouteUpdateInput">, void>;
  onStatusChange: LmSub<readonly LMT<"FileStatus">[]>;
  onMirrorStateChange: LmSub<readonly LMT<"WorkspaceStatus">[]>;
  cancelOpenWorkspace?: LmCall<LMT<"OpenControlInput">, void>;
  openWorkspaceNow?: LmCall<LMT<"OpenControlInput">, void>;
  onOpenProgress?: LmSub<LMT<"OpenProgress">>;
  prewarmProject?: LmCall<LMT<"PrewarmProjectInput">, LMT<"PrewarmResult">>;
  prewarmWorktree?: LmCall<LMT<"PrewarmWorktreeInput">, LMT<"PrewarmResult">>;
  cancelPrewarm?: (i?: LMT<"CancelPrewarmInput">) => Promise<void>;
  setPrewarmEnabled?: LmCall<LMT<"SetPrewarmEnabledInput">, void>;
}

export interface DesktopBridge {
  getAppBranding: () => DesktopAppBranding | null;
  getDatabaseMigrationProgress?: () => Promise<DatabaseMigrationProgress | null>;
  /** `null` until the desktop host has read the login shell's environment; ask again later. */
  getRelayTelemetryEnabled: () => boolean | null;
  getPathForFile: (file: File) => string;
  getClientPlatform: () => string;
  restartAudioService?: () => Promise<boolean>;
  setNotificationBadge: (badge: { count: number; image: string | null }) => Promise<void>;
  onNotificationBadgeClear: (listener: () => void) => () => void;
  onTrackpadScrollBegin: (listener: () => void) => () => void;
  onTrackpadScrollEnd: (listener: () => void) => () => void;
  /**
   * Renderer `window.focus()` cannot raise an Electron window, and on Wayland
   * only the main process can spend a notification click's activation token.
   */
  revealWindow: () => Promise<void>;
  /**
   * The OS locale as a BCP-47 tag, which the renderer cannot read for itself:
   * the packaged app ships only the `en-US` Chromium locale pak, so
   * `navigator.language` and the default `Intl` locale are pinned to `en-US`
   * regardless of OS settings.
   */
  getSystemLocale: () => string | null;
  /** The OS's preferred languages, most preferred first; `navigator.languages` is pinned like the locale. */
  getPreferredSystemLanguages: () => readonly string[];
  /** False when the OS turned off middle-click PRIMARY paste (`gtk-enable-primary-paste`). */
  getPrimaryPasteEnabled?: () => boolean;
  getLocalEnvironmentBootstraps: () => readonly DesktopEnvironmentBootstrap[];
  getLocalEnvironmentEnabled: () => boolean;
  setLocalEnvironmentEnabled: (enabled: boolean) => Promise<void>;
  /** The environment ID recorded in this app's T3 home, such as its own machine's background service. */
  getHostEnvironmentId?: () => Promise<string | null>;
  getLocalEnvironmentBearerToken: () => Promise<string>;
  getClientSettings: () => Promise<ClientSettings | null>;
  setClientSettings: (settings: ClientSettings) => Promise<void>;
  getConnectionCatalog: () => Promise<string | null>;
  setConnectionCatalog: (catalog: string) => Promise<boolean>;
  discoverSshHosts: () => Promise<readonly DesktopDiscoveredSshHost[]>;
  resolveSshHost: (alias: string) => Promise<DesktopSshEnvironmentTarget>;
  requestSnapShotPermissions: (includeAccessibility: boolean) => Promise<void>;
  getSnapShotState: () => Promise<DesktopSnapShotState>;
  setupSnapShot: (action: DesktopSnapShotSetupAction) => Promise<void>;
  previewSnapShotConfig: (
    request: DesktopCaptureConfigRequest,
  ) => Promise<DesktopCaptureConfigPreview | null>;
  applySnapShotConfig: (previewId: string) => Promise<DesktopCaptureConfigApplied>;
  checkSnapShotShortcut: (
    shortcut: SnapShotShortcut,
  ) => Promise<DesktopSnapShotShortcutAvailability>;
  setSnapShotShortcutSuppressed: (suppressed: boolean) => Promise<void>;
  listPendingSnapShots: () => Promise<readonly DesktopPendingSnapShot[]>;
  readSnapShot: (id: string) => Promise<DesktopSnapShot>;
  setSnapShotAnimationDestination: (
    destination: DesktopSnapShotAnimationDestination,
  ) => Promise<void>;
  dismissSnapShotAnimation: (id: DesktopSnapShotId) => Promise<void>;
  acknowledgeSnapShot: (id: string) => Promise<void>;
  ensureSshEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: { issuePairingToken?: boolean },
  ) => Promise<DesktopSshEnvironmentBootstrap>;
  disconnectSshEnvironment: (target: DesktopSshEnvironmentTarget) => Promise<void>;
  fetchSshEnvironmentDescriptor: (httpBaseUrl: string) => Promise<ExecutionEnvironmentDescriptor>;
  bootstrapSshBearerSession: (
    httpBaseUrl: string,
    credential: string,
  ) => Promise<AuthAccessTokenResult>;
  fetchSshSessionState: (httpBaseUrl: string, bearerToken: string) => Promise<AuthSessionState>;
  onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => () => void;
  /** Fires with a prompt's request id once it is answered, cancelled, expired or abandoned. */
  onSshPasswordPromptSettled: (listener: (requestId: string) => void) => () => void;
  resolveSshPasswordPrompt: (requestId: string, password: string | null) => Promise<void>;
  getServerExposureState: () => Promise<DesktopServerExposureState>;
  setServerExposureMode: (mode: DesktopServerExposureMode) => Promise<DesktopServerExposureState>;
  setTailscaleServeEnabled: (input: {
    readonly enabled: boolean;
    readonly port?: number;
  }) => Promise<DesktopServerExposureState>;
  getAdvertisedEndpoints: () => Promise<readonly AdvertisedEndpoint[]>;
  getWslState: () => Promise<DesktopWslState>;
  setWslBackendEnabled: (enabled: boolean) => Promise<DesktopWslState>;
  setWslDistro: (distro: string | null) => Promise<DesktopWslState>;
  setWslOnly: (enabled: boolean) => Promise<DesktopWslState>;
  pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
  /** Maps a Windows path to the one a local backend (`primary` or `wsl:…`) sees; null when it cannot. */
  toLocalBackendPath: (backendId: string, windowsPath: string) => Promise<string | null>;
  pickProjectFavicon: (initialPath?: string) => Promise<string | null>;
  pickThemeFiles: () => Promise<readonly PickedThemeFile[] | null>;
  setTheme: (theme: DesktopTheme) => Promise<void>;
  showContextMenu: <T extends string>(
    items: readonly ContextMenuItem<T>[],
    position?: { x: number; y: number },
    source?: ContextMenuSource,
  ) => Promise<T | null>;
  receiveProviderAuthCallback: (authorizationUrl: string) => Promise<string>;
  cancelProviderAuthCallback: (authorizationUrl: string) => Promise<void>;
  startFileDrag: (input: { environmentId: EnvironmentId; path: string }) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  /** Reads http(s) media in the main process, outside renderer CORS and CSP; null on network failure. */
  readMedia: (url: string) => Promise<DesktopMediaRead | null>;
  openSystemSettings: (pane: SystemSettingsPane) => Promise<boolean>;
  checkSystemPermission: (pane: SystemSettingsPane) => Promise<boolean>;
  probeRemoteEditors: () => Promise<readonly EditorId[]>;
  pasteAsText: () => Promise<void>;
  onMenuAction: (listener: (action: string) => void) => () => void;
  onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => () => void;
  onQuitShortcut: (listener: (event: QuitShortcutHintEvent) => void) => () => void;
  getWindowFullscreenState: () => boolean;
  onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => () => void;
  getWindowZoomFactor: () => number;
  getUpdateState: () => Promise<DesktopUpdateState>;
  /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
  setUpdateChannel: (
    channel: DesktopUpdateChannel,
    minimumVersion?: string,
  ) => Promise<DesktopUpdateState>;
  checkForUpdate: () => Promise<DesktopUpdateCheckResult>;
  downloadUpdate: () => Promise<DesktopUpdateActionResult>;
  /** With a version, installs only that downloaded build. */
  installUpdate: (expectedVersion?: string) => Promise<DesktopUpdateActionResult>;
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => () => void;
  cliCommand: {
    getState: () => Promise<DesktopCliCommandState>;
    install: () => Promise<DesktopCliCommandState>;
    uninstall: () => Promise<DesktopCliCommandState>;
    addToPath: () => Promise<DesktopCliCommandState>;
  };
  webLinks: {
    setReady: (ready: boolean) => Promise<void>;
    onOpen: (listener: (url: string) => void) => () => void;
  };
  appActivation: {
    setReady: (ready: boolean) => Promise<void>;
    complete: (response: DesktopAppActivationResponse) => Promise<void>;
    onRequest: (listener: (request: DesktopAppActivationRequest) => void) => () => void;
  };
  preview: DesktopPreviewBridge;
  /** Main-process launcher for real local paths; works even when local server hosting is off. */
  localLauncher?: DesktopLocalLauncherBridge;
  /** UtilityProcess sync engine for On-Demand Local Files and Local Mirrors. */
  localMirror?: DesktopLocalMirrorBridge;
  /** On-device dictation through macOS 26 SpeechAnalyzer; absent in older desktop builds. */
  appleSpeech?: {
    supportedLocales: () => Promise<readonly string[]>;
    prepare: (locale: string) => Promise<DesktopAppleSpeechResult>;
    transcribe: (input: { locale: string; pcm: Uint8Array }) => Promise<DesktopAppleSpeechResult>;
  };
}

/** Renderer callback invoked by Electron with a fresh user gesture before display-media capture. */
export const DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER = "__t3DesktopPreviewRecordingCapture";

/**
 * Dictation for the annotation editor drawn inside a preview guest. The guest only shows
 * controls and forwards trusted user gestures; the renderer records, with its consent
 * checks, and publishes state back. `shortcuts` are the dictation chords in effect.
 */
export const DesktopPreviewAnnotationVoiceConfigSchema = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(64)),
  shortcuts: Schema.Array(KeybindingShortcut).check(Schema.isMaxLength(16)),
});

export type DesktopPreviewAnnotationVoiceConfig =
  typeof DesktopPreviewAnnotationVoiceConfigSchema.Type;

export const DesktopPreviewAnnotationVoiceEventSchema = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(64)),
  text: Schema.String.check(Schema.isMaxLength(100_000)),
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  selectionEnd: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  action: Schema.Literals([
    "sync",
    "start",
    "stop",
    "cancel",
    "skip",
    "settings",
    "key",
    "focus",
    "blur",
  ]),
  keyboard: Schema.optional(
    Schema.Struct({
      type: Schema.Literals(["keydown", "keyup"]),
      key: Schema.String.check(Schema.isMaxLength(32)),
      code: Schema.String.check(Schema.isMaxLength(64)),
      metaKey: Schema.Boolean,
      ctrlKey: Schema.Boolean,
      shiftKey: Schema.Boolean,
      altKey: Schema.Boolean,
      repeat: Schema.Boolean,
    }),
  ),
});

export type DesktopPreviewAnnotationVoiceEvent =
  typeof DesktopPreviewAnnotationVoiceEventSchema.Type;

export const DesktopPreviewAnnotationVoiceStateSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  sessionId: Schema.String.check(Schema.isMaxLength(64)),
  available: Schema.Boolean,
  phase: Schema.Literals([
    "idle",
    "preparing",
    "recording",
    "transcribing",
    "post-processing",
    "error",
  ]),
  status: Schema.NullOr(Schema.String),
  errorAction: Schema.NullOr(Schema.Literals(["retry", "settings"])),
  preview: Schema.NullOr(Schema.String),
  level: Schema.Number,
  shortcutLabel: Schema.NullOr(Schema.String),
  freezesEditor: Schema.Boolean,
  blocksSubmission: Schema.Boolean,
  draft: Schema.NullOr(Schema.Struct({ text: Schema.String, cursor: Schema.Int })),
});

export type DesktopPreviewAnnotationVoiceState =
  typeof DesktopPreviewAnnotationVoiceStateSchema.Type;

export const DesktopPreviewPickElementInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  voice: Schema.optional(DesktopPreviewAnnotationVoiceConfigSchema),
});

export interface DesktopPreviewBridge {
  setForwardedShortcuts: (shortcuts: ReadonlyArray<PreviewForwardedShortcut>) => Promise<void>;
  createTab: (tabId: string, defaults?: DesktopPreviewTabDefaults) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  registerWebview: (tabId: string, webContentsId: number) => Promise<void>;
  navigate: (tabId: string, url: string) => Promise<void>;
  goBack: (tabId: string) => Promise<void>;
  goForward: (tabId: string) => Promise<void>;
  refresh: (tabId: string) => Promise<void>;
  stopLoading: (tabId: string) => Promise<void>;
  zoomIn: (tabId: string) => Promise<void>;
  zoomOut: (tabId: string) => Promise<void>;
  resetZoom: (tabId: string) => Promise<void>;
  setZoomFactor: (tabId: string, zoomFactor: number) => Promise<void>;
  hardReload: (tabId: string) => Promise<void>;
  setColorScheme: (tabId: string, colorScheme: DesktopPreviewColorScheme) => Promise<void>;
  setAudioMuted: (tabId: string, audioMuted: boolean) => Promise<void>;
  findInPage: (
    tabId: string,
    text: string,
    options: { forward: boolean; newSession: boolean },
  ) => Promise<void>;
  stopFindInPage: (tabId: string) => Promise<void>;
  /** Tells the tab's server whether its webview is on screen. */
  setShown: (tabId: string, shown: boolean) => Promise<void>;
  /** Tells the tab's server whether its webview is drawn at full detail for a capture. */
  setCaptureDrawn: (tabId: string, drawn: boolean) => Promise<void>;
  openDevTools: (tabId: string) => Promise<void>;
  clearCookies: (environmentId: EnvironmentId, profileId?: string) => Promise<void>;
  clearCache: (environmentId: EnvironmentId, profileId?: string) => Promise<void>;
  getPreviewConfig: (
    environmentId: EnvironmentId,
    profileId?: string,
    tunnelLoopback?: boolean,
  ) => Promise<DesktopPreviewWebviewConfig>;
  /** Main asks for an environment's tunnel URL once per connection a tunnelled page opens. */
  onTunnelAccessRequest: (
    listener: (request: DesktopPreviewTunnelAccessRequest) => void,
  ) => () => void;
  resolveTunnelAccess: (requestId: string, url: string | null) => Promise<void>;
  /** Forwards an environment's loopback port to this machine until stopped or the app quits. */
  forwardPort: (environmentId: EnvironmentId, remotePort: number) => Promise<DesktopPortForward>;
  stopPortForward: (environmentId: EnvironmentId, remotePort: number) => Promise<void>;
  listPortForwards: () => Promise<ReadonlyArray<DesktopPortForward>>;
  /** Whether the environment runs on this machine, where its ports need no forward. */
  sharesLoopback: (environmentId: EnvironmentId) => Promise<boolean>;
  onPortForwards: (listener: (forwards: ReadonlyArray<DesktopPortForward>) => void) => () => void;
  listBrowserImportSources: () => Promise<ReadonlyArray<BrowserImportSource>>;
  importBrowserCookies: (input: {
    readonly environmentId: EnvironmentId;
    readonly sourceId: BrowserImportSourceId;
    readonly sourceProfileDirectory: string;
    readonly targetProfileId: string;
  }) => Promise<BrowserImportResult>;
  setAnnotationTheme: (theme: DesktopPreviewAnnotationTheme) => Promise<void>;
  setAnnotationSendEnabled: (tabId: string, enabled: boolean) => Promise<void>;
  annotationVoice: {
    onEvent: (
      listener: (tabId: string, event: DesktopPreviewAnnotationVoiceEvent) => void,
    ) => () => void;
    update: (state: DesktopPreviewAnnotationVoiceState) => Promise<void>;
  };
  /** Resolves with the annotation and attach/send intent, or null on cancellation. Rejects if activation fails. */
  pickElement: (
    tabId: string,
    voice?: DesktopPreviewAnnotationVoiceConfig,
  ) => Promise<PreviewAnnotationSubmissionResult | null>;
  cancelPickElement: (tabId: string) => Promise<void>;
  captureScreenshot: (
    tabId: string,
  ) => Promise<DesktopPreviewScreenshotArtifact | PreviewCaptureFailureEncoded>;
  revealArtifact: (path: string) => Promise<void>;
  copyArtifactToClipboard: (path: string) => Promise<void>;
  pictureInPicture: {
    open: (tabId: string) => Promise<void>;
    close: (tabId: string) => Promise<void>;
  };
  recording: {
    onInput: (listener: (event: DesktopPreviewRecordingInputEvent) => void) => () => void;
    startScreencast: (tabId: string) => Promise<void | PreviewCaptureFailureEncoded>;
    stopScreencast: (tabId: string) => Promise<void>;
    save: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Promise<DesktopPreviewRecordingArtifact>;
  };
  onStateChange: (listener: (tabId: string, state: DesktopPreviewTabState) => void) => () => void;
  onPointerEvent: (listener: (event: DesktopPreviewPointerEvent) => void) => () => void;
  onOpenLink: (listener: (event: DesktopPreviewOpenLinkEvent) => void) => () => void;
  onFindResult: (listener: (event: DesktopPreviewFindResultEvent) => void) => () => void;
}

export type ConfirmDialogVariant = "default" | "destructive";

export interface ConfirmDialogOptions {
  readonly variant?: ConfirmDialogVariant;
  /** Which button takes focus on open. Defaults to Cancel; destructive confirms always keep Cancel. */
  readonly initialFocus?: "confirm" | "cancel";
}

export interface LocalApi {
  dialogs: {
    pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
    confirm: (message: string, options?: ConfirmDialogOptions) => Promise<boolean>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
    openSystemSettings: (pane: SystemSettingsPane) => Promise<void>;
  };
  contextMenu: {
    show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
      source?: ContextMenuSource,
    ) => Promise<T | null>;
    close: () => Promise<void>;
  };
  persistence: {
    getClientSettings: () => Promise<ClientSettings | null>;
    setClientSettings: (settings: ClientSettings) => Promise<void>;
  };
}
