// oxlint-disable effecttsgo/global-timers -- Pace the final picture even when capture goes idle.
import {
  DesktopMedia,
  type DesktopCodec,
  type DesktopServerStats,
} from "@t3tools/contracts/desktop-media";
import {
  encoderFactories,
  reduceBelowKbps,
  type Encoder,
  type EncoderFactory,
} from "./DesktopEncoder.ts";

const probe = Uint8Array.of(DesktopMedia.probe);
const floorKbps = 400;

// Until an encoder reports its own.
const defaultCeilingKbps = 3000;

// A screen that stops changing below top quality gets its own capture once, after
// stillMs without a new capture, if the link carries it within stillBudgetMs.
const stillMs = 300;
const stillBudgetMs = 500;

// What one feedback interval (about a second of acknowledgements) observed.
interface Sample {
  readonly duration: number;
  readonly frames: number;
  // Lowest delay among the interval's measured pictures, and among all of them.
  readonly minDelay: number;
  readonly lowest: number;
  // Acknowledgements that arrived while a capture waited for the window.
  readonly delayed: number;
  readonly received: number;
  // Rate of a sustained backlog that ended the interval early, kb/s.
  readonly backlogRate: number | undefined;
  readonly fallingBehind: boolean;
  // Rate at which sampled pictures reached the viewer, kb/s.
  readonly capacity: number;
  // Smoothed delay plus its deviation, ms.
  readonly delay: number;
  readonly fps: number;
  readonly bitrate: number;
  readonly ceiling: number;
}

interface Congestion {
  readonly target: number;
  readonly window: number;
  // Consecutive congested intervals, and consecutive intervals with spare capacity.
  readonly streak: number;
  readonly stable: number;
  // Recent per-interval minimum delays. Their minimum is the delay of an empty queue.
  readonly minima: readonly number[];
}

// Change quality only on bandwidth evidence: a standing queue (the interval's
// shortest delay well above the empty-queue delay) while captures wait for the
// window. Jitter raises the average delay but not the minimum. Delay that only
// varies sizes the window instead.
function decide(state: Congestion, sample: Sample): Congestion {
  const minima = [...state.minima, sample.lowest].slice(-10);
  const base = Math.min(...minima);
  const queue = sample.minDelay - base;

  const standing = queue > Math.max(40, base / 2);
  const congested = sample.fallingBehind || (sample.delayed >= sample.frames / 4 && standing);

  if (congested) {
    // A link-limited interval measures capacity. An app-limited one (little
    // changed on screen) says nothing about it.
    const rate =
      sample.backlogRate ??
      (sample.delayed >= sample.frames / 2 ? (sample.received * 8) / sample.duration : Infinity);

    const streak = state.streak + 1;
    const stepped = Math.max(sample.bitrate * 0.5, Math.min(sample.bitrate * 0.8, rate * 0.85));
    // Half resolution costs sharpness. Only a sustained shortage justifies it.
    const floor = streak >= 3 || sample.bitrate < reduceBelowKbps ? floorKbps : reduceBelowKbps;

    return { ...state, target: Math.max(floor, Math.round(stepped)), streak, stable: 0, minima };
  }

  // A queue inflates the delay, and growing the window then only deepens it.
  // Grow in small steps so the onset of a queue cannot open it wide.
  const needed = Math.ceil((sample.delay * sample.fps) / 1000) + 2;
  const window = standing ? state.window : Math.max(6, Math.min(24, state.window + 2, needed));

  const spare =
    sample.bitrate < sample.ceiling &&
    sample.capacity > Math.min(sample.ceiling * 1.8, sample.bitrate * 3.5) &&
    sample.delayed < sample.frames / 10 &&
    queue < 10;

  const stable = spare ? state.stable + 1 : 0;

  // A bitrate change requires a new keyframe. Avoid repeatedly sending
  // large keyframes on a link that's just keeping up with a lower rate.
  return stable >= 4
    ? {
        target: Math.min(sample.ceiling, Math.round(sample.capacity * 0.6)),
        window,
        streak: 0,
        stable: 0,
        minima,
      }
    : { ...state, window, streak: 0, stable, minima };
}

const fpsOf = (gap: number) =>
  gap ? Math.max(1, Math.min(60, Math.round(1000 / Math.max(1, gap)))) : 60;

// The capture rate, from the gaps between offers. Gaps longer than an idle
// pause mean the screen stopped changing, not that capture slowed down.
class CaptureRate {
  private at = 0;
  private gap = 0;
  // A fast average that catches a burst of motion after slow typing.
  private recent = 0;
  private outsideSince = 0;
  private risingSince = 0;

