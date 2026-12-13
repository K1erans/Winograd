import { expect, it } from "vite-plus/test";
import { desktopFrames } from "./protocol.ts";

it("splits guest packets on protocol boundaries and rejects oversized payloads before allocation", () => {
  const packets: Uint8Array[] = [];
  const receive = desktopFrames((frame) => packets.push(frame));
  receive(Buffer.from([1, 0, 0]));
  receive(Buffer.from([0, 2, 10]));
  receive(Buffer.from([11, 2, 0, 0, 0, 2, 12, 13]));
  expect(packets.map((frame) => Array.from(frame))).toEqual([
    [1, 10, 11],
    [2, 12, 13],
  ]);
  expect(() => receive(Buffer.from([1, 255, 255, 255, 255]))).toThrow();
});
