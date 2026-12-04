import { isLoopbackHost } from "./preview.ts";

/** Loopback and the desktop app only, plus `hostedOrigin` when a builder runs a hosted web app. */
export function providerAuthReturnUrl(
  value: string | undefined,
  hostedOrigin?: string,
): string | undefined {
  if (!value) return undefined;

  try {
    const url = new URL(value);
    const desktop = ["t3code:", "t3code-dev:"].includes(url.protocol) && url.host === "app";

    const web =
      ["http:", "https:"].includes(url.protocol) &&
      (isLoopbackHost(url.hostname) ||
        (hostedOrigin !== undefined && url.origin === new URL(hostedOrigin).origin));

    if (
      url.username ||
      url.password ||
      (!desktop && !web) ||
      (url.pathname !== "/welcome" &&
        url.pathname !== "/settings" &&
        !url.pathname.startsWith("/settings/"))
    )
      return undefined;

    for (const key of Array.from(url.searchParams.keys())) {
      if (
        url.pathname === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }

    if (url.pathname !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";

    return url.toString();
  } catch {
    return undefined;
  }
}
