import {
  ToolActivityIcon,
  ToolActivityNativeAppReference,
  type ToolActivitySource,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  mcpToolPresentation as integrationToolPresentation,
  normalizeMcpHttpUrl as normalizedHttpUrl,
  normalizeMcpText as normalizedDisplayName,
} from "@t3tools/provider-core/server/mcpToolPresentation";
import { Predicate } from "effect";
import type * as Types from "effect/Types";

type CodexLifecycleItem = EffectCodexSchema.V2ItemCompletedNotification["item"];

const [AppIdReference, DisplayNameReference] = ToolActivityNativeAppReference.members;
const [WebsiteIcon, NativeAppIcon, ThemedLogoIcon] = ToolActivityIcon.members;

// Fields are normalized and bounded before construction; presentation must never throw.
const unchecked = { disableChecks: true } as const;

// Arrays carry none of the read fields, so treating them as absent matches the previous reads.
function asUnknownRecord<Value>(value: Value) {
  return Predicate.isObject(value) ? value : undefined;
}

function normalizedImageUrl<Value>(value: Value): string | undefined {
  if (!Predicate.isString(value) || value.length > 4096) return undefined;

  try {
    const url = new URL(value);

    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "data:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizedAppId<Value>(value: Value): string | undefined {
  if (!Predicate.isString(value)) return undefined;
  const appId = value.trim();

  return appId.length > 0 && appId.length <= 512 && /^[A-Za-z0-9._-]+$/u.test(appId)
    ? appId
    : undefined;
}

function normalizedSourceKeyPart(value: string): string {
  return value.trim().toLowerCase();
}

const nativeAppSourceKey = Effect.fn("CodexToolPresentation.nativeAppSourceKey")(function* (
  appId: string,
) {
  const key = `native-app:${appId.toLowerCase()}`;

  if (key.length <= 512) return key;
  const crypto = yield* Digest.Digest;

  const digest = Hex.encode(
    yield* crypto.digest(Digest.sha256, new TextEncoder().encode(key)).pipe(Effect.orDie),
  );

  return `${key.slice(0, 512 - digest.length - 1)}:${digest}`;
});

function browserDisplayName<Value>(value: Value): string | undefined {
  const normalized = normalizedDisplayName(value)?.toLowerCase();

  if (!normalized) return undefined;

  if (normalized.includes("chrome") || normalized === "chromium") return "Chrome";

  if (normalized.includes("edge")) return "Microsoft Edge";

  if (normalized.includes("firefox")) return "Firefox";

  if (normalized.includes("safari")) return "Safari";

  if (normalized.includes("arc")) return "Arc";

  if (normalized === "iab" || normalized.includes("in-app")) return "Browser";

  return normalizedDisplayName(value);
}

function browserNativeAppReference(name: string): ToolActivityNativeAppReference | undefined {
  switch (name) {
    case "Chrome":
      return DisplayNameReference.make({ displayName: "Google Chrome" }, unchecked);
    case "Microsoft Edge":
    case "Firefox":
    case "Safari":
    case "Arc":
      return DisplayNameReference.make({ displayName: name }, unchecked);
    default:
      return undefined;
  }
}

function appDisplayNameFromId(appId: string): string | undefined {
  const knownNames = new Map([
    ["com.apple.finder", "Finder"],
    ["com.apple.safari", "Safari"],
    ["com.google.chrome", "Chrome"],
    ["com.microsoft.edgemac", "Microsoft Edge"],
    ["org.mozilla.firefox", "Firefox"],
    ["company.thebrowser.browser", "Arc"],
  ]);

  return knownNames.get(appId.toLowerCase());
}

function nativeAppReference<Value>(value: Value): ToolActivityNativeAppReference | undefined {
  const app = asUnknownRecord(value);

  if (app?.kind === "appId") {
    const appId = normalizedAppId(app.appId);

    return appId ? AppIdReference.make({ appId }, unchecked) : undefined;
  }

  if (app?.kind === "displayName") {
    const displayName = normalizedDisplayName(app.displayName);

    return displayName ? DisplayNameReference.make({ displayName }, unchecked) : undefined;
  }

  return undefined;
}

function themedLogoIcon<Candidate>(
  ...candidates: ReadonlyArray<Candidate>
): ToolActivityIcon | undefined {
  for (const candidate of candidates) {
    const record = asUnknownRecord(candidate);
    const logoUrl = normalizedImageUrl(record?.logoUrl);

    if (!logoUrl) continue;
    const logoUrlDark = normalizedImageUrl(record?.logoUrlDark ?? record?.logoDarkUrl);

    return logoUrlDark
      ? ThemedLogoIcon.make({ logoUrl, logoUrlDark }, unchecked)
      : ThemedLogoIcon.make({ logoUrl }, unchecked);
  }

  return undefined;
}

export interface McpToolPresentation {
  readonly title?: string;
  readonly toolSurface?: "browser" | "computer";
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
}

export const mcpToolPresentation = Effect.fn("CodexToolPresentation.mcpToolPresentation")(
  function* (
    item: Extract<CodexLifecycleItem, { readonly type: "mcpToolCall" }>,
  ): Effect.fn.Return<McpToolPresentation, never, Digest.Digest> {
    const result = asUnknownRecord(item.result);
    const metadata = asUnknownRecord(result?._meta);
    const surface = asUnknownRecord(metadata?.["codex/toolSurface"]);
    const sourceMetadata = asUnknownRecord(metadata?.source);
    const appContext = asUnknownRecord(item.appContext);
    const sourceLogo = themedLogoIcon(surface, sourceMetadata, appContext);

    if (surface?.kind === "browserUse") {
      const screenshot = asUnknownRecord(surface.screenshot);
      const browserUse = asUnknownRecord(metadata?.browser_use);
      const openTabs = Array.isArray(surface.openTabs) ? surface.openTabs : [];

      const latestOpenTab = openTabs
        .toReversed()
        .map(asUnknownRecord)
        .find((tab) => normalizedHttpUrl(tab?.url) !== undefined);

      const selectedPage = [
        { record: screenshot, url: screenshot?.pageUrl },
        { record: browserUse, url: browserUse?.url },
        { record: latestOpenTab, url: latestOpenTab?.url },
      ]
        .map((candidate) => ({ ...candidate, pageUrl: normalizedHttpUrl(candidate.url) }))
        .find((candidate) => candidate.pageUrl !== undefined);

      const pageUrl = selectedPage?.pageUrl;

      const faviconUrl = normalizedImageUrl(
        selectedPage?.record?.faviconUrl ?? selectedPage?.record?.favIconUrl,
      );

      const faviconUrlDark = normalizedImageUrl(
        selectedPage?.record?.faviconUrlDark ?? selectedPage?.record?.favIconUrlDark,
      );

      const name =
        browserDisplayName(appContext?.appName) ??
        browserDisplayName(surface.browserFamily) ??
        browserDisplayName(surface.backend) ??
        "Browser";

      const nativeBrowserIcon = browserNativeAppReference(name);

      const sourceIcon =
        sourceLogo ??
        (nativeBrowserIcon ? NativeAppIcon.make({ app: nativeBrowserIcon }, unchecked) : undefined);

      const sourceKeyPart = normalizedSourceKeyPart(name) || "browser";

      const toolSource: ToolActivitySource = sourceIcon
        ? {
            key: `browser-use:${sourceKeyPart}`,
            name,
            kind: name === "Browser" ? "browser" : "integration",
            icon: sourceIcon,
          }
        : {
            key: `browser-use:${sourceKeyPart}`,
            name,
            kind: name === "Browser" ? "browser" : "integration",
          };

      if (!pageUrl) return { toolSurface: "browser", toolSource };
      const website: Types.Mutable<Parameters<typeof WebsiteIcon.make>[0]> = { pageUrl };

      if (faviconUrl) website.faviconUrl = faviconUrl;

      if (faviconUrlDark) website.faviconUrlDark = faviconUrlDark;

      return {
        toolSurface: "browser",
        toolIcon: WebsiteIcon.make(website, unchecked),
        toolSource,
      };
    }

    if (surface?.kind === "computerUse") {
      const app = nativeAppReference(surface.app);
      const args = asUnknownRecord(item.arguments);

      const argumentAppName =
        normalizedDisplayName(args?.appName) ??
        normalizedDisplayName(args?.application) ??
        normalizedDisplayName(Predicate.isString(args?.app) ? args.app : undefined);

      const name =
        normalizedDisplayName(appContext?.appName) ??
        argumentAppName ??
        (app?._tag === "display-name" ? app.displayName : undefined) ??
        (app?._tag === "app-id" ? appDisplayNameFromId(app.appId) : undefined) ??
        "Computer Use";

      const sourceIcon = sourceLogo ?? (app ? NativeAppIcon.make({ app }, unchecked) : undefined);

      const sourceKey = app
        ? Predicate.isTagged(app, "app-id")
          ? yield* nativeAppSourceKey(app.appId)
          : `native-app-name:${normalizedSourceKeyPart(app.displayName)}`
        : "computer-use";

      return app
        ? {
            toolSurface: "computer",
            toolIcon: NativeAppIcon.make({ app }, unchecked),
            toolSource: sourceIcon
              ? { key: sourceKey, name, kind: "computer", icon: sourceIcon }
              : { key: sourceKey, name, kind: "computer" },
          }
        : {
            toolSurface: "computer",
            toolSource: sourceIcon
              ? { key: sourceKey, name, kind: "computer", icon: sourceIcon }
              : { key: sourceKey, name, kind: "computer" },
          };
    }

    return integrationToolPresentation({
      serverName: appContext?.connectorId ?? item.server,
      toolName: item.tool,
      title: appContext?.actionName,
      serverDisplayName: appContext?.appName,
      source: sourceMetadata,
      iconUrl: sourceLogo?._tag === "themed-logo" ? sourceLogo.logoUrl : undefined,
      iconUrlDark: sourceLogo?._tag === "themed-logo" ? sourceLogo.logoUrlDark : undefined,
    });
  },
);
