// @effect-diagnostics globalTimers:off -- A browser decoder can accept data without ever producing a frame.
import { DesktopMedia, type DesktopVideoMessage } from "@t3tools/contracts/desktop-media";
import { avcCodecString, scanAccessUnit } from "../device/avc.ts";

const av1Codec = "av01.0.09M.08";

export async function supportsDesktopAV1() {
  try {
    return (
      (
        await VideoDecoder.isConfigSupported({
          codec: av1Codec,
          optimizeForLatency: true,
        })
      ).supported === true
    );
  } catch {
    return false;
  }
}

export function createDesktopDecoder(
  canvas: HTMLCanvasElement,
  send: (message: DesktopVideoMessage) => void,
  painted: () => void,
) {
  const context = canvas.getContext("2d", { alpha: false });
  let closed = false;
  let enabled = false;
  let av1 = false;
  let decoder: VideoDecoder | undefined;
  let codec: string | undefined;
  let active = true;

  const pending = new Map<
    number,
    { width: number; height: number; deliveryMs: number | undefined }
  >();

  let probe: number | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;

  function paint(image: VideoFrame | ImageBitmap, width: number, height: number, reduced = false) {
    if (canvas.width !== width) canvas.width = width;

    if (canvas.height !== height) canvas.height = height;

    if (reduced) context?.drawImage(image, 0, 0, width, height);
    else context?.drawImage(image, 0, 0);
    painted();
  }

  async function jpeg(data: ArrayBuffer) {
    const request = ++revision;

    try {
      const image = await createImageBitmap(
        new Blob([new Uint8Array(data, 1)], { type: "image/jpeg" }),
      );

      try {
        if (!closed && request === revision) paint(image, image.width, image.height);
      } finally {
        image.close();
      }
    } catch {
      // A malformed JPEG is independent of the next picture.
    } finally {
      if (!closed) send({ type: "ack" });
    }
  }

  function reset() {
    clearTimeout(deadline);

    if (decoder && decoder.state !== "closed") decoder.close();
    decoder = undefined;
    codec = undefined;
    probe = undefined;
    pending.clear();
  }

  function fallback() {
    if (!enabled || closed) return;
    enabled = av1;
    av1 = false;
    reset();
    send({ type: "video", codec: enabled ? "h264" : "jpeg" });
  }

  function open() {
    const current = new VideoDecoder({
      output(frame) {
        try {
          if (current !== decoder || closed) return;
          const size = pending.get(frame.timestamp);

          if (!size) return fallback();

          const reduced =
            frame.displayWidth === Math.ceil(size.width / 4) * 2 &&
            frame.displayHeight === Math.ceil(size.height / 4) * 2;

          if (
            !reduced &&
            (Math.abs(size.width - frame.displayWidth) > 1 ||
              Math.abs(size.height - frame.displayHeight) > 1)
          )
            return fallback();
          pending.delete(frame.timestamp);
          paint(frame, size.width, size.height, reduced);
          send(
            size.deliveryMs === undefined
              ? frame.timestamp
              : {
                  type: "ack",
                  frame: frame.timestamp,
                  deliveryMs: Math.round(size.deliveryMs * 10) / 10,
                },
          );
          clearTimeout(deadline);

          if (pending.size) deadline = setTimeout(fallback, 2000);
        } catch {
          fallback();
        } finally {
          frame.close();
        }
      },
      error() {
        if (current === decoder) fallback();
      },
    });

    return current;
  }

  function receive(data: ArrayBuffer) {
    if (closed || !active || data.byteLength < 2) return;
    const header = new DataView(data);
    const tag = header.getUint8(0);

    if (tag === DesktopMedia.jpeg) {
      if (decoder) reset();
      void jpeg(data);

      return;
    }

    if (!enabled) return;

    const deliveryMs = probe === undefined ? undefined : performance.now() - probe;
    probe = undefined;

    if (tag === DesktopMedia.avc) av1 = false;
    else if (!av1 || (tag !== DesktopMedia.av1Key && tag !== DesktopMedia.av1Delta)) return;
    revision++;

    try {
      const bytes = new Uint8Array(data, DesktopMedia.videoHeader);

      const { isKey, sps } = av1
        ? { isKey: tag === DesktopMedia.av1Key, sps: null }
        : scanAccessUnit(bytes);

      const next = av1 ? av1Codec : sps && avcCodecString(sps);

      if (isKey && next && codec !== next) {
        decoder ??= open();
        // Desktop captures use JPEG's full range. Browsers otherwise assume limited-range HD video.
        decoder.configure({
          codec: next,
          optimizeForLatency: true,
          colorSpace: {
            fullRange: true,
            matrix: "smpte170m",
            primaries: "bt709",
            transfer: "bt709",
          },
        });
        codec = next;
      }

      if (!decoder || decoder.state !== "configured") return fallback();

      const id = header.getUint32(1);
      const width = header.getUint16(5);
      const height = header.getUint16(7);

      if (!width || !height || width * height > 16777216 || pending.size >= 16 || pending.has(id))
        return fallback();

      if (!pending.size) deadline = setTimeout(fallback, 2000);
      pending.set(id, { width, height, deliveryMs });
      decoder.decode(
        new EncodedVideoChunk({
          type: isKey ? "key" : "delta",
          timestamp: id,
          data: bytes,
        }),
      );
    } catch {
      fallback();
    }
  }

  return {
    receive,
    probe() {
      if (active && enabled && !closed) probe = performance.now();
    },
    visible(visible: boolean) {
      active = visible;

      if (!active) {
        revision++;
        reset();
      }
    },
    negotiate(preferAV1: boolean) {
      if (!("VideoDecoder" in globalThis) || !("EncodedVideoChunk" in globalThis)) return;
      enabled = true;
      av1 = preferAV1;
      send({ type: "video", codec: av1 ? "av1" : "h264" });
    },
    close() {
      closed = true;
      reset();
    },
  };
}
