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

export const DesktopOpenLocalPathInputSchema = Schema.Struct({
  path: TrimmedNonEmptyString,
  editor: EditorId,
  position: Schema.optional(
    Schema.Struct({
      line: Schema.optional(PositiveInt),
      column: Schema.optional(PositiveInt),
    }),
  ),
  projectRoot: Schema.optional(TrimmedNonEmptyString),
  reveal: Schema.optional(Schema.Boolean),
});

export type DesktopOpenLocalPathInput = typeof DesktopOpenLocalPathInputSchema.Type;

export const DesktopOpenLocalTerminalInputSchema = Schema.Struct({
  path: TrimmedNonEmptyString,
});

export type DesktopOpenLocalTerminalInput = typeof DesktopOpenLocalTerminalInputSchema.Type;

export const DesktopOpenLocalProfileInputSchema = Schema.Struct({
  path: TrimmedNonEmptyString,
  profileId: CustomOpenProfileId,
  isFile: Schema.optional(Schema.Boolean),
});

export type DesktopOpenLocalProfileInput = typeof DesktopOpenLocalProfileInputSchema.Type;

export const DesktopLocalLauncherResultSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals([
      "invalid-path",
      "missing-target",
      "command-not-found",
      "profile-not-found",
      "unsupported-editor",
      "unsupported-target",
      "launch-failed",
    ]),
    message: Schema.String,
  }),
]);

export type DesktopLocalLauncherResult = typeof DesktopLocalLauncherResultSchema.Type;

export interface DesktopLocalLauncherBridge {
  probeEditors: () => Promise<readonly EditorId[]>;
  openPath: (input: DesktopOpenLocalPathInput) => Promise<DesktopLocalLauncherResult>;
  openProfile: (input: DesktopOpenLocalProfileInput) => Promise<DesktopLocalLauncherResult>;
  copyPath: (path: string) => Promise<DesktopLocalLauncherResult>;
  openInTerminal: (input: DesktopOpenLocalTerminalInput) => Promise<DesktopLocalLauncherResult>;
}

export const DesktopLocalMirrorAccessRequestSchema = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  method: Schema.optional(Schema.Literals(["GET", "PUT", "POST", "DELETE", "WS"])),
  /** Path + query string (e.g. `/api/local-mirror/file?...`) for per-request DPoP proof signing. */
  path: Schema.optional(TrimmedNonEmptyString),
  /** Forces minting a fresh 5-minute sync ticket (e.g. after 401 expiry or route switch). */
  forceRefresh: Schema.optional(Schema.Boolean),
});

export type DesktopLocalMirrorAccessRequest = typeof DesktopLocalMirrorAccessRequestSchema.Type;

export const DesktopLocalMirrorAccessCredentialsSchema = Schema.Struct({
  httpBaseUrl: TrimmedNonEmptyString,
  ticket: TrimmedNonEmptyString,
  expiresAtMillis: Schema.Number,
  dpopProof: Schema.optional(TrimmedNonEmptyString),
  /** Environment ID verified by the prepared connection for route-switch identity checks. */
  environmentId: Schema.optional(EnvironmentId),
  /** True when the active session holds `filesystem:read` without `filesystem:write`. */
  readOnly: Schema.optional(Schema.Boolean),
});

export type DesktopLocalMirrorAccessCredentials =
  typeof DesktopLocalMirrorAccessCredentialsSchema.Type;

export const DesktopLocalMirrorAccessResolutionInputSchema = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  access: Schema.NullOr(DesktopLocalMirrorAccessCredentialsSchema),
});

export type DesktopLocalMirrorAccessResolutionInput =
  typeof DesktopLocalMirrorAccessResolutionInputSchema.Type;

export const DesktopLocalMirrorRouteUpdateInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  /** `null` when the environment has no active route (offline / disconnected). */
  httpBaseUrl: Schema.NullOr(TrimmedNonEmptyString),
  /** Verified environment ID from the prepared connection descriptor, if available. */
  verifiedEnvironmentId: Schema.optional(EnvironmentId),
  readOnly: Schema.optional(Schema.Boolean),
});

