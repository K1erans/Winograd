// @effect-diagnostics globalTimers:off -- Pace the final JPEG even when capture goes idle.
import { DesktopMedia, type DesktopCodec } from "@t3tools/contracts/desktop-media";
import { encoderFactories, type Encoder, type EncoderFactory } from "./DesktopEncoder.ts";

const probe = Uint8Array.of(DesktopMedia.probe);

// Keep the encoder and its reference frames synchronized. Only unencoded
// captures may be skipped. A slow spectator has an independent window.
export class DesktopVideo {
  private readonly now: () => number;
  private readonly send: (payload: Uint8Array) => void;
  private readonly factories: (av1: boolean) => EncoderFactory[];
  private av1 = false;
  private codecs: EncoderFactory[] | undefined;
  private encoder: Encoder | undefined;
  private preparing: Encoder | undefined;
  private encoding = 0;
  private bitrate = 3000;
  private target = this.bitrate;
  private size = 0;
  private last: Uint8Array | undefined;
  private pending: Uint8Array | undefined;
  private jpegOutstanding = false;
  private jpegAt = 0;
  private jpegTimer: ReturnType<typeof setTimeout> | undefined;
  private sequence = 0;
  private readonly outstanding = new Map<number, { time: number; bytes: number }>();
  private bytes = 0;
  private window = 6;
  private warming = 0;
  private interval = 0;
  private received = 0;
  private frames = 0;
  private delayed = 0;
  private queuedAt = 0;
  private queuedBytes = 0;
  private sampledBytes = 0;
  private deliveryMs = 0;
  private shortest = Infinity;
  private delay = 0;
  private stable = 0;

  constructor(
    send: (payload: Uint8Array) => void,
    now: () => number,
    factories = encoderFactories,
  ) {
    this.send = send;
    this.now = now;
    this.factories = factories;
  }

  negotiate(codec: DesktopCodec) {
    if (codec === "jpeg") {
      if (!this.codecs?.length) return;
      this.codecs = [];
    } else {
      // One offer per socket, with only downward renegotiation after a decode failure.
      if (this.codecs && (!this.av1 || codec === "av1" || !this.codecs.length)) return;
      this.av1 = codec === "av1";
      this.codecs = this.factories(this.av1);
    }

    this.reset();

    if (this.last) this.offer(this.last);
  }

  private stopEncoder() {
    this.preparing?.close();
    this.preparing = undefined;
    this.encoder?.close();
    this.encoder = undefined;
    this.encoding = 0;
  }

  private reset() {
    this.stopEncoder();
    clearTimeout(this.jpegTimer);
    this.jpegTimer = undefined;
    this.jpegAt = 0;
    this.outstanding.clear();
    this.bytes = 0;
    this.interval = 0;
    this.stable = 0;
    this.pending = undefined;
  }

  pause() {
    this.reset();
    this.last = undefined;
    this.jpegOutstanding = false;
  }

  offer(frame: Uint8Array) {
    this.last = this.pending = frame;
    this.drain();
  }

  private drain() {
    const frame = this.pending;

    if (!frame) return;
    const start = this.codecs?.[0];

    if (!start) {
      if (this.jpegOutstanding || this.jpegTimer) return;
      const now = this.now();
      const delay = this.jpegAt - now;

      if (delay > 1) {
        this.jpegTimer = setTimeout(() => {
          this.jpegTimer = undefined;
          this.drain();
        }, Math.ceil(delay));

        return;
      }

      // A large desktop can otherwise use over 200 Mbps without WebCodecs.
      // Allow a short burst for clicks and pace sustained JPEG at 24 Mbps.
      this.jpegAt = Math.max(this.jpegAt, now - 150) + frame.byteLength / 3000;
      this.pending = undefined;
      this.jpegOutstanding = true;
      this.send(frame);

      return;
    }

    if (
      this.encoding >= 2 ||
      this.outstanding.size + this.encoding >= this.window ||
      this.bytes >= 1024 * 1024
    )
      return;
    this.pending = undefined;

    const jpeg = frame.subarray(1);
    const size = jpegSize(jpeg);

    if (!size) {
      this.negotiate("jpeg");

      return;
    }

    if (this.size !== size || (!this.preparing && this.bitrate !== this.target)) {
      this.stopEncoder();
      this.size = size;
      this.bitrate = this.target;
    }

    if (!this.encoder) {
      this.skipStartupFeedback();
      this.encoder = start(
        this.bitrate,
        (data, tag) => this.encoded(data, tag),
        () => this.failed(),
      );
    }

    this.encoding++;
    this.encoder.write(jpeg);
  }

  private skipStartupFeedback() {
    // A keyframe can occupy the whole link. Skip it and the pictures
    // queued immediately behind it when estimating capacity.
    this.warming = this.outstanding.size + this.window;
    this.interval = 0;
  }

  private failed() {
    this.stopEncoder();
    this.codecs?.shift();

    if (!this.codecs?.length) this.reset();

    if (this.last) this.offer(this.last);
  }

  private prewarm(start: EncoderFactory, jpeg: Uint8Array) {
    const bitrate = this.target;

    const next = start(
      bitrate,
      (data, tag) => {
        if (this.preparing !== next) return this.encoded(data, tag);

        // Keep the old stream moving until the replacement is ready. Discard
        // its warm-up picture and encode the freshest capture as a keyframe.
        this.preparing = undefined;

        if (this.encoding) this.pending = this.last;
        this.stopEncoder();
        this.encoder = next;
        this.bitrate = bitrate;
        this.skipStartupFeedback();
        this.drain();
      },
      () => {
        // A failed warm-up falls back to a normal restart on the next capture.
        if (this.preparing === next) this.preparing = undefined;
        else this.failed();
      },
      true,
    );

    this.preparing = next;
    next.write(jpeg);
  }

