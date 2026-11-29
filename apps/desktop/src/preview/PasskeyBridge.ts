import type { CreateCredentialResult, GetCredentialResult } from "electron-webauthn";

import { PASSKEY_CREATE_CHANNEL, PASSKEY_GET_CHANNEL } from "./GuestProtocol.ts";

export type PasskeyCeremonyResult =
  | Extract<CreateCredentialResult, { success: true }>
  | Extract<GetCredentialResult, { success: true }>
  | { readonly success: false; readonly error: string };

type PasskeyChannel = typeof PASSKEY_CREATE_CHANNEL | typeof PASSKEY_GET_CHANNEL;

// Credential Management Level 1 added `mediation` to creation requests.
type CreationOptions = CredentialCreationOptions & {
  readonly mediation?: CredentialMediationRequirement;
};

type CeremonyOptions = PublicKeyCredentialCreationOptions | PublicKeyCredentialRequestOptions;

type CloneableValue =
  | ArrayBuffer
  | Uint8Array
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined
  | ReadonlyArray<CloneableValue>
  | { readonly [key: string]: CloneableValue };

type JsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

type AttestationResponseJson = {
  readonly clientDataJSON: string;
  readonly attestationObject: string;
  readonly authenticatorData: string;
  readonly transports: ReadonlyArray<string>;
  readonly publicKey?: string;
  readonly publicKeyAlgorithm: number;
};

type AssertionResponseJson = {
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  userHandle?: string;
};

type InvokePasskeyCeremony = (
  channel: PasskeyChannel,
  publicKey: CloneableValue,
) => Promise<PasskeyCeremonyResult>;

const NOT_ALLOWED_MESSAGE =
  "The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.";

const DOM_EXCEPTION_NAMES = new Set([
  "AbortError",
  "InvalidStateError",
  "NotAllowedError",
  "NotSupportedError",
  "SecurityError",
]);

const fromBase64Url = (value: string) => {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));

  return Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer;
};

const toBase64Url = (buffer: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");

const ceremonyError = (name: string) =>
  name === "TypeError"
    ? new TypeError("The passkey request options are invalid.")
    : new DOMException(
        NOT_ALLOWED_MESSAGE,
        DOM_EXCEPTION_NAMES.has(name) ? name : "NotAllowedError",
      );

// Chromium drops unknown members; discard uncloneable values instead of failing the ceremony.
const toCloneable = <T>(value: T): CloneableValue => {
  if (value instanceof ArrayBuffer) return value.slice(0);

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }

  if (Array.isArray(value)) return value.map(toCloneable);

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, member]) =>
        typeof member === "function" || member === undefined ? [] : [[key, toCloneable(member)]],
      ),
    );
  }

  if (value === null) return null;

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return value;
  }

  return undefined;
};

// Shadow native getters: they reject objects Chromium did not create, even with the correct prototype.
const withValues = <T extends object>(
  target: T,
  values: Partial<Omit<T, "toJSON">> & { readonly toJSON?: () => JsonValue },
) => {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true });
  }

  return target;
};

const prfOutputs = (prf: {
  readonly enabled?: boolean;
  readonly results?: { readonly first?: string; readonly second?: string };
}): AuthenticationExtensionsPRFOutputs => {
  const first = prf.results?.first;
  const second = prf.results?.second;
  const outputs: AuthenticationExtensionsPRFOutputs = {};

  if (prf.enabled !== undefined) outputs.enabled = prf.enabled;

  if (first !== undefined) {
    const results: AuthenticationExtensionsPRFValues = { first: fromBase64Url(first) };

    if (second !== undefined) results.second = fromBase64Url(second);
    outputs.results = results;
  }

  return outputs;
};

const extensionResultsJson = (results: AuthenticationExtensionsClientOutputs): JsonValue =>
  JSON.parse(
    JSON.stringify(results, (_key, value: JsonValue | ArrayBuffer) =>
      value instanceof ArrayBuffer ? toBase64Url(value) : value,
    ),
  );

const makeCredential = (input: {
  readonly id: string;
  readonly authenticatorAttachment: AuthenticatorAttachment | null;
  readonly response: AuthenticatorResponse;
  readonly responseJson: AttestationResponseJson | AssertionResponseJson;
  readonly extensionResults: AuthenticationExtensionsClientOutputs;
}) => {
  const toJson = () => {
    const base = { id: input.id, rawId: input.id, type: "public-key" } as const;
    const clientExtensionResults = extensionResultsJson(input.extensionResults);

    return input.authenticatorAttachment === null
      ? { ...base, response: input.responseJson, clientExtensionResults }
      : {
          ...base,
          authenticatorAttachment: input.authenticatorAttachment,
          response: input.responseJson,
          clientExtensionResults,
        };
  };

  // SAFETY: withValues shadows every member a page reads, so the native getters never run.
  return withValues(Object.create(PublicKeyCredential.prototype) as PublicKeyCredential, {
    id: input.id,
    rawId: fromBase64Url(input.id),
    type: "public-key",
    authenticatorAttachment: input.authenticatorAttachment,
    response: input.response,
    getClientExtensionResults: () => input.extensionResults,
    toJSON: toJson,
  });
};

