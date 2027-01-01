import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Predicate from "effect/Predicate";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";

export function projectInstructionsOf(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectId: ProjectId,
): string {
  return settings?.projectSettingsOverrides[projectId]?.projectInstructions ?? "";
}

/** Edits the instructions every thread in the project gets in its system prompt. */
export function ProjectInstructionsDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly settings: ServerSettings;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const textareaId = useId();
  const saved = projectInstructionsOf(props.settings, props.projectId);
  const [value, setValue] = useState(saved);
  const [saving, setSaving] = useState(false);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "project instructions update",
  });

  const save = async () => {
    const next = value.trim();
    setSaving(true);

    const result = await updateSettings({
      environmentId: props.environmentId,
      input: {
        patch: {
          projectSettingsOverrides: {
            [props.projectId]:
              next === ""
                ? clearProjectSettingsOverrides(props.settings, props.projectId, [
                    "projectInstructions",
                  ])
                : {
                    ...props.settings.projectSettingsOverrides[props.projectId],
                    projectInstructions: next,
                  },
          },
        },
      },
    });

    setSaving(false);

    if (!Predicate.isTagged(result, "Failure")) props.onClose();
  };

  return (
    <Dialog
      open
      // A stray click outside would drop unsaved instructions; Escape and Cancel still close.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Set project instructions</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Give agents relevant instructions and information for threads in{" "}
              <Var>{props.projectTitle}</Var>. They are added to every thread's system prompt.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Textarea
            id={textareaId}
            autoFocus
            aria-label={gt`Project instructions`}
            className="min-h-72"
            placeholder={gt`Think step by step and show reasoning for complex problems. Use specific examples.`}
            value={value}
            disabled={saving}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void save();
            }}
          />
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={saving || value.trim() === saved} onClick={() => void save()}>
            <T>Save instructions</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
