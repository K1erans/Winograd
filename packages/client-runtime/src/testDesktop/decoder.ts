// oxlint-disable effecttsgo/global-timers -- A browser decoder can accept data without ever producing a frame.
import { DesktopMedia, type DesktopVideoMessage } from "@t3tools/contracts/desktop-media";
import { avcCodecString, scanAccessUnit } from "../device/avc.ts";

const av1Codec = "av01.0.09M.08";

// Errors on fresh keyframes before the codec is given up for the next one down.
const keyframeFailures = 2;

// A decoder that decodes keyframes but fails the deltas after them would otherwise cost the
// host an encoder restart per error, forever.
const recoveryLimit = 4;
const recoveryWindowMs = 10000;

// Against a server that predates stats (and the decode-rate cap), acknowledgements wait for
// decoded pictures past this many undecoded chunks, so its window holds back capture until the
// decoder catches up. A current server paces from the ping's decode time and would read a held
// acknowledgement as link delay.
const backlogDepth = 6;

// Only a server that ignores the window fills this.
const backlogLimit = 64;

// A server that predates keyframe requests ignores them; the codec is given up after this.
const keyframeWaitMs = 2000;
const outputWaitMs = 2000;

// Software AV1 falls behind on phones and old laptops, where H.264 is decoded in hardware.
export async function supportsDesktopAV1() {
  const supported = async (config: VideoDecoderConfig) => {
    try {
      return (await VideoDecoder.isConfigSupported(config)).supported === true;
    } catch {
      return false;
    }
  };

  const powerEfficient = async () => {
    try {
      return (
        await navigator.mediaCapabilities.decodingInfo({
          type: "file",
          video: {
            contentType: `video/mp4; codecs="${av1Codec}"`,
            width: 1920,
            height: 1080,
            bitrate: 3_000_000,
            framerate: 60,
          },
        })
      ).powerEfficient;
    } catch {
      return false;
    }
  };

  const config = { codec: av1Codec, optimizeForLatency: true };

  const [decodes, efficient, hardware] = await Promise.all([
    supported(config),
    powerEfficient(),
    supported({ ...config, hardwareAcceleration: "prefer-hardware" }),
  ]);

  return decodes && (efficient || hardware);
}

// A decoded picture on its way to the canvas. receivedAt is on the shared wall clock
// (timeOrigin + now) so a worker's receipt time reads the same on the main thread.
export interface DesktopPicture {
  readonly image: VideoFrame | ImageBitmap;
  readonly width: number;
  readonly height: number;
  readonly reduced: boolean;
  readonly receivedAt: number;
  readonly decodeMs?: number;
}

const now = () => performance.timeOrigin + performance.now();

