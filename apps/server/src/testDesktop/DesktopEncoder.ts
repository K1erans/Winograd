// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- One duplex FFmpeg child per negotiated video stream.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";
import { DesktopMedia } from "@t3tools/contracts/desktop-media";

type FrameTag = typeof DesktopMedia.avc | typeof DesktopMedia.av1Key | typeof DesktopMedia.av1Delta;

export type Encoder = {
  readonly maxBitrate?: number;
  readonly canPrewarm?: boolean;
  write: (jpeg: Uint8Array) => void;
  close: () => void;
};

// At very low rates, encoding fewer pixels preserves motion without
// resizing the host desktop or changing its input coordinates.
export const reduceBelowKbps = 600;

export type EncoderFactory = (options: {
  readonly bitrate: number;
  // Declared input frame rate, integer 1..60. Rate control spends bitrate / fps per frame.
  readonly fps: number;
  readonly prewarm?: boolean;
  readonly frame: (data: Buffer, tag?: FrameTag) => void;
  readonly failed: () => void;
}) => Encoder;

type Backend = {
  codec: string;
  flags: string[];
  renderNode?: string;
  hardwareDecode?: boolean;
};

function candidates(av1: boolean): Backend[] {
  const software = {
    codec: "libx264",
    flags: [
      "-preset",
      "veryfast",
      "-tune",
      "zerolatency",
      "-threads",
      "4",
      "-crf",
      "22",
      "-pix_fmt",
      "yuv420p",
    ],
  };

  const nvenc = ["-preset", "p3", "-tune", "ull", "-zerolatency", "1", "-delay", "0", "-rc", "vbr"];

  const nvidia = {
    codec: "h264_nvenc",
    flags: [...nvenc, "-pix_fmt", "yuv420p", "-multipass", "fullres"],
  };

  const nvidiaAV1 = {
    codec: "av1_nvenc",
    flags: [...nvenc, "-pix_fmt", "nv12", "-multipass", "qres"],
  };

  // oxlint-disable-next-line t3code/no-global-process-runtime -- Encoder backends are local to the host, independent of the viewer OS.
  switch (NodeOS.platform()) {
    case "darwin":
      return [
        {
          codec: "h264_videotoolbox",
          flags: ["-realtime", "1", "-allow_sw", "0", "-pix_fmt", "nv12"],
        },
        software,
      ];
    case "win32":
      return [
        ...(av1
          ? [
              nvidiaAV1,
              { codec: "av1_qsv", flags: ["-async_depth", "1", "-pix_fmt", "nv12"] },
              { codec: "av1_amf", flags: ["-usage", "ultralowlatency", "-pix_fmt", "nv12"] },
            ]
          : []),
        nvidia,
        { codec: "h264_qsv", flags: ["-async_depth", "1", "-look_ahead", "0", "-pix_fmt", "nv12"] },
        { codec: "h264_amf", flags: ["-usage", "ultralowlatency", "-pix_fmt", "nv12"] },
        software,
      ];
    case "linux": {
      const backends: Backend[] = [];

      try {
        for (const device of NodeFS.readdirSync("/dev/dri")) {
          if (
            !/^renderD\d+$/.test(device) ||
            NodeFS.realpathSync("/sys/class/drm/" + device + "/device/driver").endsWith("/nvidia")
          )
            continue;

          const vaapi = {
            codec: "h264_vaapi",
            renderNode: "/dev/dri/" + device,
            flags: ["-async_depth", "1", "-rc_mode", "VBR"],
          };

          // Some GPUs expose H.264 encoding but cannot decode the incoming JPEG format.
          backends.push({ ...vaapi, hardwareDecode: true }, vaapi);

          if (av1) backends.unshift({ ...vaapi, codec: "av1_vaapi", hardwareDecode: true });
        }
      } catch {
        // A container or headless host may have no render nodes.
      }

      if (NodeFS.existsSync("/dev/nvidiactl")) {
        if (av1) {
          const renderNode = backends[0]?.renderNode;
          backends.unshift(nvidiaAV1);

          if (renderNode) backends.unshift({ ...nvidiaAV1, renderNode, hardwareDecode: true });
        }

        backends.push(nvidia);
      }

      return [...backends, software];
    }

    default:
      return [software];
  }
}