export type DesktopLocalMirrorRouteUpdateInput =
  typeof DesktopLocalMirrorRouteUpdateInputSchema.Type;

export const DesktopLocalMirrorMaterializeFileInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorMaterializeFileInput =
  typeof DesktopLocalMirrorMaterializeFileInputSchema.Type;

export const DesktopLocalMirrorMaterializeFileResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    localPath: TrimmedNonEmptyString,
    sha256: Schema.String,
    executable: Schema.Boolean,
    sizeBytes: NonNegativeInt,
    reusedWorkspaceMirror: Schema.optional(Schema.Boolean),
    readOnly: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals([
      "no-access",
      "not-found",
      "too-large",
      "blocked",
      "unauthorized",
      "conflict",
      "sync-failed",
    ]),
    message: Schema.String,
  }),
]);

export type DesktopLocalMirrorMaterializeFileResult =
  typeof DesktopLocalMirrorMaterializeFileResultSchema.Type;

export const DesktopLocalMirrorCloseFileInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorCloseFileInput = typeof DesktopLocalMirrorCloseFileInputSchema.Type;

export const DesktopLocalMirrorFileSyncState = Schema.Literals([
  "synced",
  "syncing",
  "paused",
  "conflict",
  "halted",
  "disconnected",
  "error",
]);

export type DesktopLocalMirrorFileSyncState = typeof DesktopLocalMirrorFileSyncState.Type;

export const DesktopLocalMirrorFileStatusSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  localPath: TrimmedNonEmptyString,
  state: DesktopLocalMirrorFileSyncState,
  ancestorSha256: Schema.String,
  readOnly: Schema.optional(Schema.Boolean),
  pendingLocalChanges: Schema.optional(NonNegativeInt),
  lastError: Schema.optional(Schema.String),
});

export type DesktopLocalMirrorFileStatus = typeof DesktopLocalMirrorFileStatusSchema.Type;

export const DesktopLocalMirrorOpenWorkspaceInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: TrimmedNonEmptyString,
  workspaceLabel: Schema.optional(TrimmedNonEmptyString),
  projectId: Schema.optional(TrimmedNonEmptyString),
  baseWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  baseCommitSha: Schema.optional(TrimmedNonEmptyString),
  targetCommitSha: Schema.optional(TrimmedNonEmptyString),
  openSessionId: Schema.optional(TrimmedNonEmptyString),
  editor: Schema.optional(TrimmedNonEmptyString),
  isCustomTerminalProfile: Schema.optional(Schema.Boolean),
  isSingleFile: Schema.optional(Schema.Boolean),
  isTerminal: Schema.optional(Schema.Boolean),
  proceedDespiteSafetyValve: Schema.optional(Schema.Boolean),
  filterOverrides: Schema.optional(LocalMirrorFilterOverridesSchema),
});

export type DesktopLocalMirrorOpenWorkspaceInput =
  typeof DesktopLocalMirrorOpenWorkspaceInputSchema.Type;

export const DesktopLocalMirrorOpenWorkspaceResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    localPath: TrimmedNonEmptyString,
    syncedFiles: NonNegativeInt,
    skippedLargeFiles: NonNegativeInt,
    conflictCount: NonNegativeInt,
    readOnly: Schema.optional(Schema.Boolean),
    launchWave: Schema.optional(Schema.Literals([0, 1])),
    backgroundSyncing: Schema.optional(Schema.Boolean),
    hydrationSource: Schema.optional(
      Schema.Literals(["warm", "pack", "standby-hit", "standby-miss-cow"]),
    ),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literal("safety-valve-exceeded"),
    message: Schema.String,
    safetyValve: LocalMirrorSafetyValveSummarySchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals([
      "no-access",
      "not-found",
      "blocked",
      "unauthorized",
      "cancelled",
      "sync-failed",
    ]),
    message: Schema.String,
  }),
]);

export type DesktopLocalMirrorOpenWorkspaceResult =
  typeof DesktopLocalMirrorOpenWorkspaceResultSchema.Type;