const credentialFromCreateResult = (
  data: Extract<CreateCredentialResult, { success: true }>["data"],
) => {
  const transports = [...data.transports];
  const publicKey = data.publicKey.length > 0 ? data.publicKey : null;

  const extensionResults: AuthenticationExtensionsClientOutputs = {};

  if (data.extensions.credProps) extensionResults.credProps = { ...data.extensions.credProps };

  if (data.extensions.prf) extensionResults.prf = prfOutputs(data.extensions.prf);

  if (data.extensions.largeBlob) extensionResults.largeBlob = { ...data.extensions.largeBlob };

  const responseBase = {
    clientDataJSON: data.clientDataJSON,
    attestationObject: data.attestationObject,
    authenticatorData: data.authData,
    transports,
  };

  const responseJson: AttestationResponseJson =
    publicKey === null
      ? { ...responseBase, publicKeyAlgorithm: data.publicKeyAlgorithm }
      : { ...responseBase, publicKey, publicKeyAlgorithm: data.publicKeyAlgorithm };

  return makeCredential({
    id: data.credentialId,
    // The native layer cannot tell a synced passkey from a security key.
    authenticatorAttachment: null,
    response: withValues(
      // SAFETY: withValues shadows every member a page reads, so the native getters never run.
      Object.create(AuthenticatorAttestationResponse.prototype) as AuthenticatorAttestationResponse,
      {
        clientDataJSON: fromBase64Url(data.clientDataJSON),
        attestationObject: fromBase64Url(data.attestationObject),
        getTransports: () => [...transports],
        getAuthenticatorData: () => fromBase64Url(data.authData),
        getPublicKey: () => (publicKey === null ? null : fromBase64Url(publicKey)),
        getPublicKeyAlgorithm: () => data.publicKeyAlgorithm,
      },
    ),
    responseJson,
    extensionResults,
  });
};

const credentialFromGetResult = (data: Extract<GetCredentialResult, { success: true }>["data"]) => {
  const userHandle = data.userHandle.length > 0 ? data.userHandle : null;
  const { prf, largeBlob } = data.extensions ?? {};

  const extensionResults: AuthenticationExtensionsClientOutputs = {};

  if (prf) extensionResults.prf = prfOutputs(prf);

  if (largeBlob) {
    const largeBlobOutputs: AuthenticationExtensionsLargeBlobOutputs = {};

    if (largeBlob.blob !== undefined) largeBlobOutputs.blob = fromBase64Url(largeBlob.blob);

    if (largeBlob.written !== undefined) largeBlobOutputs.written = largeBlob.written;

    extensionResults.largeBlob = largeBlobOutputs;
  }

  const responseJson: AssertionResponseJson = {
    clientDataJSON: data.clientDataJSON,
    authenticatorData: data.authenticatorData,
    signature: data.signature,
  };

  if (userHandle !== null) responseJson.userHandle = userHandle;

  return makeCredential({
    id: data.credentialId,
    authenticatorAttachment: null,
    response: withValues(
      // SAFETY: withValues shadows every member a page reads, so the native getters never run.
      Object.create(AuthenticatorAssertionResponse.prototype) as AuthenticatorAssertionResponse,
      {
        clientDataJSON: fromBase64Url(data.clientDataJSON),
        authenticatorData: fromBase64Url(data.authenticatorData),
        signature: fromBase64Url(data.signature),
        userHandle: userHandle === null ? null : fromBase64Url(userHandle),
      },
    ),
    responseJson,
    extensionResults,
  });
};

const abortReason = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

/** Keep conditional requests native so autofill and upgrades cannot open a modal sheet unprompted. */
export function installPasskeyBridge(invoke: InvokePasskeyCeremony) {
  if (typeof CredentialsContainer === "undefined" || typeof PublicKeyCredential === "undefined") {
    return;
  }

  const run = async (
    channel: PasskeyChannel,
    publicKey: CeremonyOptions,
    signal: AbortSignal | undefined,
  ): Promise<PublicKeyCredential> => {
    if (signal?.aborted) throw abortReason(signal);

    const ceremony = invoke(channel, toCloneable(publicKey)).then(
      (result) => {
        if (!result.success) throw ceremonyError(result.error);

        return "attestationObject" in result.data
          ? credentialFromCreateResult(result.data)
          : credentialFromGetResult(result.data);
      },
      (cause: unknown) => {
        throw cause instanceof DOMException || cause instanceof TypeError
          ? cause
          : ceremonyError("NotAllowedError");
      },
    );

    if (!signal) return ceremony;

    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      ceremony.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  };

  const container = CredentialsContainer.prototype;
  const nativeCreate = container.create;
  const nativeGet = container.get;

  const define = <T extends object, K extends keyof T>(target: T, key: K, value: T[K]) =>
    Object.defineProperty(target, key, { value, configurable: true, writable: true });

  define(
    container,
    "create",
    function create(this: CredentialsContainer, options?: CreationOptions) {
      return options?.publicKey && options.mediation !== "conditional"
        ? run(PASSKEY_CREATE_CHANNEL, options.publicKey, options.signal)
        : nativeCreate.call(this, options);
    },
  );
  define(
    container,
    "get",
    function get(this: CredentialsContainer, options?: CredentialRequestOptions) {
      return options?.publicKey && options.mediation !== "conditional"
        ? run(PASSKEY_GET_CHANNEL, options.publicKey, options.signal)
        : nativeGet.call(this, options);
    },
  );

  define(PublicKeyCredential, "isUserVerifyingPlatformAuthenticatorAvailable", async () => true);
  define(PublicKeyCredential, "isConditionalMediationAvailable", async () => false);
  const nativeCapabilities = PublicKeyCredential.getClientCapabilities;

  if (typeof nativeCapabilities === "function") {
    define(PublicKeyCredential, "getClientCapabilities", async () => ({
      ...(await nativeCapabilities.call(PublicKeyCredential)),
      conditionalCreate: false,
      conditionalGet: false,
      hybridTransport: true,
      passkeyPlatformAuthenticator: true,
      userVerifyingPlatformAuthenticator: true,
    }));
  }
}
