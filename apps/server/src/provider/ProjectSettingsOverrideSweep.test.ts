import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "vite-plus/test";

import { deletedProjectOverridePatch } from "./ProjectSettingsOverrideSweep.ts";

const projectId = ProjectId.make("project-a");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");

describe("deletedProjectOverridePatch", () => {
  it("keeps only the cleanup policy and clears stored skill choices, then converges", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: true,
          worktreeCleanup: { mode: "off" as const },
          providerInstances: { [codex]: { enabled: true } },
          skillToggles: { [codex]: { pdf: false, docx: true }, [claude]: { xlsx: false } },
        },
      },
    };

    const patch = deletedProjectOverridePatch(settings.projectSettingsOverrides[projectId]);
    expect(patch).not.toBeNull();

    const swept = applyServerSettingsPatch(settings, {
      projectSettingsOverrides: { [projectId]: patch },
    });

    expect(swept.projectSettingsOverrides[projectId]).toEqual({
      worktreeCleanup: { mode: "off" },
      providerInstances: {},
    });

    const secondPatch = deletedProjectOverridePatch(swept.projectSettingsOverrides[projectId]);
    expect(NodeUtil.isDeepStrictEqual(swept.projectSettingsOverrides[projectId], secondPatch)).toBe(
      true,
    );
  });

  it("drops the entry when there is no cleanup policy to keep", () => {
    expect(deletedProjectOverridePatch({ skillToggles: { [codex]: { pdf: false } } })).toBeNull();
  });
});
