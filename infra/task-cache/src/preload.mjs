import * as NodeModule from "node:module";

// Vite forwards explicit modes to tasks; clear our inherited default even on older Node.
if (
  process.env.VP_T3_TASK_CACHE_MODE &&
  process.env.VP_REMOTE_CACHE === process.env.VP_T3_TASK_CACHE_MODE
)
  delete process.env.VP_REMOTE_CACHE;

// Older Node processes in unrelated projects must remain unaffected by machine setup.
if (
  Object.prototype.toString.call(NodeModule.registerHooks) === "[object Function]" &&
  Number(process.versions.node.split(".")[0]) >= 24
) {
  try {
    const { patchNativeCli } = await import("./nativeHook.js");
    const hookUrl = new URL("./nativeRunHook.js", import.meta.url).href;
    NodeModule.registerHooks({
      load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);

        if (!url.endsWith("/vite-plus/dist/bin.js")) return loaded;

        try {
          const source =
            Object.prototype.toString.call(loaded.source) === "[object String]"
              ? loaded.source
              : Buffer.from(loaded.source).toString();

          return {
            ...loaded,
            source: patchNativeCli(source).replace(
              'from "./run-hook.js"',
              `from ${JSON.stringify(hookUrl)}`,
            ),
          };
        } catch {
          return loaded;
        }
      },
    });
  } catch {
    // Restricted Node processes must still run when the optional hook cannot load.
  }
}
