import { render } from "../../../test/render";
import {
  DEFAULT_SERVER_SETTINGS,
  type OtlpEndpointCheckInput,
  type ServerObservability,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

interface FakeServerConfig {
  environment: { capabilities: { otlpEndpointCheck?: boolean } };
  observability?: ServerObservability;
}

interface OtlpEndpointCheckCall {
  readonly environmentId: string;
  readonly input: OtlpEndpointCheckInput;
}

// SAFETY: every test assigns `observability` before rendering, and the config only widens optional fields.
const { state, updateSettings, checkOtlpEndpoint, checkOtlpEndpointCommand } = vi.hoisted(() => ({
  state: {
    observability: {} as typeof DEFAULT_SERVER_SETTINGS.observability,
    serverConfig: { environment: { capabilities: {} } } as FakeServerConfig,
  },
  updateSettings: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  checkOtlpEndpoint: vi.fn(async (_request: OtlpEndpointCheckCall) => ({
    _tag: "Success" as const,
    value: { _tag: "Accepted" as const, latencyMs: 12 },
  })),
  checkOtlpEndpointCommand: { permissionAtom: () => null },
}));

// SAFETY: the settings only read boolean atoms through this hook.
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => true) as never,
}));

type MockedCommand = string | typeof checkOtlpEndpointCommand;

// SAFETY: each fake returns the settled result shape the settings read from that command.
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: MockedCommand) =>
    command === "updateSettings"
      ? updateSettings
      : command === checkOtlpEndpointCommand
        ? checkOtlpEndpoint
        : vi.fn()) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    // SAFETY: these stand-ins only reach the mocked useAtomCommand above, which keys on them.
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: "updateSettings",
      checkOtlpEndpoint: checkOtlpEndpointCommand,
    } as never,
  };
});

// SAFETY: the settings read only the scope kind and these environment fields.
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "environment" },
    environment: {
      environmentId: "env",
      label: "MAC1",
      serverConfig: state.serverConfig,
    },
  })) as never,
}));

// SAFETY: `state` holds the observability settings the selectors read.
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (<T,>(select: (settings: typeof state) => T) => select(state)) as never,
}));

import { StatBlock } from "./DiagnosticsSettings";

it("names diagnostics stat details buttons in the selected language", async () => {
  await using _screen = await render(
    <StatBlock label="Arbeitsspeicher" value="1 GB" tooltip="Gesamter Arbeitsspeicher" />,
    { locale: "de" },
  );

  await expect
    .element(page.getByRole("button", { name: /Arbeitsspeicher/ }))
    .toHaveAccessibleName("Details zu Arbeitsspeicher");
});
