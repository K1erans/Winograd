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
  const navigator = vi
    .spyOn(globalThis, "navigator", "get")
    .mockReturnValue(fakeNavigator(input.getUserMedia));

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

it.each(["NotFoundError"])("reopens the Linux desktop microphone once after %s", async (name) => {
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
});