export const DesktopLocalMirrorOpenProgressSchema = Schema.Struct({
  openSessionId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  phase: Schema.Literals([
    "wave0",
    "wave1",
    "launching",
    "background",
    "complete",
    "cancelled",
    "error",
  ]),
  wave0Complete: Schema.Boolean,
  wave1Complete: Schema.Boolean,
  completedFiles: NonNegativeInt,
  totalFiles: NonNegativeInt,
  wave1BytesReceived: NonNegativeInt,
  wave1TotalBytes: NonNegativeInt,
  etaMs: Schema.NullOr(NonNegativeInt),
  editorClass: Schema.Literals(["lightweight", "heavy-indexer"]),
  isSlowWan: Schema.Boolean,
  showProgressUi: Schema.Boolean,
  canOpenNow: Schema.Boolean,
});

export type DesktopLocalMirrorOpenProgress = typeof DesktopLocalMirrorOpenProgressSchema.Type;

export const DesktopLocalMirrorOpenControlInputSchema = Schema.Struct({
  openSessionId: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorOpenControlInput =
  typeof DesktopLocalMirrorOpenControlInputSchema.Type;

export const DesktopLocalMirrorDownloadSkippedFileInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorDownloadSkippedFileInput =
  typeof DesktopLocalMirrorDownloadSkippedFileInputSchema.Type;

export const DesktopLocalMirrorStopMirrorInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  removeFiles: Schema.optional(Schema.Boolean),
});

export type DesktopLocalMirrorStopMirrorInput = typeof DesktopLocalMirrorStopMirrorInputSchema.Type;

export const DesktopLocalMirrorGetMirrorStateInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorGetMirrorStateInput =
  typeof DesktopLocalMirrorGetMirrorStateInputSchema.Type;

export const DesktopLocalMirrorWorkspaceConflictReason = Schema.Literals([
  "divergent-edit",
  "modify-delete-local",
  "modify-delete-remote",
  "type-mismatch",
  "case-conflict",
  "nfc-collision",
]);

export type DesktopLocalMirrorWorkspaceConflictReason =
  typeof DesktopLocalMirrorWorkspaceConflictReason.Type;

export const DesktopLocalMirrorWorkspaceConflictSchema = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  reason: DesktopLocalMirrorWorkspaceConflictReason,
  localPath: TrimmedNonEmptyString,
  conflictDirPath: TrimmedNonEmptyString,
  collidingPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  detectedAtMs: Schema.optional(Schema.Number),
});

export type DesktopLocalMirrorWorkspaceConflict =
  typeof DesktopLocalMirrorWorkspaceConflictSchema.Type;

export const DesktopLocalMirrorCircuitBreakerKind = Schema.Literals([
  "root-emptied",
  "local-mass-delete",
]);

export type DesktopLocalMirrorCircuitBreakerKind = typeof DesktopLocalMirrorCircuitBreakerKind.Type;

export const DesktopLocalMirrorCircuitBreakerDirection = Schema.Literals([
  "local-to-remote",
  "remote-to-local",
]);

export type DesktopLocalMirrorCircuitBreakerDirection =
  typeof DesktopLocalMirrorCircuitBreakerDirection.Type;

export const DesktopLocalMirrorCircuitBreakerSchema = Schema.Struct({
  kind: DesktopLocalMirrorCircuitBreakerKind,
  direction: DesktopLocalMirrorCircuitBreakerDirection,
  ancestorFileCount: NonNegativeInt,
  deletedFileCount: NonNegativeInt,
  remainingFileCount: NonNegativeInt,
  ratio: Schema.Number,
  sampleDeletedPaths: Schema.Array(TrimmedNonEmptyString),
  triggeredAtMs: Schema.Number,
});

export type DesktopLocalMirrorCircuitBreaker = typeof DesktopLocalMirrorCircuitBreakerSchema.Type;

