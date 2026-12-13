import { expect, it } from "vite-plus/test";
import { encoderArgs } from "./DesktopEncoder.ts";

const av1 = {
  codec: "av1_nvenc",
  flags: [],
  renderNode: "/dev/dri/renderD129",
  hardwareDecode: true,
};

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

it("declares the measured input rate and lets -b:v bind for AV1 NVENC without -cq", () => {
  // Rate control spends bitrate / fps per frame, and -cq on NVENC VBR overrides -b:v.
  for (const fps of [15, 60]) {
    const args = encoderArgs(av1, 1500, fps, false);
    expect(after(args, "-r")).toBe(String(fps));
    expect(after(args, "-b:v")).toBe("1500k");
    expect(args).not.toContain("-cq");
  }
});
