import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { COMPUTER_USE_TOOL_SOURCE, dynamicToolSurface } from "@t3tools/shared/toolActivity";
import {
  ToolActivityIcon,
  ToolActivityNativeAppReference,
  type ToolActivitySource,
  type ToolActivitySurface,
} from "@t3tools/contracts";
import { Predicate } from "effect";
import type * as Types from "effect/Types";

const [AppIdReference, DisplayNameReference] = ToolActivityNativeAppReference.members;
const [WebsiteIcon, NativeAppIcon, ThemedLogoIcon] = ToolActivityIcon.members;

// Fields are already trimmed and bounded here; this reader drops bad input rather than throwing.
const unchecked = { disableChecks: true } as const;

export interface ExtractedToolActivityPresentation {
  readonly viewedImagePath?: string;
  readonly toolSurface?: ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
}

function asRecord(value: unknown) {
  return Predicate.isObject(value) ? value : undefined;
}

function trimmedString(value: unknown, maxLength: number): string | undefined {
  if (!Predicate.isString(value)) return undefined;
  const trimmed = value.trim();

  return trimmed && trimmed.length <= maxLength ? trimmed : undefined;
}

function imageUrl(value: unknown): string | undefined {
  const raw = trimmedString(value, 4096);

  if (!raw) return undefined;

  try {
    const url = new URL(raw);

    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "data:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function pageUrl(value: unknown): string | undefined {
  const raw = trimmedString(value, 4096);

  if (!raw) return undefined;

  try {
    const url = new URL(raw);

    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function nativeAppReference(value: unknown): ToolActivityNativeAppReference | undefined {
  const app = asRecord(value);
  const appId = trimmedString(app?.appId, 512);

  if (app?._tag === "app-id" && appId && /^[A-Za-z0-9._-]+$/u.test(appId)) {
    return AppIdReference.make({ appId }, unchecked);
  }

  const displayName = trimmedString(app?.displayName, 160);

  if (app?._tag === "display-name" && displayName) {
    return DisplayNameReference.make({ displayName }, unchecked);
  }

  return undefined;
}

function activityIcon(value: unknown): ToolActivityIcon | undefined {
  const icon = asRecord(value);

  if (icon?._tag === "website") {
    const resolvedPageUrl = pageUrl(icon.pageUrl);
    const faviconUrl = imageUrl(icon.faviconUrl);
    const faviconUrlDark = imageUrl(icon.faviconUrlDark);

    if (resolvedPageUrl) {
      const website: Types.Mutable<Parameters<typeof WebsiteIcon.make>[0]> = {
        pageUrl: resolvedPageUrl,
      };

      if (faviconUrl) website.faviconUrl = faviconUrl;

      if (faviconUrlDark) website.faviconUrlDark = faviconUrlDark;

      return WebsiteIcon.make(website, unchecked);
    }
  }

  if (icon?._tag === "native-app") {
    const app = nativeAppReference(icon.app);

    if (app) return NativeAppIcon.make({ app }, unchecked);
  }

  if (icon?._tag === "themed-logo") {
    const logoUrl = imageUrl(icon.logoUrl);
    const logoUrlDark = imageUrl(icon.logoUrlDark);

    if (logoUrl) {
      return logoUrlDark
        ? ThemedLogoIcon.make({ logoUrl, logoUrlDark }, unchecked)
        : ThemedLogoIcon.make({ logoUrl }, unchecked);
    }
  }

  return undefined;
}

function activitySource(value: unknown): ToolActivitySource | undefined {
  const source = asRecord(value);
  const key = trimmedString(source?.key, 512);
  const name = trimmedString(source?.name, 160);
  const kind = source?.kind;

  if (!key || !name || (kind !== "browser" && kind !== "computer" && kind !== "integration")) {
    return undefined;
  }

  const icon = activityIcon(source?.icon);

  return icon ? { key, name, kind, icon } : { key, name, kind };
}

export function extractToolActivityPresentation(
  payloadValue: unknown,
): ExtractedToolActivityPresentation {
  const payload = asRecord(payloadValue);
  const retainedSource = activitySource(payload?.toolSource);

  const toolSurface =
    payload?.toolSurface === "browser" || payload?.toolSurface === "computer"
      ? payload.toolSurface
      : retainedSource?.kind === "computer" || retainedSource?.kind === "browser"
        ? retainedSource.kind
        : payload?.type === "dynamic_tool"
          ? dynamicToolSurface(
              Predicate.isString(payload.toolName) ? payload.toolName : undefined,
              payload.input,
            )
          : undefined;

  const toolSource =
    toolSurface === "computer" && retainedSource?.kind !== "computer"
      ? COMPUTER_USE_TOOL_SOURCE
      : retainedSource;

  const toolIcon = activityIcon(payload?.toolIcon);
  const viewedImagePath = trimmedString(payload?.viewedImagePath, 4096);

  const presentation: Types.Mutable<ExtractedToolActivityPresentation> = {};

  if (toolSurface) presentation.toolSurface = toolSurface;

  if (toolIcon) presentation.toolIcon = toolIcon;

  if (toolSource) presentation.toolSource = toolSource;

  if (
    viewedImagePath &&
    !/[\r\n]/.test(viewedImagePath) &&
    isWorkspaceImagePreviewPath(viewedImagePath)
  ) {
    presentation.viewedImagePath = viewedImagePath;
  }

  return presentation;
}
