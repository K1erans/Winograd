import { injectMcpAppCsp, injectMcpAppDocumentBootstrap } from "@t3tools/shared/mcpApp";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// The `window.winograd` bridge for an add-on view. Views run in the MCP App sandbox and
// document link; this is only the vocabulary on top, so a mobile WebView could carry it too.

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_PENDING_REQUESTS = 16;
const MAX_OP_NAME_LENGTH = 128;
const MAX_TOAST_LENGTH = 500;
const MAX_COPY_LENGTH = 100_000;
const MAX_URL_LENGTH = 4096;
const MAX_ERROR_LENGTH = 2000;
const encoder = new TextEncoder();

const ADDON_VIEW_THEME_VARIABLES = [
  "--background",
  "--foreground",
  "--muted",
  "--border",
  "--accent",
  "--font-sans",
  "--font-mono",
] as const;

export interface AddonViewContext {
  readonly addonId: string;
  readonly viewId: string;
  readonly slot: "right-panel" | "page" | "settings";
  readonly threadId?: string;
  readonly projectId?: string;
  readonly theme: "light" | "dark";
  readonly isDesktop: boolean;
}

export interface AddonViewTheme {
  readonly appearance: "light" | "dark";
  readonly variables: Readonly<Record<string, string>>;
}

export type AddonViewOpResult =
  | { readonly ok: true; readonly data: Schema.Json }
  | { readonly ok: false; readonly error: string };

export type AddonViewHostMessage =
  | {
      readonly winograd: 1;
      readonly kind: "theme";
      readonly appearance: "light" | "dark";
      readonly variables: Readonly<Record<string, string>>;
    }
  | { readonly winograd: 1; readonly kind: "props"; readonly props: Schema.Json }
  | {
      readonly winograd: 1;
      readonly kind: "reply";
      readonly id: number;
      readonly ok: true;
      readonly data: Schema.Json | AddonViewContext;
    }
  | {
      readonly winograd: 1;
      readonly kind: "reply";
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

export interface AddonViewHostOptions {
  readonly post: (message: AddonViewHostMessage) => void;
  readonly context: () => AddonViewContext;
  /** Never rejects; a failure carries the message to show the view. */
  readonly callOp: (name: string, input: Schema.Json | undefined) => Promise<AddonViewOpResult>;
  readonly toast: (message: string) => void;
  readonly copy: (text: string) => void;
  readonly openExternal: (url: string) => void;
  /** Spends the user's current click in this frame, if any; gates copy and openExternal. */
  readonly takeUserGesture: () => boolean;
}

export interface AddonViewHost {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- postMessage data from the untrusted frame; receive is its parser
  readonly receive: (data: unknown) => void;
  readonly setProps: (props: Schema.Json | null) => void;
  readonly setTheme: (theme: AddonViewTheme) => void;
  readonly dispose: () => void;
}

const RequestId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Envelope = Schema.Struct({
  winograd: Schema.Literal(1),
  id: RequestId,
  kind: Schema.Literals(["op", "context", "toast", "copy", "openExternal"]),
});

const Ready = Schema.Struct({ winograd: Schema.Literal(1), kind: Schema.Literal("ready") });

const Request = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("op"),
    name: Schema.String,
    input: Schema.optionalKey(Schema.Json),
  }),
  Schema.Struct({ kind: Schema.Literal("context") }),
  Schema.Struct({ kind: Schema.Literal("toast"), message: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("copy"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("openExternal"), url: Schema.String }),
]);

const decodeEnvelope = Schema.decodeUnknownOption(Envelope);
const decodeReady = Schema.decodeUnknownOption(Ready);
const decodeRequest = Schema.decodeUnknownOption(Request);

const SAFE_CSS_VALUE = /^[^;{}<>\\]*$/;

/** Only the pinned variables, and only values that cannot end the declaration they sit in. */
function addonViewThemeVariables(variables: Readonly<Record<string, string>>) {
  const picked: Record<string, string> = {};

  for (const name of ADDON_VIEW_THEME_VARIABLES) {
    const value = variables[name];

    if (value !== undefined && value.trim() !== "" && SAFE_CSS_VALUE.test(value)) {
      picked[name] = value;
    }
  }

  return picked;
}

