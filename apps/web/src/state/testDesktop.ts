import {
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const mediaAccess = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );

      if (!prepared) return Effect.never;

      return resolveDeviceHubAccess({ prepared, hubBasePath: "/api/test-desktop" });
    })
    .pipe(Atom.withLabel(`desktop-media:${environmentId}`)),
);

export function desktopUrl(environmentId: EnvironmentId, id: string) {
  const atom = mediaAccess(environmentId);
  appAtomRegistry.refresh(atom);

  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.map((access) =>
        withDeviceHubQuery(access.wsBase + "/" + encodeURIComponent(id), access),
      ),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}

const decodeUpload = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

// XHR reports upload progress, which fetch cannot for a request body.
export async function uploadDesktopIso(
  environmentId: EnvironmentId,
  file: File,
  progress: (fraction: number) => void,
  signal: AbortSignal,
) {
  const atom = mediaAccess(environmentId);
  appAtomRegistry.refresh(atom);

  const access = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
    ),
  );

  const name = file.name.replace(/[/\\\x00-\x1f]/g, "_").slice(0, 128) || "image.iso";
  const url = withDeviceHubQuery(access.httpBase + "/iso?name=" + encodeURIComponent(name), access);

  return new Promise<string>((resolve, reject) => {
    const request = new XMLHttpRequest();

    request.responseType = "json";
    request.open("POST", url);
    request.withCredentials = access.credentials;
    request.upload.onprogress = (event) => progress(event.loaded / file.size);
    request.onload = () => {
      const uploaded = decodeUpload(request.response);

      if (request.status < 300 && Option.isSome(uploaded)) resolve(uploaded.value.id);
      else reject(new Error(request.statusText));
    };

    request.onerror = () => reject(new Error("network"));
    request.onabort = () => reject(new Error("abort"));

    // Cancel can arrive while media access is still resolving.
    if (signal.aborted) return reject(new Error("abort"));
    signal.addEventListener("abort", () => request.abort(), { once: true });
    request.send(file);
  });
}
