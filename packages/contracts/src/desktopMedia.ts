// JPEG and mono PCM keep their original one-byte prefix. Negotiated video adds
// a uint32 frame number and the original uint16 width and height, big endian.
// Pictures can be full or half size with each dimension rounded up to even.
// AVC includes NAL types. AV1 low-overhead temporal units use separate tags.
export const DesktopMedia = {
  jpeg: 1,
  pcm: 2,
  avc: 3,
  av1Key: 4,
  av1Delta: 5,
  // A one-byte marker immediately before a sampled video message.
  probe: 6,
  // A still screen's own capture, sharper than its encoded copy: the video header
  // (sequence shared with video), then the JPEG. Sent only to viewers that offered stills.
  still: 7,
  videoHeader: 9,
} as const;

export type DesktopCodec = "av1" | "h264" | "jpeg";

// A bare frame number acknowledges a received picture, on receipt (older viewers:
// after paint). Only sampled frames need a delivery time. A keyframe request asks
// for a fresh keyframe on the same codec; older servers ignore it. Stills are acknowledged too.
export type DesktopVideoMessage =
  | number
  | { type: "video"; codec: DesktopCodec; stills?: true }
  | { type: "ack"; frame?: number; deliveryMs?: number | undefined }
  | { type: "keyframe" };

// Decode and paint times are the viewer's averages since its previous ping.
export interface DesktopPing {
  readonly type: "ping";
  readonly time: number;
  readonly decodeMs?: number | undefined;
  readonly paintMs?: number | undefined;
}

// Measured since the viewer's previous ping.
export interface DesktopServerStats {
  readonly captureFps: number;
  readonly encodeFps: number;
  readonly bitrateKbps: number;
  readonly window: number;
  readonly reduced: boolean;
  readonly capturePath: string | null;
  // Mean time from a capture being offered to its packet being sent.
  readonly queueMs: number;
}

export interface DesktopPong {
  readonly type: "pong";
  readonly time: number;
  readonly stats?: DesktopServerStats | undefined;
}