export const DesktopLocalMirrorWorkspaceStatusSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  localPath: TrimmedNonEmptyString,
  state: DesktopLocalMirrorFileSyncState,
  syncedFiles: NonNegativeInt,
  totalFiles: Schema.optional(NonNegativeInt),
  skippedLargeFiles: NonNegativeInt,
  skippedSymlinks: Schema.optionalKey(Schema.Array(LocalMirrorSkippedSymlinkSchema)),
  notices: Schema.optionalKey(Schema.Array(Schema.String)),
  skippedLargeFileEntries: Schema.optionalKey(Schema.Array(LocalMirrorSkippedLargeFileSchema)),
  conflicts: Schema.Array(DesktopLocalMirrorWorkspaceConflictSchema),
  readOnly: Schema.optional(Schema.Boolean),
  pendingLocalChanges: Schema.optional(NonNegativeInt),
  circuitBreaker: Schema.optional(Schema.NullOr(DesktopLocalMirrorCircuitBreakerSchema)),
  lastError: Schema.optional(Schema.String),
});

export type DesktopLocalMirrorWorkspaceStatus = typeof DesktopLocalMirrorWorkspaceStatusSchema.Type;

export const DesktopLocalMirrorListConflictsInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorListConflictsInput =
  typeof DesktopLocalMirrorListConflictsInputSchema.Type;

export const DesktopLocalMirrorConflictDiffInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorConflictDiffInput =
  typeof DesktopLocalMirrorConflictDiffInputSchema.Type;

export const DesktopLocalMirrorConflictDiffResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    relativePath: TrimmedNonEmptyString,
    reason: DesktopLocalMirrorWorkspaceConflictReason,
    localExists: Schema.Boolean,
    remoteExists: Schema.Boolean,
    ancestorExists: Schema.Boolean,
    isBinary: Schema.Boolean,
    localContent: Schema.NullOr(Schema.String),
    remoteContent: Schema.NullOr(Schema.String),
    ancestorContent: Schema.NullOr(Schema.String),
    unifiedDiff: Schema.NullOr(Schema.String),
    localSha256: Schema.NullOr(Schema.String),
    remoteSha256: Schema.NullOr(Schema.String),
    ancestorSha256: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals(["not-found", "read-failed"]),
    message: Schema.String,
  }),
]);

export type DesktopLocalMirrorConflictDiffResult =
  typeof DesktopLocalMirrorConflictDiffResultSchema.Type;

export const DesktopLocalMirrorConflictResolutionAction = Schema.Literals([
  "keep-local",
  "keep-remote",
  "keep-modified",
  "confirm-delete",
]);

export type DesktopLocalMirrorConflictResolutionAction =
  typeof DesktopLocalMirrorConflictResolutionAction.Type;

export const DesktopLocalMirrorResolveConflictInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  action: DesktopLocalMirrorConflictResolutionAction,
});

export type DesktopLocalMirrorResolveConflictInput =
  typeof DesktopLocalMirrorResolveConflictInputSchema.Type;

export const DesktopLocalMirrorResolveConflictResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    relativePath: TrimmedNonEmptyString,
    resolvedAction: Schema.Literals(["keep-local", "keep-remote"]),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals(["not-found", "no-access", "sync-failed", "conflict-changed"]),
    message: Schema.String,
  }),
]);

export type DesktopLocalMirrorResolveConflictResult =
  typeof DesktopLocalMirrorResolveConflictResultSchema.Type;

export const DesktopLocalMirrorCircuitBreakerActionInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorCircuitBreakerActionInput =
  typeof DesktopLocalMirrorCircuitBreakerActionInputSchema.Type;

export const DesktopLocalMirrorCircuitBreakerActionResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals(["not-found", "no-access", "sync-failed"]),
    message: Schema.String,
  }),
]);

export type DesktopLocalMirrorCircuitBreakerActionResult =
  typeof DesktopLocalMirrorCircuitBreakerActionResultSchema.Type;

export const DesktopLocalMirrorCacheEntrySchema = Schema.Struct({
  key: TrimmedNonEmptyString,
  kind: Schema.Literals(["mirror", "single-file"]),
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: Schema.optional(TrimmedNonEmptyString),
  projectId: Schema.optional(TrimmedNonEmptyString),
  localPath: TrimmedNonEmptyString,
  openCount: NonNegativeInt,
  lastOpenedAt: Schema.Number,
  lastActivityAt: Schema.Number,
  sizeBytes: NonNegativeInt,
  pinned: Schema.Boolean,
  active: Schema.Boolean,
  dirty: Schema.Boolean,
  conflictCount: NonNegativeInt,
});

