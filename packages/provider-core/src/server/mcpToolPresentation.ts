import type { ToolActivityIcon, ToolActivitySource } from "@t3tools/contracts";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { Predicate } from "effect";

export interface McpToolPresentation {
  readonly title?: string;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
}

export function normalizeMcpText<Value>(value: Value, maxLength = 160): string | undefined {
  if (!Predicate.isString(value)) return undefined;
  const text = value.trim().replace(/\s+/gu, " ");

  return text.length > 0 && text.length <= maxLength ? text : undefined;
}

export function normalizeMcpHttpUrl<Value>(value: Value): string | undefined {
  if (!Predicate.isString(value) || value.length > 4096) return undefined;

  try {
    const url = new URL(value);

    return (url.protocol === "https:" || url.protocol === "http:") && url.href.length <= 4096
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function mcpToolPresentation(input: {
  readonly toolName?: unknown;
  readonly serverName?: unknown;
  readonly title?: unknown;
  readonly serverDisplayName?: unknown;
  readonly iconUrl?: unknown;
  readonly iconUrlDark?: unknown;
  readonly source?: unknown;
}): McpToolPresentation {
  const source = Predicate.isObjectOrArray(input.source) ? input.source : undefined;

  const qualified = Predicate.isString(input.toolName)
    ? /^mcp__(.+?)__(.+)$/i.exec(input.toolName)
    : null;

  const server = normalizeMcpText(input.serverName ?? qualified?.[1] ?? input.serverDisplayName);
  const tool = normalizeMcpText(qualified?.[2] ?? input.toolName);

  if (server && tool && resolveT3McpToolDefinition(`${server}.${tool}`)) return {};

  const title =
    normalizeMcpText(input.title) ??
    (server && tool ? normalizeMcpText(tool.replace(/[_-]+/gu, " ")) : undefined);

  if (!server) return title ? { title } : {};

  const sourceName = source && Predicate.hasProperty(source, "name") ? source.name : undefined;

  const name =
    normalizeMcpText(input.serverDisplayName) ??
    normalizeMcpText(sourceName) ??
    normalizeMcpText(server.replace(/[_-]+/gu, " ")) ??
    server;

  const sourceLogoUrl =
    source && Predicate.hasProperty(source, "logoUrl") ? source.logoUrl : undefined;

  const logoUrl = normalizeMcpHttpUrl(input.iconUrl) ?? normalizeMcpHttpUrl(sourceLogoUrl);

  const sourceLogoUrlDark =
    source && Predicate.hasProperty(source, "logoUrlDark") ? source.logoUrlDark : undefined;

  const logoUrlDark =
    normalizeMcpHttpUrl(input.iconUrlDark) ?? normalizeMcpHttpUrl(sourceLogoUrlDark);

  const icon = logoUrl
    ? logoUrlDark
      ? { _tag: "themed-logo" as const, logoUrl, logoUrlDark }
      : { _tag: "themed-logo" as const, logoUrl }
    : undefined;

  let presentation: McpToolPresentation = {
    toolSource: icon
      ? { key: `mcp:${server.toLowerCase()}`, name, kind: "integration", icon }
      : { key: `mcp:${server.toLowerCase()}`, name, kind: "integration" },
  };

  if (title) {
    presentation = { ...presentation, title };
  }

  if (icon) {
    presentation = { ...presentation, toolIcon: icon };
  }

  return presentation;
}
