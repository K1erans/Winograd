import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import * as microphone from "../../speech/requestMicrophone";
import { MicrophoneTest } from "./MicrophoneTest";

vi.mock(import("../../speech/requestMicrophone"), { spy: true });

describe("MicrophoneTest", () => {
  it("returns to idle with the error when the microphone disconnects mid-recording", async () => {
    const source = new AudioContext();
    const stream = source.createMediaStreamDestination().stream;
    using _microphone = vi.spyOn(microphone, "requestMicrophone").mockResolvedValue(stream);

    await using screen = await render(
      <MicrophoneTest microphoneId="" onMicrophoneAccess={() => {}} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Record" }));
    await expect.element(screen.getByRole("button", { name: "Stop recording" })).toBeEnabled();
    stream.getAudioTracks()[0]!.dispatchEvent(new Event("ended"));

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The microphone disconnected.");
    await expect.element(screen.getByRole("button", { name: "Record", exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Cancel microphone test" }))
      .toBeVisible();
    await source.close();
  });
});
