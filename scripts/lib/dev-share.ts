/** Vite proxies the backend, so only the web port needs a share mapping. */

import {
  buildTailscaleHttpsBaseUrl,
  disableTailscaleServe,
  ensureTailscaleServe,
  readTailscaleServeRootHolder,
  readTailscaleStatus,
  type TailscaleCommandError,
  type TailscaleServeHttpsDisabledError,
  type TailscaleStderrDiagnostic,
} from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ChildProcessSpawner } from "effect/process";
import { Match, Predicate } from "effect";

/** Log fixed diagnostics; tailscale stderr can contain auth keys and node names. */
const DIAGNOSTIC_EXPLANATIONS: Record<TailscaleStderrDiagnostic, string | undefined> = {
  "no-existing-handler": "no mapping existed for that port",
  "not-logged-in": "this machine is not logged into a tailnet — run `tailscale up`",
  "not-running": "Tailscale is not running; start it and try again",
  "permission-denied": "permission denied — `tailscale serve` may need elevated privileges",
  "unsupported-target": "this Tailscale install can only proxy to localhost",
  unknown: undefined,
};

const explainCommandFailure = (
  error: TailscaleCommandError | TailscaleServeHttpsDisabledError,
): string | undefined =>
  Match.value(error).pipe(
    Match.tag(
      "TailscaleServeHttpsDisabledError",
      () =>
        "HTTPS is not enabled on this tailnet — enable HTTPS certificates at https://login.tailscale.com/admin/dns",
    ),
    Match.tag("TailscaleCommandExitError", (exitError) =>
      exitError.stderrDiagnostic !== undefined
        ? (DIAGNOSTIC_EXPLANATIONS[exitError.stderrDiagnostic] ??
          "run the command by hand to see why")
        : undefined,
    ),
    Match.orElse(() => undefined),
  );

export class TailscaleUnavailableError extends Schema.TaggedError<TailscaleUnavailableError>()(
  "TailscaleUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "could not talk to tailscale";
  }

  get hint(): string {
    return "Is Tailscale installed and tailscaled running? Try `tailscale status` — or drop --share and open the printed localhost URL.";
  }
}

export class TailnetNameMissingError extends Schema.TaggedError<TailnetNameMissingError>()(
  "TailnetNameMissingError",
  {},
) {
  override get message(): string {
    return "this machine has no tailnet DNS name";
  }

  get hint(): string {
    return "Run `tailscale up` and make sure MagicDNS is enabled.";
  }
}

export class DevServeFailedError extends Schema.TaggedError<DevServeFailedError>()(
  "DevServeFailedError",
  {
    stage: Schema.Literals(["read-existing", "clear-existing", "serve"]),
    webPort: Schema.Number,
    explanation: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const port = String(this.webPort);

    const base = Match.value(this.stage).pipe(
      Match.when(
        "read-existing",
        () => `could not read the existing mapping for port ${port}, so it was left alone`,
      ),
      Match.when(
        "clear-existing",
        () =>
          `could not clear the existing mapping for port ${port}. Run \`tailscale serve --https=${port} --set-path=/ off\` and retry`,
      ),
      Match.orElse(
        () =>
          `could not serve port ${port} on the tailnet (it is no longer served; any previous mapping for it was cleared before this attempt)`,
      ),
    );

    return this.explanation ? `${base}: ${this.explanation}` : base;
  }

  get hint(): undefined {
    return undefined;
  }
}

export class DevServePortTakenError extends Schema.TaggedError<DevServePortTakenError>()(
  "DevServePortTakenError",
  { webPort: Schema.Number },
) {
  override get message(): string {
    return `tailnet port ${String(this.webPort)} already serves another running server, so it was left alone`;
  }

  get hint(): string {
    return `Pick another port with T3CODE_PORT_OFFSET, or remove that mapping with \`tailscale serve --https=${String(this.webPort)} --set-path=/ off\` if nothing needs it.`;
  }
}

export type DevShareError =
  | TailscaleUnavailableError
  | TailnetNameMissingError
  | DevServeFailedError
  | DevServePortTakenError;

interface UnshareDevServerResult {
  readonly cleared: boolean;
  readonly explanation?: string | undefined;
  readonly cause?: TailscaleCommandError | undefined;
}

interface MutableDevServeFailedFields {
  stage: "read-existing" | "clear-existing" | "serve";
  webPort: number;
  explanation?: string;
  cause?: unknown;
}