export type DesktopLocalMirrorCacheEntry = typeof DesktopLocalMirrorCacheEntrySchema.Type;

export const DesktopLocalMirrorCacheStatsSchema = Schema.Struct({
  totalBytes: NonNegativeInt,
  configuredCapBytes: NonNegativeInt,
  effectiveCapBytes: NonNegativeInt,
  freeDiskBytes: Schema.NullOr(NonNegativeInt),
  mirrorCount: NonNegativeInt,
  singleFileCount: NonNegativeInt,
  pinnedCount: NonNegativeInt,
  dirtyCount: NonNegativeInt,
  conflictedCount: NonNegativeInt,
  standbyCount: NonNegativeInt,
  pendingTrashCount: NonNegativeInt,
  entries: Schema.Array(DesktopLocalMirrorCacheEntrySchema),
});

export type DesktopLocalMirrorCacheStats = typeof DesktopLocalMirrorCacheStatsSchema.Type;

export const DesktopLocalMirrorPinMirrorInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  pinned: Schema.Boolean,
});

export type DesktopLocalMirrorPinMirrorInput = typeof DesktopLocalMirrorPinMirrorInputSchema.Type;

export const DesktopLocalMirrorRemoveMirrorInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
  force: Schema.optional(Schema.Boolean),
});

export type DesktopLocalMirrorRemoveMirrorInput =
  typeof DesktopLocalMirrorRemoveMirrorInputSchema.Type;

export const DesktopLocalMirrorRemoveMirrorResultSchema = Schema.Struct({
  removed: Schema.Boolean,
  action: Schema.Literals(["trashed", "recycled", "not-found", "protected"]),
  reclaimedBytes: NonNegativeInt,
  standbyPath: Schema.optional(TrimmedNonEmptyString),
  reason: Schema.optional(Schema.String),
});

export type DesktopLocalMirrorRemoveMirrorResult =
  typeof DesktopLocalMirrorRemoveMirrorResultSchema.Type;

export const DesktopLocalMirrorClearCacheInputSchema = Schema.Struct({
  includePinned: Schema.optional(Schema.Boolean),
});

export type DesktopLocalMirrorClearCacheInput = typeof DesktopLocalMirrorClearCacheInputSchema.Type;

export const DesktopLocalMirrorClearCacheResultSchema = Schema.Struct({
  removedCount: NonNegativeInt,
  recycledCount: NonNegativeInt,
  skippedCount: NonNegativeInt,
  reclaimedBytes: NonNegativeInt,
});

export type DesktopLocalMirrorClearCacheResult =
  typeof DesktopLocalMirrorClearCacheResultSchema.Type;

export const DesktopLocalMirrorPurgeEnvironmentInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(TrimmedNonEmptyString),
  reason: Schema.optional(Schema.Literals(["revoked", "unlinked", "signed-out"])),
});

export type DesktopLocalMirrorPurgeEnvironmentInput =
  typeof DesktopLocalMirrorPurgeEnvironmentInputSchema.Type;

export const DesktopLocalMirrorPreservedEntrySchema = Schema.Struct({
  key: TrimmedNonEmptyString,
  kind: Schema.Literals(["mirror", "single-file"]),
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: Schema.optional(TrimmedNonEmptyString),
  reason: Schema.Literals(["dirty", "conflicted", "dirty-and-conflicted"]),
  recoveryPath: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorPreservedEntry = typeof DesktopLocalMirrorPreservedEntrySchema.Type;

export const DesktopLocalMirrorPurgeEnvironmentResultSchema = Schema.Struct({
  environmentId: EnvironmentId,
  purgedCount: NonNegativeInt,
  reclaimedBytes: NonNegativeInt,
  preservedCount: NonNegativeInt,
  recoveryDirPath: Schema.NullOr(TrimmedNonEmptyString),
  preservedEntries: Schema.Array(DesktopLocalMirrorPreservedEntrySchema),
  warning: Schema.NullOr(Schema.String),
});

export type DesktopLocalMirrorPurgeEnvironmentResult =
  typeof DesktopLocalMirrorPurgeEnvironmentResultSchema.Type;

export const DesktopLocalMirrorPrewarmProjectInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  environmentLabel: Schema.optional(TrimmedNonEmptyString),
  workspaceLabel: Schema.optional(TrimmedNonEmptyString),
  filterOverrides: Schema.optional(LocalMirrorFilterOverridesSchema),
  baseCommitSha: Schema.optional(TrimmedNonEmptyString),
});

