import {
  createDesktopViewer,
  disconnectedDesktop,
} from "@t3tools/client-runtime/test-desktop/viewer";
import type { DesktopUpdate } from "@t3tools/client-runtime/test-desktop/mobile";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);

  if (text !== undefined) node.textContent = text;

  return node;
}

export function button(label: string, press: () => void, style = "") {
  const b = el("button", label);
  b.type = "button";
  b.className = style;
  b.onclick = press;

  return b;
}

export function field(label: string, value = "") {
  const node = el("input");
  node.placeholder = label;
  node.setAttribute("aria-label", label);
  node.autocomplete = "off";
  node.value = value;

  return node;
}

export function showViewer(
  labels: DesktopUpdate["labels"],
  access: () => Promise<string | null>,
  share: (name: string, data: string) => void,
  attach: ((data: string, mimeType: "image/png" | "video/mp4" | "video/webm") => void) | null,
  pick: (() => void) | null,
  captureChanged: (locked: boolean) => void,
  fail: (message: string) => void,
  onDeviceDisconnect?: () => void,
) {
  const root = el("main");
  const canvas = el("canvas");
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", labels.screen);
  const stage = el("article");
  stage.append(canvas);
  const status = el("small");
  const toolbar = el("nav");
  const keys = el("nav");
  const extras = el("section");
  const drawer = el("aside");
  drawer.hidden = true;
  const review = el("section");
  review.hidden = true;
  const keyboard = field(labels.text);
  keyboard.autocapitalize = "none";
  keyboard.spellcheck = false;
  keyboard.maxLength = 65536;
  const clipboard = el("textarea");
  clipboard.placeholder = labels.paste;
  clipboard.maxLength = 65536;
  let state = disconnectedDesktop;
  let recorder: MediaRecorder | undefined;
  let captureUrl: string | undefined;
  let muted = true;
  let trackpad = false;
  let disposed = false;
  let toolMode = false;
  const modifiers = new Map<string, HTMLButtonElement>();

  function clearModifiers() {
    for (const key of modifiers.values()) key.removeAttribute("aria-pressed");
    modifiers.clear();
  }

  function reflect() {
    status.textContent = [
      state.control ? labels.screen : state.owner ? labels.other : labels.watching,
      state.latency === null ? "" : state.latency + " ms · " + state.fps + " fps",
    ].join(" ");
    control.textContent = state.connected
      ? state.control
        ? labels.release
        : labels.control
      : onDeviceDisconnect
        ? labels.connecting
        : labels.disconnected;
    control.disabled = !!onDeviceDisconnect && !state.connected;
    tools.hidden = !state.control;
    type.hidden = !state.control;

    if (!state.control) {
      drawer.hidden = true;
      keyboard.value = "";
      clipboard.value = "";
      clearModifiers();
    }
  }

  const viewer = createDesktopViewer({
    canvas,
    access,
    onError: fail,
    onState: (next) => {
      state = next;
      reflect();
    },
    device: onDeviceDisconnect
      ? { disconnect: onDeviceDisconnect, textLimit: () => fail(labels.textLimit) }
      : undefined,
    onClipboard: (text) => {
      clipboard.value = text;
      clipboard.select();
    },
    onFile: share,
  });

  const control = button(
    labels.control,
    () => {
      if (!state.connected) viewer.reconnect();
      else if (state.control) viewer.release();
      else viewer.take();
    },
    "primary",
  );

  const audio = button(labels.unmute, () => {
    viewer.audio(muted);
    muted = !muted;
    audio.textContent = muted ? labels.unmute : labels.mute;
  });

  const mode = button(labels.trackpad, () => {
    trackpad = !trackpad;
    viewer.trackpad(trackpad);
    mode.textContent = trackpad ? labels.direct : labels.trackpad;
  });

  function toggleDrawer(showTools: boolean) {
    drawer.hidden = !drawer.hidden && toolMode === showTools;
    toolMode = showTools;
    keys.hidden = showTools;
    keyboard.hidden = showTools;
    extras.hidden = !showTools;

    if (!drawer.hidden && !showTools) keyboard.focus();
  }

  const tools = button(labels.tools, () => toggleDrawer(true));
  const type = button(labels.type, () => toggleDrawer(false));

  function keyPress(code: string) {
    if (keyboard.value && ["Backspace", "Delete", "Escape"].includes(code)) {
      keyboard.value = "";
      clearModifiers();

      return;
    }

    for (const mod of modifiers.keys()) viewer.input({ type: "key", code: mod, down: true });
    viewer.input({ type: "key", code, down: true });
    viewer.input({ type: "key", code, down: false });

    for (const mod of modifiers.keys()) viewer.input({ type: "key", code: mod, down: false });
    clearModifiers();
  }

  for (const [label, code] of [
    ["Ctrl", "ControlLeft"],
    ["Alt", "AltLeft"],
    ["Shift", "ShiftLeft"],
    ["Super", "MetaLeft"],
  ] as const) {
    const toggle = button(label, () => {
      if (modifiers.has(code)) modifiers.delete(code);
      else modifiers.set(code, toggle);
      toggle.setAttribute("aria-pressed", String(modifiers.has(code)));
    });

    keys.append(toggle);
  }

  for (const code of [
    "Escape",
    "Tab",
    "Enter",
    "Backspace",
    "Delete",
    "ArrowLeft",
    "ArrowDown",
    "ArrowUp",
    "ArrowRight",
    "Home",
    "End",
    "F4",
    "F5",
    "F10",
    "PageUp",
    "PageDown",
    "F11",
    "F12",
  ]) {
    keys.append(button(code, () => keyPress(code)));
  }

  keys.onpointerdown = (e) => e.preventDefault();
  keyboard.onkeydown = (e) => {
    if (e.isComposing || !["Enter", "Tab", "Escape"].includes(e.key)) return;
    e.preventDefault();
    keyPress(e.key);
  };

  keyboard.onbeforeinput = (e) => {
    if (!e.isComposing && e.inputType === "deleteContentBackward") {
      e.preventDefault();
      keyPress("Backspace");
    }
  };

  function sendTyped() {
    const text = keyboard.value;

    if (!text) return;

    if (modifiers.size && /^[A-Za-z0-9]$/.test(text)) {
      keyPress((/^[0-9]$/.test(text) ? "Digit" : "Key") + text.toUpperCase());
    } else {
      clearModifiers();

      if (!viewer.input({ type: "text", text })) {
        keyboard.select();

        return;
      }
    }

    keyboard.value = "";
  }

  keyboard.addEventListener("input", (event) => {
    if (!(event instanceof InputEvent && event.isComposing)) sendTyped();
  });
  keyboard.addEventListener("compositionend", sendTyped);

  const upload = field(labels.upload);
  upload.type = "file";
  upload.onchange = () => {
    const file = upload.files?.[0];
    upload.value = "";

    if (!file) return;

    if (file.size > 4194304) {
      fail(labels.fileSize);

      return;
    }

    const send = viewer.prepareTransfer();
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer || !reader.result) return;
      const data = reader.result.split(",")[1] ?? "";
      send({ type: "upload", name: file.name, data });
    };

    reader.onerror = () => fail(labels.error);
    reader.readAsDataURL(file);
  };

  const staged = el("div");
  const filename = field(labels.filename);
  filename.maxLength = 255;

  const resize = button(labels.resize, () => {
    viewer.input({
      type: "resize",
      width: Math.min(3840, Math.max(640, stage.clientWidth * 2)),
      height: Math.min(2160, Math.max(480, stage.clientHeight * 2)),
    });
    drawer.hidden = true;
  });

  extras.append(
    resize,
    clipboard,
    button(labels.paste, () => viewer.input({ type: "paste", text: clipboard.value })),
    button(labels.read, () => viewer.input({ type: "copy" })),
    el("p", labels.transfer),
    ...(pick ? [button(labels.upload, pick), staged] : [el("label", labels.upload), upload]),
    filename,
    button(labels.download, () => viewer.input({ type: "download", name: filename.value })),
  );

  function lockCapture(locked: boolean) {
    capture.disabled = locked;
    record.disabled = locked && !recorder;
    captureChanged(locked);
  }

  function discardCapture() {
    lockCapture(false);
    stage.inert = toolbar.inert = drawer.inert = false;

    if (captureUrl) URL.revokeObjectURL(captureUrl);
    captureUrl = undefined;
    review.replaceChildren();
    review.hidden = true;
  }

  function preview(blob: Blob | null) {
    if (disposed) return;
    discardCapture();
    const photo = el("canvas");

    if (blob) {
      captureUrl = URL.createObjectURL(blob);
      const video = el("video");
      video.controls = true;
      video.playsInline = true;
      video.src = captureUrl;
      review.append(video);
    } else {
      const ctx = photo.getContext("2d");

      if (!ctx) return;
      photo.width = canvas.width;
      photo.height = canvas.height;
      ctx.drawImage(canvas, 0, 0);
      ctx.strokeStyle = "#ff492c";
      ctx.lineWidth = Math.max(photo.width / 220, 3);
      ctx.lineCap = "round";
      photo.onpointerdown = (e) => {
        photo.setPointerCapture(e.pointerId);
        ctx.beginPath();
        ctx.moveTo(
          (e.offsetX * photo.width) / photo.clientWidth,
          (e.offsetY * photo.height) / photo.clientHeight,
        );
      };

      photo.onpointermove = (e) => {
        if (!photo.hasPointerCapture(e.pointerId)) return;
        ctx.lineTo(
          (e.offsetX * photo.width) / photo.clientWidth,
          (e.offsetY * photo.height) / photo.clientHeight,
        );
        ctx.stroke();
      };

      review.append(photo);
    }

    if (attach) {
      const attachReviewed = (file: Blob | null) => {
        if (!file || file.size > 4194304) {
          fail(labels.fileSize);

          return;
        }

        const reader = new FileReader();
        reader.onload = () => {
          if (disposed || review.hidden || !reader.result || reader.result instanceof ArrayBuffer)
            return;

          const mimeType = file.type.startsWith("video/mp4")
            ? "video/mp4"
            : file.type.startsWith("video/")
              ? "video/webm"
              : "image/png";

          attach(reader.result.split(",")[1] ?? "", mimeType);
        };

        reader.onerror = () => fail(labels.attachFailed);
        reader.readAsDataURL(file);
      };

      review.append(
        button(
          labels.attach,
          () => (blob ? attachReviewed(blob) : photo.toBlob(attachReviewed)),
          "primary",
        ),
      );
    }

    review.append(button(labels.discard, discardCapture));
    review.hidden = false;
    stage.inert = toolbar.inert = drawer.inert = true;
    lockCapture(true);
  }

  const capture = button(labels.screenshot, () => preview(null));

  const record = button(labels.record, () => {
    if (recorder) {
      if (recorder.state === "recording") recorder.stop();

      return;
    }

    try {
      const stream = canvas.captureStream(15);
      const media = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      let size = 0;
      media.ondataavailable = (e) => {
        chunks.push(e.data);
        size += e.data.size;

        if (size >= 3 * 1024 * 1024 && media.state === "recording") media.stop();
      };

      media.onstop = () => {
        for (const track of stream.getTracks()) track.stop();
        recorder = undefined;
        viewer.recording(false);
        record.textContent = labels.record;
        preview(new Blob(chunks, { type: media.mimeType }));
      };

      media.start(250);
      recorder = media;
      lockCapture(true);
      viewer.recording(true);
      record.textContent = labels.stopRecording;
      record.scrollIntoView({ inline: "nearest" });
    } catch {
      fail(labels.recordError);
    }
  });

  const pixels = button(labels.actual, () => {
    canvas.style.transform = "";
    const actual = canvas.classList.toggle("actual");
    pixels.textContent = actual ? labels.fit : labels.actual;
  });

  if (onDeviceDisconnect) {
    toolbar.append(control, type, mode, pixels, status);
    drawer.append(keys, keyboard);
    root.append(stage, toolbar, drawer);
  } else {
    toolbar.append(control, type, mode, audio, tools, pixels, capture, record, status);
    drawer.append(keys, keyboard, extras);
    root.append(stage, toolbar, drawer, review);
  }

  reflect();

  return {
    root,
    picked(name: string, data: string) {
      staged.replaceChildren(
        el("p", name),
        button(
          labels.upload,
          () => {
            if (!state.control) return;
            viewer.input({ type: "upload", name, data });
            staged.replaceChildren();
          },
          "primary",
        ),
        button(labels.cancel, () => staged.replaceChildren()),
      );
    },
    active(enabled: boolean) {
      if (!enabled && state.control) viewer.release();
      viewer.visible(enabled);
    },
    dispose() {
      disposed = true;

      if (recorder?.state === "recording") recorder.stop();
      discardCapture();
      viewer.dispose();
      root.remove();
    },
  };
}