const createDevServeFailedError = (input: {
  readonly stage: "read-existing" | "clear-existing" | "serve";
  readonly webPort: number;
  readonly explanation?: string | undefined;
  readonly cause?: TailscaleCommandError | TailscaleServeHttpsDisabledError | Error | undefined;
}): DevServeFailedError => {
  const fields: MutableDevServeFailedFields = {
    stage: input.stage,
    webPort: input.webPort,
  };

  if (input.explanation !== undefined) {
    fields.explanation = input.explanation;
  }

  if (input.cause !== undefined) {
    fields.cause = input.cause;
  }

  return new DevServeFailedError(fields);
};

interface MutableNotClearedResult {
  cleared: false;
  explanation?: string;
  cause: TailscaleCommandError;
}

const createNotClearedResult = (error: TailscaleCommandError): UnshareDevServerResult => {
  const explanation = explainCommandFailure(error);

  const result: MutableNotClearedResult = {
    cleared: false,
    cause: error,
  };

  if (explanation !== undefined) {
    result.explanation = explanation;
  }

  return result;
};

/** Finalizer cleanup must be uninterruptible or cancellation can leave stale mappings. */
export const unshareDevServer = (
  webPort: number,
): Effect.Effect<UnshareDevServerResult, never, ChildProcessSpawner.ChildProcessSpawner> =>
  disableTailscaleServe({ servePort: webPort }).pipe(
    Effect.as({ cleared: true } as const),
    Effect.catchTags({
      TailscaleCommandExitError: (error) =>
        Effect.succeed(
          error.stderrDiagnostic === "no-existing-handler"
            ? ({ cleared: true } as const)
            : createNotClearedResult(error),
        ),
    }),
    Effect.catch((error) => Effect.succeed(createNotClearedResult(error))),
    Effect.uninterruptible,
  );

export interface DevShareResult {
  readonly url: string;
  readonly host: string;
}

/**
 * Publishes `webPort` on the tailnet. The tailnet port always matches the web
 * port so the URL is stable; `localTarget` points it at the backend instead
 * when the backend serves a built client (`--built`).
 */
export const shareDevServer = Effect.fn("devShare.shareDevServer")(function* (input: {
  readonly webPort: number;
  readonly localTarget?: { readonly port: number; readonly host: string };
}) {
  const status = yield* readTailscaleStatus.pipe(
    Effect.mapError((error) => new TailscaleUnavailableError({ cause: error })),
  );

  if (status.magicDnsName === null) {
    return yield* new TailnetNameMissingError();
  }

  const target = input.localTarget ?? { port: input.webPort, host: "127.0.0.1" };

  // A mapping left by an earlier run, or one dialing a dead loopback port, is safe to replace.
  const holder = yield* readTailscaleServeRootHolder(input.webPort, {
    port: target.port,
    host: target.host.replace(/^\[|\]$/gu, ""),
  }).pipe(
    Effect.mapError((error) => {
      const explanation = Predicate.isTagged(error, "TailscaleStatusParseError")
        ? undefined
        : explainCommandFailure(error);

      return createDevServeFailedError({
        stage: "read-existing",
        webPort: input.webPort,
        explanation,
        cause: error,
      });
    }),
  );

  if (holder === "other") {
    return yield* new DevServePortTakenError({ webPort: input.webPort });
  }

  const cleared = yield* unshareDevServer(input.webPort);

  if (!cleared.cleared) {
    // Refuse stale routes: the page could load while /ws and /api still point at a dead backend.
    return yield* createDevServeFailedError({
      stage: "clear-existing",
      webPort: input.webPort,
      explanation: cleared.explanation,
      cause: cleared.cause,
    });
  }

  // Vite binds 127.0.0.1; a `localhost` target could reach another account's ::1 listener.
  yield* ensureTailscaleServe({
    localPort: target.port,
    servePort: input.webPort,
    localHost: target.host,
  }).pipe(
    Effect.mapError((error) =>
      createDevServeFailedError({
        stage: "serve",
        webPort: input.webPort,
        explanation: explainCommandFailure(error),
        cause: error,
      }),
    ),
  );

  return {
    url: buildTailscaleHttpsBaseUrl({
      magicDnsName: status.magicDnsName,
      servePort: input.webPort,
    }),
    host: status.magicDnsName,
  } satisfies DevShareResult;
});
