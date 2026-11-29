import { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useFileDownload } from "./useFileDownload";

const state = await vi.hoisted(async () => {
  const { AsyncResult } = await import("effect/reactivity");

  return {
    canRead: true,
    createUrl: vi.fn(async () => AsyncResult.success({ relativeUrl: "/api/assets/t/a.zip" })),
    download: vi.fn(async () => {}),
  };
});

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (text: string) => text,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canRead,
  // SAFETY: the download reads only `httpBaseUrl` from the prepared connection.
  readPreparedConnection: () => ({ httpBaseUrl: "https://host.example/" }) as never,
}));

vi.mock("~/state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.createUrl }));

vi.mock("../media/mediaContent", () => ({ downloadMedia: state.download }));

const environmentId = EnvironmentId.make("env");
const DraftWorkspaceFileResource = AssetResource.members[2];

it("saves the host file through an attachment asset URL, and only with file access", async () => {
  const downloaded = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(async () => downloaded.resolve());
  useFileDownload(environmentId)!("/repo", Promise.resolve("/repo/dist/a.zip"));
  await downloaded.promise;
  expect(state.download).toHaveBeenCalledWith("https://host.example/api/assets/t/a.zip", "a.zip");
  expect(state.createUrl).toHaveBeenCalledWith({
    environmentId,
    input: {
      resource: DraftWorkspaceFileResource.make(
        { cwd: "/repo", path: "/repo/dist/a.zip", disposition: "attachment" },
        { disableChecks: true },
      ),
    },
  });
  state.canRead = false;
  expect(useFileDownload(environmentId)).toBeNull();
});
