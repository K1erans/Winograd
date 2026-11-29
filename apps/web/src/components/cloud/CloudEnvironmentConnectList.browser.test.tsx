import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import type { Discovery } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

interface TestState {
  discovered: Array<Discovery.RelayDiscoveredEnvironment>;
}

const testState = vi.hoisted((): TestState => ({ discovered: [] }));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  // SAFETY: the rows read only environments, refreshing, offline and error from discovery.
  useRelayEnvironmentDiscovery: (() => ({
    environments: new Map(
      testState.discovered.map((environment) => [
        environment.environment.environmentId,
        environment,
      ]),
    ),
    refreshing: false,
    offline: false,
    error: Option.none(),
  })) as never,
}));

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { AsyncResult } = await import("effect/reactivity");

  return {
    ...(await original()),
    // SAFETY: the rows only await the command and check for success.
    useAtomCommand: (() => () => Promise.resolve(AsyncResult.success(undefined))) as never,
  };
});

import { CloudEnvironmentConnectRows } from "./CloudEnvironmentConnectList";

function discovered(
  environmentId: EnvironmentId,
  label: string,
): Discovery.RelayDiscoveredEnvironment {
  return {
    environment: {
      environmentId,
      label,
      endpoint: {
        httpBaseUrl: `https://${environmentId}.relay.test`,
        wsBaseUrl: `wss://${environmentId}.relay.test`,
        providerKind: "t3_relay",
      },
      linkedAt: "2026-10-01T00:00:00.000Z",
    },
    availability: "online",
    status: Option.none(),
    error: Option.none(),
  };
}

function saved(environmentId: EnvironmentId, label: string, connectionId: string) {
  return {
    environmentId,
    entry: { target: new BearerConnectionTarget({ environmentId, label, connectionId }) },
    connection: { phase: "connected", error: null, traceId: null },
    relayManaged: false,
    serverConfig: null,
  } as const;
}

const primaryEnvironmentId = EnvironmentId.make("primary");
const wslEnvironmentId = EnvironmentId.make("wsl-ubuntu");
const laptopEnvironmentId = EnvironmentId.make("laptop");

function setup(discoveredEnvironments: Array<Discovery.RelayDiscoveredEnvironment>) {
  testState.discovered = discoveredEnvironments;
}

describe("CloudEnvironmentConnectRows", () => {
  it("does not offer a T3 Connect route for the desktop's own WSL backend", async () => {
    setup([
      discovered(primaryEnvironmentId, "This PC"),
      discovered(wslEnvironmentId, "Ubuntu (WSL)"),
      discovered(laptopEnvironmentId, "Laptop"),
    ]);

    await using screen = await render(
      <CloudEnvironmentConnectRows
        primaryEnvironmentId={primaryEnvironmentId}
        savedEnvironments={[
          saved(wslEnvironmentId, "Ubuntu (WSL)", "local:wsl:Ubuntu"),
          saved(laptopEnvironmentId, "Laptop", "lan-laptop"),
        ]}
      />,
    );

    await expect.element(screen.getByText("Laptop")).toBeInTheDocument();
    await expect.element(screen.getByText("Ubuntu (WSL)")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Add route" })).toBeInTheDocument();
  });

  it("shows the empty state when the desktop's own WSL backend is the only saved environment", async () => {
    setup([
      discovered(primaryEnvironmentId, "This PC"),
      discovered(wslEnvironmentId, "Ubuntu (WSL)"),
    ]);

    await using screen = await render(
      <CloudEnvironmentConnectRows
        primaryEnvironmentId={primaryEnvironmentId}
        savedEnvironments={[saved(wslEnvironmentId, "Ubuntu (WSL)", "local:wsl:Ubuntu")]}
        empty={<p>No environments</p>}
      />,
    );

    await expect.element(screen.getByText("No environments")).toBeInTheDocument();
  });
});