function httpUrl(value: string): string | undefined {
  if (value.length > MAX_URL_LENGTH) return undefined;

  try {
    const url = new URL(value.trim());

    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function boundedText(value: string, max: number): string | undefined {
  const text = value.trim();

  return text === "" || text.length > max ? undefined : text;
}

// Browsers keep a click's user activation live this long (Chromium and Firefox: 5 s).
const ACTIVATION_MS = 5_000;

/**
 * Whether a live user activation came from a click in the view. The page's activation is shared
 * with the app and a view can focus itself, so an activation counts only when no app click or key
 * could explain it, and each one opens or copies once.
 */
export function makeAddonViewGestureGate(now: () => number = Date.now) {
  let hostInputAt = Number.NEGATIVE_INFINITY;
  let takenAt = Number.NEGATIVE_INFINITY;

  return {
    /** Call on every pointerdown and keydown in the app's own document. */
    hostInput: () => {
      hostInputAt = now();
    },
    take: (frame: { readonly focused: boolean; readonly activationActive: boolean }) => {
      const at = now();

      if (!frame.focused || !frame.activationActive) return false;

      if (at - hostInputAt < ACTIVATION_MS || at - takenAt < ACTIVATION_MS) return false;
      takenAt = at;

      return true;
    },
  };
}

export function makeAddonViewHost(options: AddonViewHostOptions): AddonViewHost {
  let disposed = false;
  let ready = false;
  let pending = 0;
  let props: Schema.Json | null = null;
  let theme: AddonViewTheme | null = null;

  const post = (message: AddonViewHostMessage) => {
    if (!disposed) options.post(message);
  };

  const postTheme = () => {
    if (theme === null) return;

    post({
      winograd: 1,
      kind: "theme",
      appearance: theme.appearance,
      variables: addonViewThemeVariables(theme.variables),
    });
  };

  const postProps = () => {
    if (props !== null) post({ winograd: 1, kind: "props", props });
  };

  const succeed = (id: number, data: Schema.Json | AddonViewContext) =>
    post({ winograd: 1, kind: "reply", id, ok: true, data });

  const fail = (id: number, error: string) =>
    post({ winograd: 1, kind: "reply", id, ok: false, error });

  const callOp = (id: number, rawName: string, input: Schema.Json | undefined) => {
    const name = boundedText(rawName, MAX_OP_NAME_LENGTH);

    if (name === undefined) {
      fail(id, "An op needs a name.");

      return;
    }

    if (pending >= MAX_PENDING_REQUESTS) {
      fail(id, "Too many ops are running.");

      return;
    }

    pending++;

    void options.callOp(name, input).then((result) => {
      pending--;

      if (result.ok) succeed(id, result.data);
      else fail(id, result.error.trim().slice(0, MAX_ERROR_LENGTH) || "Request failed.");
    });
  };

  const handle = (id: number, request: typeof Request.Type) => {
    switch (request.kind) {
      case "op":
        callOp(id, request.name, request.input);

        return;
      case "context":
        succeed(id, options.context());

        return;
      case "toast": {
        const message = boundedText(request.message, MAX_TOAST_LENGTH);

        if (message === undefined) {
          fail(id, `A toast needs text of at most ${MAX_TOAST_LENGTH} characters.`);

          return;
        }

        options.toast(message);
        succeed(id, null);

        return;
      }

      case "copy": {
        const tooLong = request.text.length > MAX_COPY_LENGTH;

        if (tooLong) {
          fail(id, "That is too much to copy.");
        } else if (options.takeUserGesture()) {
          options.copy(request.text);
          succeed(id, null);
        } else {
          fail(id, "Copy only from a click in the view.");
        }

        return;
      }

      case "openExternal": {
        const url = httpUrl(request.url);

        if (url === undefined) {
          fail(id, "Only http and https links can open.");
        } else if (options.takeUserGesture()) {
          options.openExternal(url);
          succeed(id, null);
        } else {
          fail(id, "Links open only from a click in the view.");
        }

        return;
      }
    }
  };

  return {
    receive: (data) => {
      if (disposed) return;

      if (Option.isSome(decodeReady(data))) {
        ready = true;
        postTheme();
        postProps();

        return;
      }

      const envelope = decodeEnvelope(data);

      if (Option.isNone(envelope)) return;
      const { id } = envelope.value;
      // Measured before decoding, since JSON.stringify also rejects cycles.
      let size: number | undefined;

      try {
        size = encoder.encode(JSON.stringify(data)).byteLength;
      } catch {
        size = undefined;
      }

      if (size === undefined || size > MAX_MESSAGE_BYTES) {
        fail(id, "Requests must be JSON under 256 KB.");

        return;
      }

      const request = decodeRequest(data);

      if (Option.isNone(request)) {
        fail(id, "That request is malformed.");

        return;
      }

      handle(id, request.value);
    },
    setProps: (next) => {
      props = next;

      if (ready) postProps();
    },
    setTheme: (next) => {
      theme = next;

      if (ready) postTheme();
    },
    dispose: () => {
      disposed = true;
    },
  };
}

const embed = (value: string | Readonly<Record<string, string>>) =>
  JSON.stringify(value).replace(/</g, "\\u003c");

function bridgeScript(theme: AddonViewTheme) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- script source for the view's frame, not UI copy
  return `<script>(function(){
var host=window.parent,next=0,pending=new Map(),listeners=[],latest,hasProps=false;
var style=document.createElement("style");
function applyTheme(appearance,variables){
  var css=":root{color-scheme:"+(appearance==="dark"?"dark":"light")+";";
  for(var name in variables)css+=name+":"+variables[name]+";";
  style.textContent=css+"}";
}
applyTheme(${embed(theme.appearance)},${embed(addonViewThemeVariables(theme.variables))});
(document.head||document.documentElement).append(style);
function request(kind,fields){
  return new Promise(function(resolve,reject){
    var id=next++;
    pending.set(id,{resolve:resolve,reject:reject});
    try{host.postMessage(Object.assign({},fields,{winograd:1,id:id,kind:kind}),"*");}
    catch(error){pending.delete(id);reject(error);}
  });
}
window.addEventListener("message",function(event){
  var data=event.data;
  if(event.source!==host||!data||data.winograd!==1)return;
  if(data.kind==="theme")applyTheme(data.appearance,data.variables||{});
  else if(data.kind==="props"){
    latest=data.props;hasProps=true;
    listeners.slice().forEach(function(fn){try{fn(latest);}catch(error){console.error(error);}});
  }else if(data.kind==="reply"&&pending.has(data.id)){
    var waiter=pending.get(data.id);
    pending.delete(data.id);
    if(data.ok)waiter.resolve(data.data);else waiter.reject(new Error(data.error));
  }
});
Object.defineProperty(window,"winograd",{value:Object.freeze({
  onProps:function(fn){
    listeners.push(fn);
    if(hasProps)try{fn(latest);}catch(error){console.error(error);}
    return function(){listeners=listeners.filter(function(other){return other!==fn;});};
  },
  op:function(name,input){return request("op",input===undefined?{name:name}:{name:name,input:input});},
  getContext:function(){return request("context",{});},
  toast:function(message){return request("toast",{message:String(message)});},
  copy:function(text){return request("copy",{text:String(text)});},
  openExternal:function(url){return request("openExternal",{url:String(url)});}
})});
host.postMessage({winograd:1,kind:"ready"},"*");
})();</script>`;
}

const DOCUMENT_HEAD =
  /^(?:﻿?\s*<!doctype[^>]*>\s*)?(?:<meta http-equiv="Content-Security-Policy" content="[^"]*">)?/i;

/**
 * The view's srcdoc: no network, bound to `proof` for the MCP App document link, theme applied
 * before first paint, and `window.winograd` defined before any add-on script runs.
 */
export function addonViewDocument(
  html: string,
  options: { readonly proof: string; readonly theme: AddonViewTheme },
): string {
  const locked = injectMcpAppCsp(html, undefined);
  const head = DOCUMENT_HEAD.exec(locked)![0];
  const bridged = `${head}${bridgeScript(options.theme)}${locked.slice(head.length)}`;

  return injectMcpAppDocumentBootstrap(bridged, options.proof);
}