export type DesktopLocalMirrorPrewarmProjectInput =
  typeof DesktopLocalMirrorPrewarmProjectInputSchema.Type;

export const DesktopLocalMirrorPrewarmWorktreeInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  environmentLabel: Schema.optional(TrimmedNonEmptyString),
  workspaceLabel: Schema.optional(TrimmedNonEmptyString),
  targetCommitSha: Schema.optional(TrimmedNonEmptyString),
});

export type DesktopLocalMirrorPrewarmWorktreeInput =
  typeof DesktopLocalMirrorPrewarmWorktreeInputSchema.Type;

export const DesktopLocalMirrorCancelPrewarmInputSchema = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId),
  projectId: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  kind: Schema.optional(Schema.Literals(["project", "worktree", "all"])),
});

export type DesktopLocalMirrorCancelPrewarmInput =
  typeof DesktopLocalMirrorCancelPrewarmInputSchema.Type;

export const DesktopLocalMirrorSetPrewarmEnabledInputSchema = Schema.Struct({
  enabled: Schema.Boolean,
});

export type DesktopLocalMirrorSetPrewarmEnabledInput =
  typeof DesktopLocalMirrorSetPrewarmEnabledInputSchema.Type;

export const DesktopLocalMirrorPrewarmStatusSchema = Schema.Literals([
  "warmed",
  "already-warm",
  "skipped-disabled",
  "skipped-safety-valve",
  "skipped-no-standby",
  "cancelled",
  "failed",
]);

export type DesktopLocalMirrorPrewarmStatus = typeof DesktopLocalMirrorPrewarmStatusSchema.Type;

export const DesktopLocalMirrorPrewarmResultSchema = Schema.Struct({
  status: DesktopLocalMirrorPrewarmStatusSchema,
  reason: Schema.optional(Schema.String),
});

export type DesktopLocalMirrorPrewarmResult = typeof DesktopLocalMirrorPrewarmResultSchema.Type;

export const DesktopLocalMirrorPauseMirrorInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorPauseMirrorInput =
  typeof DesktopLocalMirrorPauseMirrorInputSchema.Type;

export const DesktopLocalMirrorResumeMirrorInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: TrimmedNonEmptyString,
});

export type DesktopLocalMirrorResumeMirrorInput =
  typeof DesktopLocalMirrorResumeMirrorInputSchema.Type;

export const DesktopLocalMirrorDiagnosticsEventKind = Schema.Literals([
  "pack-hydrate",
  "wave-complete",
  "manifest-reconcile",
  "file-push",
  "file-pull",
  "inline-delta",
  "echo-absorbed",
  "watcher-overflow",
  "conflict-held",
  "conflict-resolved",
  "pause",
  "resume",
  "disconnect",
  "reconnect",
]);

export type DesktopLocalMirrorDiagnosticsEventKind =
  typeof DesktopLocalMirrorDiagnosticsEventKind.Type;

export const DesktopLocalMirrorDiagnosticsReason = Schema.Literals([
  "backpressure",
  "watcher_overflow",
  "watcher_error",
  "divergent-edit",
  "modify-delete-local",
  "modify-delete-remote",
  "type-mismatch",
  "case-conflict",
  "nfc-collision",
  "network",
  "user",
]);

export type DesktopLocalMirrorDiagnosticsReason = typeof DesktopLocalMirrorDiagnosticsReason.Type;

