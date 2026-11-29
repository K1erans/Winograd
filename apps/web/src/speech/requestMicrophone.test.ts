import { expect, it, vi } from "vite-plus/test";
import { requestMicrophone } from "./requestMicrophone";

// SAFETY: requestMicrophone reads only navigator.mediaDevices.getUserMedia.
const fakeNavigator = (getUserMedia: MediaDevices["getUserMedia"]) =>
  ({ mediaDevices: { getUserMedia } }) as Navigator;

function setup(input: {
  readonly getUserMedia: MediaDevices["getUserMedia"];
  readonly platform?: string;
  readonly restartAudioService?: () => Promise<boolean>;
}) {
  const navigator = vi.spyOn(globalThis, "navigator", "get").mockReturnValue(fakeNavigator(input.getUserMedia));

  vi.stubGlobal("window", {
    desktopBridge: input.restartAudioService
      ? {
          getClientPlatform: () => input.platform ?? "linux",
          restartAudioService: input.restartAudioService,
        }
      : { getClientPlatform: () => input.platform ?? "linux" },
  });

  return {
    [Symbol.dispose]() {
      navigator.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

it.each(["NotFoundError", "NotReadableError"])(
  "reopens the Linux desktop microphone once after %s",
  async (name) => {
    // SAFETY: requestMicrophone only hands the stream back to its caller.
    // SAFETY: requestMicrophone only hands the stream back to its caller.
  const stream = {} as MediaStream;

    const getUserMedia = vi
      .fn<MediaDevices["getUserMedia"]>()
      .mockRejectedValueOnce(new DOMException("Disconnected", name))
      .mockResolvedValue(stream);

    const restartAudioService = vi.fn().mockResolvedValue(true);
    using _env = setup({ getUserMedia, restartAudioService });
    expect(await requestMicrophone("")).toBe(stream);
    expect(getUserMedia.mock.calls).toEqual([[{ audio: true }], [{ audio: true }]]);
    expect(restartAudioService).toHaveBeenCalledOnce();
  },
);

it.each([
  { name: "NotAllowedError", platform: "linux", recovered: true, calls: 1 },
  { name: "OverconstrainedError", platform: "linux", recovered: true, calls: 1 },
  { name: "NotFoundError", platform: "darwin", recovered: true, calls: 1 },
  { name: "NotFoundError", platform: "linux", recovered: false, calls: 1 },
  { name: "NotFoundError", platform: "linux", recovered: undefined, calls: 1 },
  { name: "NotReadableError", platform: "linux", recovered: true, calls: 2 },
])(
  "keeps $name on $platform (recovered: $recovered)",
  async ({ name, platform, recovered, calls }) => {
    const error = new DOMException("Unavailable", name);
    const getUserMedia = vi.fn<MediaDevices["getUserMedia"]>().mockRejectedValue(error);

    using _env = setup(
      recovered === undefined
        ? { getUserMedia, platform }
        : { getUserMedia, platform, restartAudioService: async () => recovered },
    );

    await expect(requestMicrophone("")).rejects.toBe(error);
    expect(getUserMedia).toHaveBeenCalledTimes(calls);
  },
);

it("keeps the system-default fallback across one Linux audio recovery", async () => {
  const missing = new DOMException("Disconnected", "NotFoundError");
  // SAFETY: requestMicrophone only hands the stream back to its caller.
  const stream = {} as MediaStream;

  const getUserMedia = vi
    .fn<MediaDevices["getUserMedia"]>()
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(missing)
    .mockResolvedValueOnce(stream);

  const restartAudioService = vi.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, restartAudioService });
  expect(await requestMicrophone("missing-mic")).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([
    [{ audio: { deviceId: { exact: "missing-mic" } } }],
    [{ audio: true }],
    [{ audio: { deviceId: { exact: "missing-mic" } } }],
    [{ audio: true }],
  ]);
  expect(restartAudioService).toHaveBeenCalledOnce();
});