// Owns no DOM, so it runs in the stream worker or, as the fallback, on the main thread.
export function createDesktopDecoder(
  send: (message: DesktopVideoMessage) => void,
  present: (picture: DesktopPicture) => void,
) {
  let closed = false;
  let enabled = false;
  let av1 = false;
  let decoder: VideoDecoder | undefined;
  let codec: string | undefined;
  let active = true;
  // Deltas are dropped from a decoder error until the requested keyframe arrives.
  let awaitingKey = false;
  let keyframeWait: ReturnType<typeof setTimeout> | undefined;
  // A keyframe went to the decoder and nothing came out yet.
  let fresh = false;
  let failures = 0;
  let recoveries: number[] = [];
  // Whether to withhold acknowledgements while the decoder is behind; off until a pong
  // shows a server that predates stats.
  let holding = false;
  // Acknowledgements withheld while the decoder is behind, oldest first.
  const held: DesktopVideoMessage[] = [];

  const pending = new Map<
    number,
    { width: number; height: number; receivedAt: number; decodeAt: number }
  >();

  let probe: number | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let jpegBusy = false;

  // A still carries the video header and the size to paint it at.
  let jpegNext:
    | {
        data: ArrayBuffer;
        receivedAt: number;
        revision: number;
        still?: { width: number; height: number };
      }
    | undefined;

  // At most one JPEG decodes at a time; a newer one waiting replaces an older one.
  async function jpeg() {
    if (jpegBusy) return;
    jpegBusy = true;

    // close() drops the waiting JPEG.
    while (jpegNext) {
      const { data, receivedAt, revision: request, still } = jpegNext;
      jpegNext = undefined;

      try {
        const image = await createImageBitmap(
          new Blob([new Uint8Array(data, still ? DesktopMedia.videoHeader : 1)], {
            type: "image/jpeg",
          }),
        );

        // Newer video or a hidden page drops it; a newer JPEG waits its turn in jpegNext.
        if (closed || request !== revision) image.close();
        else
          present({
            image,
            width: still?.width ?? image.width,
            height: still?.height ?? image.height,
            reduced: !!still,
            receivedAt,
          });
      } catch {
        // A malformed JPEG is independent of the next picture.
      }
    }

    jpegBusy = false;
  }

  function reset() {
    clearTimeout(deadline);
    clearTimeout(keyframeWait);
    deadline = keyframeWait = undefined;
    awaitingKey = false;

    if (decoder && decoder.state !== "closed") decoder.close();
    decoder = undefined;
    codec = undefined;
    probe = undefined;
    pending.clear();
    release(held.length);
  }

  function release(count: number) {
    for (const message of held.splice(0, count)) if (!closed) send(message);
  }

  function fallback() {
    if (!enabled || closed) return;
    enabled = av1;
    av1 = false;
    fresh = false;
    failures = 0;
    recoveries = [];
    reset();
    send({ type: "video", codec: enabled ? "h264" : "jpeg" });
  }

  // One decoder hiccup costs a keyframe, not the codec.
  function recover() {
    if (!enabled || closed) return;
    const time = now();
    recoveries = [...recoveries.filter((at) => time - at < recoveryWindowMs), time];

    if ((fresh && ++failures >= keyframeFailures) || recoveries.length >= recoveryLimit)
      return fallback();
    reset();
    awaitingKey = true;
    send({ type: "keyframe" });
    keyframeWait = setTimeout(fallback, keyframeWaitMs);
  }

  function open() {
    const current = new VideoDecoder({
      output(frame) {
        const size = current === decoder && !closed ? pending.get(frame.timestamp) : undefined;

        const reduced =
          size !== undefined &&
          frame.displayWidth === Math.ceil(size.width / 4) * 2 &&
          frame.displayHeight === Math.ceil(size.height / 4) * 2;

        if (
          !size ||
          (!reduced &&
            (Math.abs(size.width - frame.displayWidth) > 1 ||
              Math.abs(size.height - frame.displayHeight) > 1))
        ) {
          frame.close();

          if (current === decoder) recover();

          return;
        }

        pending.delete(frame.timestamp);
        const decodeMs = now() - size.decodeAt;
        fresh = false;
        failures = 0;
        release(1);
        clearTimeout(deadline);
        deadline = pending.size ? setTimeout(recover, outputWaitMs) : undefined;
        present({
          image: frame,
          width: size.width,
          height: size.height,
          reduced,
          receivedAt: size.receivedAt,
          decodeMs,
        });
      },
      error() {
        if (current === decoder) recover();
      },
    });

    return current;
  }

  function decode(data: ArrayBuffer, tag: number, receivedAt: number) {
    if (tag === DesktopMedia.avc) av1 = false;
    else if (!av1 || (tag !== DesktopMedia.av1Key && tag !== DesktopMedia.av1Delta)) return;
    const bytes = new Uint8Array(data, DesktopMedia.videoHeader);

    if (!bytes.length) return;
    revision++;

    const { isKey, sps } = av1
      ? { isKey: tag === DesktopMedia.av1Key, sps: null }
      : scanAccessUnit(bytes);

    if (isKey) {
      clearTimeout(keyframeWait);
      keyframeWait = undefined;
      awaitingKey = false;
      fresh = true;
    } else if (awaitingKey) return;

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

    if (!decoder || decoder.state !== "configured") return recover();

    const header = new DataView(data);
    const id = header.getUint32(1);
    const width = header.getUint16(5);
    const height = header.getUint16(7);

    if (
      !width ||
      !height ||
      width * height > 16777216 ||
      pending.size >= backlogLimit ||
      pending.has(id)
    )
      return recover();

    deadline ??= setTimeout(recover, outputWaitMs);
    pending.set(id, { width, height, receivedAt, decodeAt: now() });
    decoder.decode(
      new EncodedVideoChunk({ type: isKey ? "key" : "delta", timestamp: id, data: bytes }),
    );
  }

  function receive(data: ArrayBuffer) {
    if (closed || data.byteLength < 2) return;
    const tag = new DataView(data).getUint8(0);
    const receivedAt = now();

    // Acknowledged on receipt, so decode and paint time never read as a slow link.
    if (tag === DesktopMedia.jpeg) {
      send({ type: "ack" });

      if (!active) return;

      if (decoder) reset();
      jpegNext = { data, receivedAt, revision };
      void jpeg();

      return;
    }

    if (data.byteLength < DesktopMedia.videoHeader) return;
    const id = new DataView(data).getUint32(1);

    // A still screen's sharp capture paints over the video; the decoder keeps its state.
    // Newer video moves the revision on and drops it.
    if (tag === DesktopMedia.still) {
      send(id);
      const header = new DataView(data);
      const width = header.getUint16(5);
      const height = header.getUint16(7);

      if (!active || !enabled || !width || !height || data.byteLength === DesktopMedia.videoHeader)
        return;
      jpegNext = { data, receivedAt, revision, still: { width, height } };
      void jpeg();

      return;
    }

    const deliveryMs = probe === undefined ? undefined : receivedAt - probe;
    probe = undefined;

    const ack: DesktopVideoMessage =
      deliveryMs === undefined
        ? id
        : { type: "ack", frame: id, deliveryMs: Math.round(deliveryMs * 10) / 10 };

    if (!active || !enabled) return send(ack);

    // A reset (recovery, fallback, hidden page) releases every held acknowledgement.
    if (holding && pending.size >= backlogDepth) held.push(ack);
    else send(ack);

    try {
      decode(data, tag, receivedAt);
    } catch {
      recover();
    }
  }

  return {
    receive,
    probe() {
      if (active && enabled && !closed) probe = now();
    },
    visible(visible: boolean) {
      const resumed = visible && !active;
      active = visible;

      if (!active) {
        revision++;
        reset();
      } else if (resumed && enabled && !closed) {
        // No decoder failed, so no downgrade timer: the server restarts its encoder on
        // resume, and deltas wait for the keyframe however long that takes.
        awaitingKey = true;
        send({ type: "keyframe" });
      }
    },
    hold(enabled: boolean) {
      holding = enabled;

      if (!holding) release(held.length);
    },
    negotiate(preferAV1: boolean) {
      if (!("VideoDecoder" in globalThis) || !("EncodedVideoChunk" in globalThis)) return;
      enabled = true;
      av1 = preferAV1;
      send({ type: "video", codec: av1 ? "av1" : "h264", stills: true });
    },
    close() {
      closed = true;
      jpegNext = undefined;
      reset();
    },
  };
}
