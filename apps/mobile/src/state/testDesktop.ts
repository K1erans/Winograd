import { useAtomValue } from "@effect/atom-react";
import { createMobileDesktop } from "@t3tools/client-runtime/test-desktop/mobile";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { serverEnvironment } from "./server";
import { environmentSession, useEnvironmentScope } from "./session";

export const desktops = createMobileDesktop(
  connectionAtomRuntime,
  appAtomRegistry,
  environmentSession.preparedConnectionValueAtom,
);

export function useCanUseDesktop(id: EnvironmentId | null) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(id),
    (config) => config?.environment.capabilities.testDesktop === true,
  );

  const allowed = useAtomValue(desktops.command.permissionAtom(id));
  const files = useEnvironmentScope(id, AuthFilesystemReadScope);
  const thread = useEnvironmentScope(id, AuthOrchestrationReadScope);

  return supported && allowed && files && thread;
}