  // Returns true once the rate has stayed away from the declared one.
  offered(now: number, declared: number) {
    const gap = this.at ? now - this.at : Infinity;
    this.at = now;

    // An idle pause also ends a spell away from the declared rate.
    if (gap > 250) {
      this.outsideSince = this.risingSince = 0;

      return false;
    }

    this.gap = this.gap ? this.gap + (gap - this.gap) / 8 : gap;
    this.recent = this.recent ? this.recent + (gap - this.recent) / 2 : gap;

    // An encoder told a lower rate spends bitrate / declared per picture, so a
    // faster feed overshoots the link: switch up within 150 ms, down only after 2 s.
    if (fpsOf(this.recent) > declared * 1.5) {
      this.risingSince ||= now;

      if (now - this.risingSince >= 150) {
        this.gap = this.recent;

        return true;
      }
    } else this.risingSince = 0;

    if (Math.abs(this.fps - declared) <= declared * 0.2) this.outsideSince = 0;
    else if (!this.outsideSince) this.outsideSince = now;

    return this.outsideSince !== 0 && now - this.outsideSince >= 2000;
  }

  get fps() {
    return fpsOf(this.gap);
  }
}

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
  private keyframePending = false;
  private encoding = 0;
  // Offer time of each picture inside the encoder, oldest first.
  private readonly offeredAt: number[] = [];
  private bitrate = defaultCeilingKbps;
  private fps = 60;
  private readonly rate = new CaptureRate();
  private rateChanged = false;
  private congestion: Congestion = {
    target: this.bitrate,
    window: 6,
    streak: 0,
    stable: 0,
    minima: [],
  };
  private size = 0;
  private last: Uint8Array | undefined;
  private pending: Uint8Array | undefined;
  private pendingAt = 0;
  private jpegOutstanding = false;
  private jpegAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  // The viewer's mean decode time. Feeding pictures faster only queues them there.
  private decodeMs = 0;
  private wroteAt = 0;
  private sequence = 0;
  // Stills hold a window slot but say nothing about congestion.
  private readonly outstanding = new Map<
    number,
    { time: number; bytes: number; still?: boolean }
  >();
  private bytes = 0;
  private warming = 0;
  private interval = 0;
  private received = 0;
  private frames = 0;
  private delayed = 0;
  private queuedAt = 0;
  private queuedBytes = 0;
  private sampledBytes = 0;
  private deliveryMs = 0;
  private minDelay = Infinity;
  private lowest = Infinity;
  private smoothed = 0;
  private deviation = 0;
  private statsAt = 0;
  private sent = 0;
  private queueMs = 0;
  private queued = 0;
  private stills = false;
  private stillTimer: ReturnType<typeof setTimeout> | undefined;
  // The wait has passed; the still goes once the link is idle.
  private stillDue = false;

  constructor(
    send: (payload: Uint8Array) => void,
    now: () => number,
    factories: (av1: boolean) => EncoderFactory[] = encoderFactories,
  ) {
    this.send = send;
    this.now = now;
    this.factories = factories;
    this.statsAt = now();
  }

  negotiate(codec: DesktopCodec, options: { readonly stills?: boolean } = {}) {
    this.stills ||= options.stills === true;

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

    if (this.last) this.replay();
  }

  // The next packet on the current codec is a keyframe from a fresh encoder.
  // A fresh encoder's first packet already is one.
  keyframe() {
    if (!this.encoder || this.keyframePending || !this.last) return;
    this.keyframePending = true;
    this.stopEncoder();
    this.replay();
  }

  timing(decodeMs?: number, _paintMs?: number) {
    // A viewer reporting seconds per picture still gets one each second.
    this.decodeMs =
      decodeMs !== undefined && Number.isFinite(decodeMs) && decodeMs > 0
        ? Math.min(decodeMs, 1000)
        : 0;
  }

  private get ceiling() {
    return this.encoder?.maxBitrate ?? defaultCeilingKbps;
  }

  stats(): Omit<DesktopServerStats, "captureFps" | "capturePath"> {
    const now = this.now();
    const ceiling = this.ceiling;
    const codec = !!this.codecs?.length;

    const stats = {
      encodeFps: Math.round((this.sent * 10000) / Math.max(1, now - this.statsAt)) / 10,
      bitrateKbps: codec ? Math.min(this.congestion.target, ceiling) : 0,
      window: this.congestion.window,
      reduced: codec && !!this.encoder && Math.min(this.bitrate, ceiling) < reduceBelowKbps,
      queueMs: this.queued ? Math.round(this.queueMs / this.queued) : 0,
    };

    this.statsAt = now;
    this.sent = this.queueMs = this.queued = 0;

    return stats;
  }

  private stopEncoder() {
    this.preparing?.close();
    this.preparing = undefined;
    this.encoder?.close();
    this.encoder = undefined;
    this.encoding = 0;
    this.offeredAt.length = 0;
  }

  private cancelStill() {
    clearTimeout(this.stillTimer);
    this.stillTimer = undefined;
    this.stillDue = false;
  }

  private reset() {
    this.stopEncoder();
    this.cancelStill();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.keyframePending = false;
    this.jpegAt = 0;
    this.outstanding.clear();
    this.bytes = 0;
    this.interval = 0;
    this.congestion = { ...this.congestion, stable: 0, streak: 0 };
    this.pending = undefined;
  }

  pause() {
    this.reset();
    this.last = undefined;
    this.jpegOutstanding = false;
  }

  offer(frame: Uint8Array) {
    const now = this.now();
    this.rateChanged ||= this.rate.offered(now, this.fps);
    this.cancelStill();
    this.last = this.pending = frame;
    this.pendingAt = now;
    this.retune();
    this.drain();
  }

  private replay() {
    this.pending = this.last;
    this.pendingAt = this.now();
    this.drain();
  }

  private later(at: number) {
    if (this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.drain();
      },
      Math.ceil(at - this.now()),
    );
  }

  private drain() {
    const frame = this.pending;

    if (!frame) return;
    const start = this.codecs?.[0];
    const now = this.now();

    if (!start) {
      if (this.jpegOutstanding) return;

      if (this.jpegAt - now > 1) return this.later(this.jpegAt);

      // A large desktop can otherwise use over 200 Mbps without WebCodecs.
      // Allow a short burst for clicks and pace sustained JPEG at 24 Mbps.
      this.jpegAt = Math.max(this.jpegAt, now - 150) + frame.byteLength / 3000;
      this.pending = undefined;
      this.jpegOutstanding = true;
      this.queueMs += now - this.pendingAt;
      this.queued++;
      this.send(frame);

      return;
    }

    if (
      this.encoding >= 2 ||
      this.outstanding.size + this.encoding >= this.congestion.window ||
      this.bytes >= 1024 * 1024
    )
      return;

    if (this.decodeMs > 1000 / this.rate.fps && now - this.wroteAt < this.decodeMs)
      return this.later(this.wroteAt + this.decodeMs);

    this.pending = undefined;

    const jpeg = frame.subarray(1);
    const size = jpegSize(jpeg);

    if (!size) {
      this.negotiate("jpeg");

      return;
    }

    if (this.size !== size || (!this.preparing && this.retuning())) {
      this.stopEncoder();
      this.size = size;
    }

    if (!this.encoder) {
      this.skipStartupFeedback();
      this.keyframePending = true;
      this.bitrate = this.congestion.target;
      this.fps = this.rate.fps;
      this.rateChanged = false;

      const encoder: Encoder = start({
        bitrate: this.bitrate,
        fps: this.fps,
        frame: (data, tag) => {
          if (this.encoder === encoder) this.encoded(data, tag);
        },
        failed: () => this.failed(),
      });

      this.encoder = encoder;
    }

    this.encoding++;
    this.offeredAt.push(this.pendingAt);
    this.wroteAt = now;
    this.encoder.write(jpeg);
  }

  private retuning() {
    return this.bitrate !== this.congestion.target || this.rateChanged;
  }

  // Switch bitrate or declared rate through a warmed-up encoder when possible.
  // Otherwise drain() restarts the encoder on the next capture.
  private retune() {
    if (
      this.retuning() &&
      !this.preparing &&
      this.encoder?.canPrewarm &&
      this.codecs?.[0] &&
      this.last
    )
      this.prewarm(this.codecs[0], this.last.subarray(1));
  }

  private skipStartupFeedback() {
    // A keyframe can occupy the whole link. Skip it and the pictures
    // queued immediately behind it when estimating capacity.
    this.warming = this.outstanding.size + this.congestion.window;
    this.interval = 0;
  }

  private failed() {
    this.stopEncoder();
    this.codecs?.shift();

    if (!this.codecs?.length) this.reset();

    if (this.last) this.replay();
  }

  private prewarm(start: EncoderFactory, jpeg: Uint8Array) {
    const bitrate = this.congestion.target;
    const fps = this.rate.fps;

    const next = start({
      bitrate,
      fps,
      prewarm: true,
      frame: (data, tag) => {
        if (this.encoder === next) return this.encoded(data, tag);

        if (this.preparing !== next) return;

        // Keep the old stream moving until the replacement is ready. Discard
        // its warm-up picture and encode the freshest capture as a keyframe.
        this.preparing = undefined;

        if (this.encoding) {
          this.pending = this.last;
          this.pendingAt = this.now();
        }

        this.stopEncoder();
        this.encoder = next;
        // Its next packet is a keyframe, like a cold start's first.
        this.keyframePending = true;
        this.bitrate = bitrate;
        this.fps = fps;
        this.rateChanged = false;
        this.skipStartupFeedback();
        this.drain();
      },
      failed: () => {
        // A failed warm-up falls back to a normal restart on the next capture.
        if (this.preparing === next) this.preparing = undefined;
        else this.failed();
      },
    });

    this.preparing = next;
    next.write(jpeg);
  }

  private encoded(data: Buffer, tag: number = DesktopMedia.avc) {
    this.encoding--;
    this.keyframePending = false;
    const now = this.now();
    const offered = this.offeredAt.shift();

    if (offered !== undefined) {
      this.queueMs += now - offered;
      this.queued++;
    }

    this.sent++;
    const id = (this.sequence = (this.sequence + 1) >>> 0);
    const packet = Buffer.allocUnsafe(DesktopMedia.videoHeader + data.length);
    packet[0] = tag;
    packet.writeUInt32BE(id, 1);
    packet.writeUInt32BE(this.size, 5);
    data.copy(packet, DesktopMedia.videoHeader);
    this.outstanding.set(id, { time: now, bytes: packet.length });
    this.bytes += packet.length;

    // A steady slow link can have almost no jitter. Time the arrival of
    // actual video bytes before stepping back up, without sending test data.
    if (this.bitrate < this.ceiling && id % 8 === 0) this.send(probe);
    this.send(packet);
    this.cancelStill();

    if (this.stills && this.bitrate < this.ceiling)
      this.stillTimer = setTimeout(() => {
        this.stillTimer = undefined;
        this.stillDue = true;
        this.sharpen();
      }, stillMs);
    this.drain();
  }

  // Duplicate captures never reach offer(), so a quiet offer() means a still screen.
  private sharpen() {
    const frame = this.last;

    if (!this.stillDue || !frame || this.pending || this.encoding || this.outstanding.size) return;
    this.stillDue = false;
    const bytes = DesktopMedia.videoHeader + frame.length - 1;
    const kbps = Math.min(this.congestion.target, this.ceiling);

    if (bytes * 8 > kbps * stillBudgetMs) return;
    const id = (this.sequence = (this.sequence + 1) >>> 0);
    const packet = Buffer.allocUnsafe(bytes);
    packet[0] = DesktopMedia.still;
    packet.writeUInt32BE(id, 1);
    packet.writeUInt32BE(this.size, 5);
    packet.set(frame.subarray(1), DesktopMedia.videoHeader);
    // Pictures queued behind a still measure the link as it is: the still uses it
    // too. Skipping their feedback would hide a cap while motion is intermittent.
    this.outstanding.set(id, { time: this.now(), bytes, still: true });
    this.bytes += bytes;
    this.send(packet);
  }

  // Current viewers acknowledge on receipt, older ones after painting. Either
  // way the delay is dominated by the network.
  acknowledge(id?: number, deliveryMs?: number) {
    if (id === undefined) {
      this.jpegOutstanding = false;
    } else {
      const packet = this.outstanding.get(id);

      if (!packet) return;
      this.outstanding.delete(id);
      this.bytes -= packet.bytes;

      if (packet.still) return this.drain();
      const now = this.now();
      const delay = Math.max(0, now - packet.time);
      this.lowest = Math.min(this.lowest, delay);

      if (this.warming) this.warming--;
      else if (!this.preparing) this.feedback(now, delay, packet.bytes, deliveryMs);
    }

    this.drain();
    this.sharpen();
  }

  private feedback(now: number, delay: number, bytes: number, deliveryMs?: number) {
    if (!this.interval || now - this.interval > 3000) {
      this.interval = now;
      this.received = this.frames = this.delayed = 0;
      this.minDelay = Infinity;
      this.queuedAt = 0;
      this.sampledBytes = this.deliveryMs = 0;
    }

    if (this.smoothed) {
      this.deviation += (Math.abs(delay - this.smoothed) - this.deviation) / 4;
      this.smoothed += (delay - this.smoothed) / 8;
    } else {
      this.smoothed = delay;
      this.deviation = delay / 2;
    }

    this.minDelay = Math.min(this.minDelay, delay);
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
    const base = Math.min(...this.congestion.minima, this.lowest);
    const fallingBehind = backlog >= 300 && delay > base + 100;

    if ((duration < 850 && !fallingBehind) || this.frames < 6) return;

    this.congestion = decide(this.congestion, {
      duration,
      frames: this.frames,
      minDelay: this.minDelay,
      lowest: this.lowest,
      delayed: this.delayed,
      received: this.received,
      backlogRate: backlog > 150 ? (this.queuedBytes * 8) / backlog : undefined,
      fallingBehind,
      capacity: (this.sampledBytes * 8) / Math.max(1, this.deliveryMs),
      delay: this.smoothed + 2 * this.deviation,
      fps: this.rate.fps,
      bitrate: Math.min(this.bitrate, this.ceiling),
      ceiling: this.ceiling,
    });
    this.interval = 0;
    this.lowest = Infinity;
    this.retune();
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
