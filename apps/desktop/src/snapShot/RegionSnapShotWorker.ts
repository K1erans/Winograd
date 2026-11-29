// Isolate native screenshot crashes and stalls in a Node-mode child.
import type { RegionSnapShotRequest, RegionSnapShotResult } from "./RegionSnapShot.ts";

process.once("disconnect", () => process.exit(0));

async function capture() {
  const imported = await import("@crowecawcaw/xa11y");

  // CommonJS interop may or may not wrap the module namespace in `default` at runtime.
  const xa11y = imported.default ?? imported;

  process.send?.("ready");

  const request = await new Promise<RegionSnapShotRequest>((resolve) => {
    process.once("message", resolve);
  });

  const shot = await xa11y.screenshot({ region: request.region });

  const result: RegionSnapShotResult = {
    type: "result",
    width: shot.width,
    height: shot.height,
    png: shot.toPng().toString("base64"),
  };

  process.send?.(result);
}

void capture().catch((cause: unknown) =>
  process.send?.({
    type: "error",
    message: cause instanceof Error ? cause.message : "Windows window capture failed.",
  } satisfies RegionSnapShotResult),
);
