import {
  AssetWorkspaceAssetNotFoundError,
  AuthFilesystemReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadId,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Option from "effect/Option";
import { Atom, AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  // SAFETY: widens an initial value to the type later writes use, which is always sound.
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  // SAFETY: widens an initial value to the type later writes use, which is always sound.
  phase: "connected" as "connected" | "offline",
  assetAtom: {},
  mint: vi.fn(),
  assetQuery: vi.fn(),
  executeQuery: vi.fn(),
  // SAFETY: widens an initial value to the type later writes use, which is always sound.
  preparedConnectionAtom: null as
    | import("effect/reactivity").Atom.Atom<
        import("effect/Option").Option<{ readonly httpBaseUrl: string }>
      >
    | null,
}));

vi.mock("react", () => ({ useCallback: <A>(callback: A) => callback }));

vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: <QueryAtom>(atom: QueryAtom) =>
    atom === state.assetAtom
      ? AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 })
      : AsyncResult.initial(false),
}));

vi.mock("./session", async () => {
  const Option = await import("effect/Option");

  return {
    environmentSession: {
      sessionStateAtom: () => ({}),
      preparedConnectionValueAtom: () => state.preparedConnectionAtom,
    },
    usePreparedConnection: () => Option.some({ httpBaseUrl: "https://host.test" }),
  };
});

vi.mock("./presentation", () => ({
  useEnvironmentPresentation: () => ({
    isReady: true,
    presentation: { connection: { phase: state.phase, error: null } },
  }),
}));

vi.mock("./query", () => ({
  useEnvironmentQuery: () => ({ data: state.session, error: null }),
}));

vi.mock("./projectClones", () => ({ environmentProjectCloneListAtom: () => null }));

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));

vi.mock("../connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => null },
}));

vi.mock("@t3tools/client-runtime/state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/assets")>()),
  createAssetEnvironmentAtoms: () => ({ createUrl: state.assetQuery }),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: state.executeQuery,
}));

vi.mock("./use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));

vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();

  return { ...gt, useMessages: () => gt.mFallback };
});

import {
  refreshAssetUrl,
  useRefreshAssetUrl,
  useAssetUrlState,
  type AssetUrlState,
} from "./assets";
import { assetResource } from "../lib/assetResource";

const AssetUrl = Data.taggedEnum<AssetUrlState>();

const environmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const resource = assetResource["media-file"]({ threadId, path: "/repo/image.png" });

const hostFile = (tag: "workspace-file" | "media-file") =>
  tag === "workspace-file"
    ? assetResource["workspace-file"]({ threadId, path: resource.path })
    : assetResource["media-file"]({ threadId, path: resource.path });

beforeEach(() => {
  state.session = null;
  state.phase = "connected";
  state.assetQuery.mockReset().mockReturnValue(state.assetAtom);
  state.mint
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }));
});

it.each(["workspace-file", "media-file"] as const)(
  "keeps %s loading until its file grant resolves",
  (_tag) => {
    expect(useAssetUrlState(environmentId, hostFile(_tag))).toEqual(AssetUrl.Loading());
    expect(state.assetQuery).not.toHaveBeenCalled();

    state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
    expect(useAssetUrlState(environmentId, hostFile(_tag))).toEqual(
      AssetUrl.Success({
        expiresAt: 1,
        url: "https://host.test/api/assets/image.png",
      }),
    );
  },
);

it("hides host assets with a denied grant while preserving attachments", () => {
  state.session = { authenticated: true, scopes: [] };
  expect(useAssetUrlState(environmentId, resource)).toEqual(
    AssetUrl.Failure({
      reason: "missing-file-access",
    }),
  );
  expect(state.assetQuery).not.toHaveBeenCalled();
  expect(
    useAssetUrlState(environmentId, assetResource.attachment({ attachmentId: "upload" })),
  ).toEqual(
    AssetUrl.Success({
      expiresAt: 1,
      url: "https://host.test/api/assets/image.png",
    }),
  );
});

it("lets the server authorize an explicit refresh before the client grant loads", async () => {
  await expect(useRefreshAssetUrl(environmentId, resource)()).resolves.toBe(
    "https://host.test/api/assets/image.png",
  );
  expect(state.mint).toHaveBeenCalledWith({ environmentId, input: { resource } });

  const denied = new EnvironmentAuthorizationError({
    message: "This connection cannot read host files.",
    requiredScope: AuthFilesystemReadScope,
  });

  state.mint.mockResolvedValue(AsyncResult.failure(Cause.fail(denied)));
  await expect(useRefreshAssetUrl(environmentId, resource)()).resolves.toBeNull();
});

it("rejects with the server's error and resolves null only without a connection", async () => {
  const missing = new AssetWorkspaceAssetNotFoundError({
    resource,
    checkedPath: "/repo/missing.png",
  });

  state.executeQuery.mockResolvedValue(AsyncResult.failure(Cause.fail(missing)));
  state.preparedConnectionAtom = Atom.make(Option.some({ httpBaseUrl: "https://host.test" }));
  await expect(refreshAssetUrl(environmentId, resource)).rejects.toBe(missing);

  state.preparedConnectionAtom = Atom.make(Option.none());
  await expect(refreshAssetUrl(environmentId, resource)).resolves.toBeNull();
});
