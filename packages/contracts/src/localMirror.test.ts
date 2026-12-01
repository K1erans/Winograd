import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ClientSettingsPatch,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  LocalMirrorManifestResponseSchema,
  LocalMirrorOpsRequestSchema,
  LocalMirrorPackMetaSchema,
  ServerSettings,
} from "./index.ts";

const decodeManifestResponse = Schema.decodeUnknownSync(LocalMirrorManifestResponseSchema);
const decodePackMeta = Schema.decodeUnknownSync(LocalMirrorPackMetaSchema);
const decodeOpsRequest = Schema.decodeUnknownSync(LocalMirrorOpsRequestSchema);
const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);

describe("localMirror contracts & preferSshOpen setting", () => {
  it("decodes manifest, pack meta, and ops schemas", () => {
    const manifest = decodeManifestResponse({
      workspaceRoot: "/work/repo",
      entries: [
        { kind: "dir", relativePath: "src", mtimeMs: 100 },
        {
          kind: "file",
          relativePath: "src/index.ts",
          sha256: "a".repeat(64),
          sizeBytes: 42,
          mtimeMs: 200,
          executable: false,
        },
      ],
      skippedLargeFiles: [{ relativePath: "data/big.bin", sizeBytes: 15_000_000, mtimeMs: 300 }],
      totalFiles: 1,
      totalBytes: 42,
    });

    expect(manifest.entries).toHaveLength(2);
    expect(manifest.skippedLargeFiles).toHaveLength(1);

    const packMeta = decodePackMeta({
      workspaceRoot: "/work/repo",
      dirs: ["src"],
      skippedLargeFiles: [],
      totalFiles: 1,
      totalBytes: 42,
    });

    expect(packMeta.dirs).toEqual(["src"]);

    const renameOp = decodeOpsRequest({
      op: "rename",
      workspaceRoot: "/work/repo",
      fromRelativePath: "src/a.ts",
      toRelativePath: "src/b.ts",
      expectedFromSha256: "b".repeat(64),
    });

    expect(renameOp.op).toBe("rename");
  });

  it("defaults preferSshOpen to false in ClientSettings and excludes it from ServerSettings", () => {
    expect(DEFAULT_CLIENT_SETTINGS.preferSshOpen).toBe(false);

    const decoded = decodeClientSettings({ preferSshOpen: true });
    expect(decoded.preferSshOpen).toBe(true);

    const patch = decodeClientSettingsPatch({ preferSshOpen: true });
    expect(patch.preferSshOpen).toBe(true);

    const serverDecoded = decodeServerSettings({
      preferSshOpen: true,
    });

    expect("preferSshOpen" in serverDecoded).toBe(false);
  });
});