export const DesktopLocalMirrorWaveTimingsSchema = Schema.Struct({
  wave0Ms: Schema.NullOr(Schema.Number),
  wave1Ms: Schema.NullOr(Schema.Number),
  wave2Ms: Schema.NullOr(Schema.Number),
  wave3Ms: Schema.NullOr(Schema.Number),
  totalMs: Schema.NullOr(Schema.Number),
});

export type DesktopLocalMirrorWaveTimings = typeof DesktopLocalMirrorWaveTimingsSchema.Type;

/**
 * Strictly PII-safe diagnostic entry: omits file paths, filenames, workspace roots,
 * environment names, and file contents by construction.
 */
export const DesktopLocalMirrorDiagnosticsEntrySchema = Schema.Struct({
  id: NonNegativeInt,
  timestampMs: Schema.Number,
  kind: DesktopLocalMirrorDiagnosticsEventKind,
  durationMs: Schema.optional(Schema.Number),
  rttMs: Schema.optional(Schema.Number),
  wave: Schema.optional(Schema.Literals([0, 1, 2, 3])),
  fileCount: Schema.optional(NonNegativeInt),
  bytesTransferred: Schema.optional(NonNegativeInt),
  skippedLargeFiles: Schema.optional(NonNegativeInt),
  conflictCount: Schema.optional(NonNegativeInt),
  reason: Schema.optional(DesktopLocalMirrorDiagnosticsReason),
});

export type DesktopLocalMirrorDiagnosticsEntry =
  typeof DesktopLocalMirrorDiagnosticsEntrySchema.Type;

export const DesktopLocalMirrorDiagnosticsSnapshotSchema = Schema.Struct({
  capacity: NonNegativeInt,
  recordedCount: NonNegativeInt,
  droppedCount: NonNegativeInt,
  activeMirrorCount: NonNegativeInt,
  activeSingleFileCount: NonNegativeInt,
  activeConflictCount: NonNegativeInt,
  totalSkippedLargeFiles: NonNegativeInt,
  echoesAbsorbed: NonNegativeInt,
  watcherOverflows: NonNegativeInt,
  lastRttMs: Schema.NullOr(Schema.Number),
  avgRttMs: Schema.NullOr(Schema.Number),
  lastWaveTimings: Schema.NullOr(DesktopLocalMirrorWaveTimingsSchema),
  entries: Schema.Array(DesktopLocalMirrorDiagnosticsEntrySchema),
});

export type DesktopLocalMirrorDiagnosticsSnapshot =
  typeof DesktopLocalMirrorDiagnosticsSnapshotSchema.Type;

export const DesktopLocalMirrorNotifyWorktreeDeletedInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  workspaceRoot: Schema.String,
});

export type DesktopLocalMirrorNotifyWorktreeDeletedInput =
  typeof DesktopLocalMirrorNotifyWorktreeDeletedInputSchema.Type;

export const DesktopLocalMirrorNotifyWorktreeDeletedResultSchema = Schema.Struct({
  action: Schema.Literals(["recycled", "trashed", "preserved-dirty", "not-found"]),
  standbyPath: Schema.optional(Schema.String),
});

export type DesktopLocalMirrorNotifyWorktreeDeletedResult =
  typeof DesktopLocalMirrorNotifyWorktreeDeletedResultSchema.Type;

