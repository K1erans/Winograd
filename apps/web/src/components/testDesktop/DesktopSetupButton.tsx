import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { Bot } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";

function setupPrompt(device: boolean, os: ExecutionEnvironmentPlatformOs) {
  const deviceTools = {
    darwin:
      "Check Python 3 with Tk, pynput and PyObjC (Quartz, Cocoa and ApplicationServices). Verify imports with python3 -I and check FFmpeg for AVFoundation.",
    windows:
      "Check Python 3 with Tk and pynput. Verify imports with python -I and check FFmpeg for ddagrab.",
    linux:
      "Check Wayland, systemd-logind, Python 3 with PyGObject and GTK 4. On Hyprland check gtk4-layer-shell, grim and wtype. Otherwise check libportal introspection, Remote Desktop and ScreenCast portals and GStreamer with PipeWire, base and good plugins.",
    unknown: "Identify the OS and verify that Device Desktop supports it.",
  };

  const virtualTools =
    os === "linux"
      ? "Check rootless Podman and access to KVM."
      : "Check the default rootless Podman machine and whether it exposes KVM. If needed, check host QEMU and hardware acceleration.";

  return [
    `Help me prepare this computer for Winograd ${device ? "Device Desktop" : "Virtual Desktop"}. Check the tools available to the account and session that run Winograd.`,
    device
      ? deviceTools[os]
      : virtualTools + " Leave guest downloads and desktop creation to me in Winograd.",
    "Explain what is missing and ask before installing anything or changing settings. Verify the tools afterward. Leave permissions, pairing and restarts to me. Do not access the screen, read client codes or change my project. Tell me what to do next in Winograd.",
  ].join("\n\n");
}

export function DesktopSetupButton({
  environmentId,
  device,
}: {
  environmentId: EnvironmentId;
  device: boolean;
}) {
  const gt = useGT();
  const os = useEnvironment(environmentId)?.serverConfig?.environment.platform.os;
  const [opening, setOpening] = useState(false);
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openDraft = useNewThreadHandler();

  if (!os || !allowed || !scratchWorkspaceRootFor(environmentId)) return null;

  const prepare = async () => {
    setOpening(true);
    const project = await openScratchProject(environmentId);

    if (project) {
      await openDraft(scopeProjectRef(environmentId, project.id), {
        prompt: setupPrompt(device, os),
        pinEnvironment: true,
        envMode: "local",
      }).catch(() =>
        toastManager.add({ type: "error", title: gt`Winograd could not open a new thread.` }),
      );
    }

    setOpening(false);
  };

  return (
    <Button size="compact" variant="outline" disabled={opening} onClick={() => void prepare()}>
      <Bot />
      <T>Set up with agent</T>
    </Button>
  );
}
