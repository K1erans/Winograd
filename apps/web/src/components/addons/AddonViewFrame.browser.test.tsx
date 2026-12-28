import { AddonId, EnvironmentId, type AddonCallOpInput } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

interface ViewStub {
  html: string;
  props: Schema.Json;
  ops: Array<{ readonly op: string; readonly input: Schema.Json | undefined }>;
}

const view = vi.hoisted((): ViewStub => ({ html: "", props: null, ops: [] }));

vi.mock(import("~/addons/hooks"), async () => {
  const { AsyncResult } = await import("effect/reactivity");

  // SAFETY: the frame reads only these hooks' success values, which the stubs supply.
  return {
    useAddonSnapshot: () => null,
    useAddonView: () => AsyncResult.success({ html: view.html, props: view.props }),
    useCallAddonOp:
      () =>
      async ({ input }: { readonly input: AddonCallOpInput }) => {
        view.ops.push({ op: input.op, input: input.input });

        return input.op === "fail"
          ? AsyncResult.fail(new Error("Recheck needs write access."))
          : AsyncResult.success({ data: { echoed: input.input ?? null } });
      },
  } as never;
});

import { AddonViewFrame } from "./AddonViewFrame";

// Reports what it sees through ops, since the opaque frame's DOM is out of the test's reach.
const VIEW_HTML = `<!doctype html><script>
winograd.onProps(async (props) => {
  const reply = await winograd.op("echo", props);
  await winograd.op("replied", reply);
});
winograd.op("fail").catch((error) => winograd.op("failed", error.message));
winograd.getContext().then((context) => winograd.op("context", context));
winograd.op("storage", (() => { try { localStorage.length; return "open"; } catch { return "blocked"; } })());
</script>`;

describe("AddonViewFrame", () => {
  it("runs the view sandboxed, sends it props and answers its ops", async () => {
    view.html = VIEW_HTML;
    view.props = { branch: "main" };
    view.ops = [];

    const element = () => (
      <AddonViewFrame
        environmentId={EnvironmentId.make("environment")}
        addonId={AddonId.make("deploy-watcher")}
        viewId="logs"
      />
    );

    await using screen = await render(element());
    // SAFETY: "Add-on view" is the title of the view's iframe.
    const frame = screen.getByTitle("Add-on view").element() as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");

    await vi.waitFor(() =>
      expect(view.ops).toEqual(
        expect.arrayContaining([
          { op: "echo", input: { branch: "main" } },
          { op: "replied", input: { echoed: { branch: "main" } } },
          { op: "failed", input: "Recheck needs write access." },
          {
            op: "context",
            input: {
              addonId: "deploy-watcher",
              viewId: "logs",
              slot: "page",
              theme: expect.stringMatching(/^(light|dark)$/),
              isDesktop: false,
            },
          },
          { op: "storage", input: "blocked" },
        ]),
      ),
    );

    view.props = { branch: "next" };
    await screen.rerender(element());
    await vi.waitFor(() =>
      expect(view.ops).toContainEqual({ op: "echo", input: { branch: "next" } }),
    );
    expect(screen.getByTitle("Add-on view").element()).toBe(frame);
  });
});
