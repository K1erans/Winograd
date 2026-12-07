import { ThreadId, type DeviceServiceState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { selectedThreadDevicePreview, threadDevicePreviews } from "./threadDevicePreviews.ts";

describe("threadDevicePreviews", () => {
  it("filters sessions by thread and resolves device/host labels", () => {
    const threadId = ThreadId.make("t-1");

    const hostDefaults = { platforms: [], hubInstalled: false, agentDeviceInstalled: false };
    const deviceDefaults = { booted: false, physical: false };

    const state: DeviceServiceState = {
      hosts: [
        { ...hostDefaults, id: "h1", label: "Mac mini", kind: "simlock" },
        { ...hostDefaults, id: "h2", label: "Local", kind: "local" },
      ],
      hostStatus: "ready",
      hostStatuses: {},
      devices: [
        {
          ...deviceDefaults,
          hostId: "h1",
          id: "sim-1",
          name: "iPhone 16 Pro",
          version: "iOS 18.2",
          platform: "ios",
        },
        {
          ...deviceDefaults,
          hostId: "h2",
          id: "emu-1",
          name: "Pixel 9",
          version: "API 35",
          platform: "android",
        },
      ],
      sessions: [
        { hostId: "h1", deviceId: "sim-1", platform: "ios", threadId, openedAt: "" },
        { hostId: "h2", deviceId: "emu-1", platform: "android", threadId, openedAt: "" },
        {
          hostId: "h2",
          deviceId: "emu-2",
          platform: "android",
          threadId: ThreadId.make("t-2"),
          openedAt: "",
        },
      ],
      onboardingCompleted: false,
      agentAccessEnabled: false,
      hubBasePath: "",
      revision: 0,
    };

    const previews = threadDevicePreviews(state, threadId);
    expect(previews).toHaveLength(2);
    expect(previews[0]?.name).toBe("iPhone 16 Pro");
    expect(previews[0]?.serveSimOnly).toBe(true);
    expect(previews[0]?.description).toBe("iOS 18.2 · Mac mini");
    expect(selectedThreadDevicePreview(previews, previews[1]!.key)?.name).toBe("Pixel 9");
    expect(selectedThreadDevicePreview(previews, "missing")?.name).toBe("iPhone 16 Pro");
    expect(selectedThreadDevicePreview([], null)).toBeNull();
  });
});
