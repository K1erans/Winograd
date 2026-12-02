import {
  normalizeLocalMirrorFilterOverrides,
  normalizeLocalMirrorGlob,
} from "@t3tools/shared/localMirrorFilter";
import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function GlobPatternListEditor({
  ariaLabel,
  placeholder,
  patterns,
  disabled,
  onChange,
}: {
  readonly ariaLabel: string;
  readonly placeholder: string;
  readonly patterns: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (next: readonly string[]) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");

  const addPattern = () => {
    const cleaned = normalizeLocalMirrorGlob(draft);

    if (cleaned === null) return;

    if (!patterns.includes(cleaned)) {
      onChange([...patterns, cleaned]);
    }

    setDraft("");
  };

  return (
    <div className="mt-2.5 flex flex-col gap-2 pb-1">
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          value={draft}
          disabled={disabled}
          aria-label={ariaLabel}
          placeholder={placeholder}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;

            if (event.key !== "Enter") return;
            event.preventDefault();
            addPattern();
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || draft.trim().length === 0}
          onClick={addPattern}
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
          <T>Add</T>
        </Button>
      </div>
      {patterns.length > 0 ? (
        <ul aria-label={ariaLabel} className="flex flex-wrap gap-1.5">
          {patterns.map((pattern) => (
            <li
              key={pattern}
              className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 font-mono text-xs"
            >
              <span>{pattern}</span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                disabled={disabled}
                aria-label={gt("Remove {pattern}", { pattern })}
                onClick={() => onChange(patterns.filter((item) => item !== pattern))}
              >
                <XIcon aria-hidden="true" className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Per-project include/exclude glob overrides for Local Mirror workspace syncing. */
export function ProjectLocalMirrorFilterSettings() {
  const scope = useOptionalSettingsScope();

  if (scope === null) return null;

  return <ProjectLocalMirrorFilterSettingsContent scope={scope} />;
}

function ProjectLocalMirrorFilterSettingsContent({
  scope,
}: {
  readonly scope: NonNullable<ReturnType<typeof useOptionalSettingsScope>>;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const filter = useScopedSettings((settings) => settings.localMirrorFilter);
  const updateScopedSettings = useUpdateScopedSettings();

  const disabled = scope.connectedEnvironments.length === 0;
  const normalized = normalizeLocalMirrorFilterOverrides(filter);

  const updateFilter = (next: {
    readonly includeGlobs: readonly string[];
    readonly excludeGlobs: readonly string[];
  }) => {
    updateScopedSettings({
      localMirrorFilter: normalizeLocalMirrorFilterOverrides(next),
    });
  };

  return (
    <SettingsSection title={gt("Local Mirror filters")}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          Local Mirror syncs workspace files and dotfiles by default, skipping built-in heavy build
          or dependency folders and files over 10 MB. VCS metadata (.git) and internal server files
          are always blocked.
        </T>
      </p>
      <SettingsRow
        serverScoped
        settingKeys={["localMirrorFilter"]}
        {...setting("project-local-mirror-include-globs")}
        title={gt("Include globs")}
        description={gt(
          "Re-include specific paths inside default excluded folders (for example, dist/public/**).",
        )}
        resetAction={
          normalized.includeGlobs.length > 0 ? (
            <SettingResetButton
              ariaLabel={gt("Clear include globs")}
              disabled={disabled}
              onClick={() =>
                updateFilter({
                  includeGlobs: [],
                  excludeGlobs: normalized.excludeGlobs,
                })
              }
            />
          ) : null
        }
      >
        <GlobPatternListEditor
          ariaLabel={gt("Local Mirror include globs")}
          placeholder={gt("dist/public/**")}
          patterns={normalized.includeGlobs}
          disabled={disabled}
          onChange={(nextIncludeGlobs) =>
            updateFilter({
              includeGlobs: nextIncludeGlobs,
              excludeGlobs: normalized.excludeGlobs,
            })
          }
        />
      </SettingsRow>
      <SettingsRow
        serverScoped
        settingKeys={["localMirrorFilter"]}
        {...setting("project-local-mirror-exclude-globs")}
        title={gt("Exclude globs")}
        description={gt(
          "Skip additional heavy directories or file patterns during bulk Local Mirror sync (for example, datasets/** or *.parquet).",
        )}
        resetAction={
          normalized.excludeGlobs.length > 0 ? (
            <SettingResetButton
              ariaLabel={gt("Clear exclude globs")}
              disabled={disabled}
              onClick={() =>
                updateFilter({
                  includeGlobs: normalized.includeGlobs,
                  excludeGlobs: [],
                })
              }
            />
          ) : null
        }
      >
        <GlobPatternListEditor
          ariaLabel={gt("Local Mirror exclude globs")}
          placeholder={gt("datasets/**")}
          patterns={normalized.excludeGlobs}
          disabled={disabled}
          onChange={(nextExcludeGlobs) =>
            updateFilter({
              includeGlobs: normalized.includeGlobs,
              excludeGlobs: nextExcludeGlobs,
            })
          }
        />
      </SettingsRow>
    </SettingsSection>
  );
}
