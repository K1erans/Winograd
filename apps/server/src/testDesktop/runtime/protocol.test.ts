import { expect, it } from "vite-plus/test";
import { capturePath } from "../DeviceDisplay.ts";
import { capturePathTag, desktopFrames } from "./protocol.ts";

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

it("accepts capture-path notes, ignores empty or malformed ones and still rejects unknown tags", () => {
  const packets: Uint8Array[] = [];
  const receive = desktopFrames((frame) => packets.push(frame));
  receive(Buffer.from([capturePathTag, 0, 0, 0, 0]));
  receive(Buffer.from([capturePathTag, 0, 0, 0, 4, ...Buffer.from("grim")]));
  expect(packets.map((frame) => Array.from(frame))).toEqual([
    [capturePathTag, ...Buffer.from("grim")],
  ]);
  expect(() => receive(Buffer.from([1, 0, 0, 0, 0]))).toThrow();
  expect(() => receive(Buffer.from([capturePathTag + 1, 0, 0, 0, 1, 0]))).toThrow();

  const note = (text: string | Buffer) =>
    Buffer.concat([Buffer.from([capturePathTag]), Buffer.from(text)]);

  expect(capturePath(note("screencopy"))).toBe("screencopy");
  expect(capturePath(note("a".repeat(32)))).toBe("a".repeat(32));

  for (const malformed of ["", "a".repeat(33), "Grim", "grim\n"])
    expect(capturePath(note(malformed))).toBeUndefined();
  // ASCII decoding would strip the high bit and turn 0xe7 into "g".
  expect(capturePath(note(Buffer.from([0xe7, 0x72, 0x69, 0x6d])))).toBeUndefined();
});