  private encoded(data: Buffer, tag: number = DesktopMedia.avc) {
    this.encoding--;
    const id = (this.sequence = (this.sequence + 1) >>> 0);
    const packet = Buffer.allocUnsafe(DesktopMedia.videoHeader + data.length);
    packet[0] = tag;
    packet.writeUInt32BE(id, 1);
    packet.writeUInt32BE(this.size, 5);
    data.copy(packet, DesktopMedia.videoHeader);
    this.outstanding.set(id, { time: this.now(), bytes: packet.length });
    this.bytes += packet.length;

    // A steady slow link can have almost no jitter. Time the arrival of
    // actual video bytes before stepping back up, without sending test data.
    if (this.bitrate < (this.encoder?.maxBitrate ?? 3000) && id % 8 === 0) this.send(probe);
    this.send(packet);
    this.drain();
  }

  acknowledge(id?: number, deliveryMs?: number) {
    if (id === undefined) {
      this.jpegOutstanding = false;
    } else {
      const packet = this.outstanding.get(id);

      if (!packet) return;
      this.outstanding.delete(id);
      this.bytes -= packet.bytes;
      const now = this.now();

      if (this.warming) this.warming--;
      else if (!this.preparing)
        this.feedback(now, Math.max(0, now - packet.time), packet.bytes, deliveryMs);
    }

    this.drain();
  }

  private feedback(now: number, delay: number, bytes: number, deliveryMs?: number) {
    if (!this.interval || now - this.interval > 3000) {
      this.interval = now;
      this.received = this.frames = this.delayed = this.delay = 0;
      this.shortest = Infinity;
      this.queuedAt = 0;
      this.sampledBytes = this.deliveryMs = 0;
    }

    this.shortest = Math.min(this.shortest, delay);
    this.delay += delay;
    this.received += bytes;
    this.frames++;

    if (deliveryMs !== undefined && deliveryMs >= 0 && deliveryMs <= delay + 1) {
      this.sampledBytes += bytes;
      this.deliveryMs += Math.max(0.5, deliveryMs);
    }

    if (this.pending && this.encoding < 2) {
      this.delayed++;

      if (this.queuedAt) this.queuedBytes += bytes;
      else {
        this.queuedAt = now;
        this.queuedBytes = 0;
      }
    } else this.queuedAt = 0;
    const duration = now - this.interval;

    // A sustained queue and rising delay signal a sudden bandwidth drop.
    // Waiting for a full steady-state sample can cost another second of frames.
    const backlog = this.queuedAt ? now - this.queuedAt : 0;
    const fallingBehind = backlog >= 160 && delay > this.shortest + 30;

    if ((duration < 850 && !fallingBehind) || this.frames < 6) return;

    const average = this.delay / this.frames;
    const needed = Math.max(6, Math.min(12, Math.ceil(this.shortest * 0.06) + 2));
    const ceiling = this.encoder?.maxBitrate ?? 3000;
    const bitrate = Math.min(this.bitrate, ceiling);
    const delivered = (this.received * 8) / duration;
    const capacity = (this.sampledBytes * 8) / Math.max(1, this.deliveryMs);

    const congested =
      fallingBehind ||
      (this.delayed >= this.frames / 4 &&
        (average > this.shortest + 22 ||
          average > 185 ||
          (needed <= this.window && (this.frames * 1000) / duration < 48)));

    if (!congested) this.window = needed;

    // A bitrate change requires a new keyframe. Avoid repeatedly sending
    // large keyframes on a link that's just keeping up with a lower rate.
    if (congested) {
      // The link may have slowed partway through the sample. Measure the
      // sustained backlog separately so we can drop resolution in one step.
      const rate = backlog > 150 ? (this.queuedBytes * 8) / backlog : delivered;

      this.target = Math.max(400, Math.round(Math.min(bitrate * 0.7, rate * 0.52)));
      this.stable = 0;
    } else if (
      bitrate < ceiling &&
      capacity > Math.min(ceiling * 1.8, bitrate * 3.5) &&
      this.delayed < this.frames / 10 &&
      average < this.shortest + 6
    ) {
      this.stable++;

      if (this.stable >= 4) {
        this.target = Math.min(ceiling, Math.round(capacity * 0.6));
        this.stable = 0;
      }
    } else this.stable = 0;

    this.interval = 0;

    if (this.bitrate !== this.target && this.encoder?.canPrewarm && this.codecs?.[0] && this.last) {
      this.prewarm(this.codecs[0], this.last.subarray(1));
    }
  }
}

// FFmpeg keeps the output dimensions of its first picture. Reopen on a
// resolution change so the canvas and the input coordinate system stay aligned.
function jpegSize(jpeg: Uint8Array) {
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);

  if (jpeg.length < 4 || view.getUint16(0) !== 0xffd8) return 0;

  for (let i = 2; i + 9 < jpeg.length && jpeg[i] === 255;) {
    const marker = jpeg[i + 1];

    if (marker === 0xc0 || marker === 0xc2) {
      const height = view.getUint16(i + 5);
      const width = view.getUint16(i + 7);

      return width && height && width <= 16384 && height <= 16384 && width * height <= 16777216
        ? width * 65536 + height
        : 0;
    }

    const length = view.getUint16(i + 2);

    if (length < 2 || marker === 0xda) return 0;
    i += length + 2;
  }

  return 0;
}