export function encoderArgs(backend: Backend, bitrate: number, fps: number, prewarm: boolean) {
  const { renderNode, hardwareDecode } = backend;
  const av1 = backend.codec.startsWith("av1_");

  const device = renderNode
    ? ["-init_hw_device", "vaapi=va:" + renderNode, "-filter_hw_device", "va"]
    : [];

  const decode = hardwareDecode
    ? ["-hwaccel", "vaapi", "-hwaccel_device", "va", "-hwaccel_output_format", "vaapi"]
    : [];

  // No -cq for av1_nvenc: a quality target overrides -b:v (spending 34-60% below it at a
  // real 15 fps, 43% above it at 60 fps), so the controller's bitrate stops binding.
  const quality = backend.codec === "h264_vaapi" ? ["-quality", "1"] : [];

  const reduce = bitrate < reduceBelowKbps;
  const dimensions = reduce ? "ceil(iw/4)*2:ceil(ih/4)*2" : "ceil(iw/2)*2:ceil(ih/2)*2";

  const pad = reduce
    ? "scale=" + dimensions + ":in_range=pc:out_range=pc"
    : "pad=" + dimensions + ",scale=in_range=pc:out_range=pc";

  const filter = hardwareDecode
    ? "scale_vaapi=" +
      dimensions +
      ":format=nv12:out_range=pc" +
      (backend.codec === "av1_nvenc" ? ",hwdownload,format=nv12" : "")
    : renderNode
      ? pad + ",format=nv12,hwupload"
      : pad;

  const input = [
    "-f",
    "mpjpeg",
    "-probesize",
    "32",
    "-analyzeduration",
    "1",
    "-max_pixels",
    "16777216",
    "-r",
    String(fps),
    "-i",
    "pipe:0",
  ];

  const rate = [
    "-b:v",
    bitrate + "k",
    "-maxrate",
    Math.round(bitrate * (av1 ? 1.3 : 1.45)) + "k",
    "-bufsize",
    bitrate + "k",
  ];

  return [
    "-nostdin",
    "-loglevel",
    "quiet",
    "-threads",
    "1",
    "-filter_threads",
    "2",
    "-protocol_whitelist",
    "pipe",
    ...device,
    ...decode,
    ...input,
    "-an",
    "-map",
    "0:v",
    "-fps_mode",
    "passthrough",
    "-c:v",
    backend.codec,
    ...backend.flags,
    "-vf",
    filter + ",setparams=range=full:colorspace=smpte170m",
    ...quality,
    // The first output only primes the new encoder. Its second picture must
    // stand alone when the viewer switches away from the previous encoder.
    ...(prewarm && backend.codec.endsWith("_nvenc") ? ["-forced-idr", "1"] : []),
    ...(prewarm ? ["-force_key_frames", "expr:eq(n,1)"] : []),
    "-bf",
    "0",
    // Every connection starts a fresh encoder over an ordered, reliable socket.
    // A shorter GOP stalls narrow links with avoidable full-screen refreshes.
    "-g",
    "18000",
    ...rate,
    "-f",
    "tee",
    "[f=framecrc:flush_packets=1]pipe:2|[f=" + (av1 ? "data" : "h264") + ":flush_packets=1]pipe:1",
  ];
}

// Include short overlaps during bitrate changes in the host process limit.
const maxEncoders = 8;
let activeEncoders = 0;

export function encoderFactories(av1 = false): EncoderFactory[] {
  return candidates(av1).map((backend) => ({ bitrate, fps, frame, failed, prewarm = false }) => {
    if (activeEncoders >= maxEncoders) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) failed();
      });

      return {
        write() {},
        close() {
          cancelled = true;
        },
      };
    }

    // Multipart lengths release the final still immediately. Put the packet size
    // first so a large keyframe cannot fill stdout while we wait on framecrc.
    const av1Output = backend.codec.startsWith("av1_");
    const maxBitrate = av1Output ? 1500 : 3000;

    const child = NodeChildProcess.spawn(
      "ffmpeg",
      encoderArgs(backend, Math.min(bitrate, maxBitrate), fps, prewarm),
      {
        windowsHide: true,
        stdio: "pipe",
      },
    );

    const packets: Array<{ size: number; tag: FrameTag }> = [];
    let stopped = false;
    let pending = 0;
    let checkKeys = prewarm ? 2 : 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    const close = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(deadline);
      child.stdin.destroy();
      child.kill("SIGKILL");
    };

    const fail = () => {
      if (stopped) return;
      close();
      failed();
    };

    child.once("error", fail);
    activeEncoders++;
    child.once("close", () => {
      activeEncoders--;
      fail();
    });
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);

    function read() {
      while (packets.length) {
        if (stopped) return;
        const { size, tag } = packets[0]!;
        const data: Buffer | null = child.stdout.read(size);

        if (!data) break;

        if (data.length !== size) return fail();
        packets.shift();
        pending--;
        clearTimeout(deadline);
        deadline = pending ? setTimeout(fail, 2000) : undefined;

        frame(data, tag);
      }
    }

    child.stdout.on("readable", read);
    NodeReadline.createInterface({ input: child.stderr })
      .on("error", fail)
      .on("line", (line) => {
        if (stopped || line.startsWith("#")) return;
        const size = Number(line.split(",", 5)[4]);

        if (
          !Number.isInteger(size) ||
          size <= 0 ||
          size > 4 * 1024 * 1024 ||
          packets.length >= pending
        )
          return fail();

        // framecrc omits the flags column for a packet with only AV_PKT_FLAG_KEY.
        const key = !line.includes("F=0x0");

        if (checkKeys > 0) {
          if (!key) return fail();
          checkKeys--;
        }

        const tag = !av1Output
          ? DesktopMedia.avc
          : key
            ? DesktopMedia.av1Key
            : DesktopMedia.av1Delta;

        packets.push({ size, tag });
        read();
      });

    return {
      maxBitrate,
      get canPrewarm() {
        return (
          (backend.codec.endsWith("_nvenc") || backend.codec === "h264_vaapi") &&
          activeEncoders < maxEncoders
        );
      },
      write(jpeg) {
        if (stopped) return;

        if (!pending++) deadline = setTimeout(fail, 2000);
        child.stdin.cork();
        child.stdin.write(
          "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " + jpeg.byteLength + "\r\n\r\n",
        );
        child.stdin.write(jpeg);
        child.stdin.write("\r\n");
        child.stdin.uncork();
      },
      close,
    };
  });
}