export interface DesktopLocalMirrorBridge {
  materializeFile: (
    input: DesktopLocalMirrorMaterializeFileInput,
  ) => Promise<DesktopLocalMirrorMaterializeFileResult>;
  downloadSkippedFile?: (
    input: DesktopLocalMirrorDownloadSkippedFileInput,
  ) => Promise<DesktopLocalMirrorMaterializeFileResult>;
  closeFile: (input: DesktopLocalMirrorCloseFileInput) => Promise<void>;
  listStatus: () => Promise<readonly DesktopLocalMirrorFileStatus[]>;
  openWorkspace: (
    input: DesktopLocalMirrorOpenWorkspaceInput,
  ) => Promise<DesktopLocalMirrorOpenWorkspaceResult>;
  stopMirror: (input: DesktopLocalMirrorStopMirrorInput) => Promise<void>;
  pauseMirror?: (input: DesktopLocalMirrorPauseMirrorInput) => Promise<boolean>;
  resumeMirror?: (input: DesktopLocalMirrorResumeMirrorInput) => Promise<boolean>;
  getMirrorState: (
    input: DesktopLocalMirrorGetMirrorStateInput,
  ) => Promise<DesktopLocalMirrorWorkspaceStatus | null>;
  listMirrors: () => Promise<readonly DesktopLocalMirrorWorkspaceStatus[]>;
  listConflicts?: (
    input: DesktopLocalMirrorListConflictsInput,
  ) => Promise<readonly DesktopLocalMirrorWorkspaceConflict[]>;
  getConflictDiff?: (
    input: DesktopLocalMirrorConflictDiffInput,
  ) => Promise<DesktopLocalMirrorConflictDiffResult>;
  resolveConflict?: (
    input: DesktopLocalMirrorResolveConflictInput,
  ) => Promise<DesktopLocalMirrorResolveConflictResult>;
  confirmMassDelete?: (
    input: DesktopLocalMirrorCircuitBreakerActionInput,
  ) => Promise<DesktopLocalMirrorCircuitBreakerActionResult>;
  abortMassDelete?: (
    input: DesktopLocalMirrorCircuitBreakerActionInput,
  ) => Promise<DesktopLocalMirrorCircuitBreakerActionResult>;
  pinMirror?: (input: DesktopLocalMirrorPinMirrorInput) => Promise<boolean>;
  removeMirror?: (
    input: DesktopLocalMirrorRemoveMirrorInput,
  ) => Promise<DesktopLocalMirrorRemoveMirrorResult>;
  clearCache?: (
    input?: DesktopLocalMirrorClearCacheInput,
  ) => Promise<DesktopLocalMirrorClearCacheResult>;
  getCacheStats?: () => Promise<DesktopLocalMirrorCacheStats>;
  getDiagnostics?: () => Promise<DesktopLocalMirrorDiagnosticsSnapshot>;
  purgeEnvironment?: (
    input: DesktopLocalMirrorPurgeEnvironmentInput,
  ) => Promise<DesktopLocalMirrorPurgeEnvironmentResult>;
  notifyWorktreeDeleted?: (
    input: DesktopLocalMirrorNotifyWorktreeDeletedInput,
  ) => Promise<DesktopLocalMirrorNotifyWorktreeDeletedResult>;
  onAccessRequest: (listener: (request: DesktopLocalMirrorAccessRequest) => void) => () => void;
  resolveAccess: (input: DesktopLocalMirrorAccessResolutionInput) => Promise<void>;
  notifyRouteChange?: (input: DesktopLocalMirrorRouteUpdateInput) => Promise<void>;
  onStatusChange: (
    listener: (statuses: readonly DesktopLocalMirrorFileStatus[]) => void,
  ) => () => void;
  onMirrorStateChange: (
    listener: (mirrors: readonly DesktopLocalMirrorWorkspaceStatus[]) => void,
  ) => () => void;
  cancelOpenWorkspace?: (input: DesktopLocalMirrorOpenControlInput) => Promise<void>;
  openWorkspaceNow?: (input: DesktopLocalMirrorOpenControlInput) => Promise<void>;
  onOpenProgress?: (listener: (progress: DesktopLocalMirrorOpenProgress) => void) => () => void;
  prewarmProject?: (
    input: DesktopLocalMirrorPrewarmProjectInput,
  ) => Promise<DesktopLocalMirrorPrewarmResult>;
  prewarmWorktree?: (
    input: DesktopLocalMirrorPrewarmWorktreeInput,
  ) => Promise<DesktopLocalMirrorPrewarmResult>;
  cancelPrewarm?: (input?: DesktopLocalMirrorCancelPrewarmInput) => Promise<void>;
  setPrewarmEnabled?: (input: DesktopLocalMirrorSetPrewarmEnabledInput) => Promise<void>;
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
