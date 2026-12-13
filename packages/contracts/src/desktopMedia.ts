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
  videoHeader: 9,
} as const;

export type DesktopCodec = "av1" | "h264" | "jpeg";

// A bare frame number acknowledges a drawn picture. Only sampled frames
// need a delivery time, so most replies fit in a few bytes at 60 fps.
export type DesktopVideoMessage =
  | number
  | { type: "video"; codec: DesktopCodec }
  | { type: "ack"; frame?: number; deliveryMs?: number | undefined };
