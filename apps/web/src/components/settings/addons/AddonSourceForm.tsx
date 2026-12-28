import type { AddonId, EnvironmentId } from "@t3tools/contracts";
import { Predicate } from "effect";
import { T, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useId, useState } from "react";

import { useInstallAddon, useUpdateAddon } from "../../../addons/hooks";
import { formatEnvironmentQueryError } from "../../../state/query";
import { Alert, AlertDescription, AlertTitle } from "../../ui/alert";
import { Button } from "../../ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../../ui/dialog";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { addonProblemText } from "./addons.logic";

/** Pasting a new add-on, or editing an installed one's source. */
export function AddonSourceForm({
  environmentId,
  addon,
  initialSource,
  onClose,
  onInstalled,
}: {
  readonly environmentId: EnvironmentId;
  /** Null to install a new one. */
  readonly addon: { readonly id: AddonId; readonly name: string } | null;
  readonly initialSource: string;
  readonly onClose: () => void;
  readonly onInstalled: (id: AddonId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const install = useInstallAddon();
  const update = useUpdateAddon();
  const [source, setSource] = useState(initialSource);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const submit = async () => {
    setSaving(true);
    setFailure(null);

    const result =
      addon === null
        ? await install({ environmentId, input: { source } })
        : await update({ environmentId, input: { id: addon.id, source } });

    setSaving(false);

    if (Predicate.isTagged(result, "Failure")) {
      setFailure(formatEnvironmentQueryError(result.cause, m));

      return;
    }

    if (!result.value.ok) {
      setFailure(addonProblemText(result.value.message, result.value.line, m));

      return;
    }

    onClose();

    if (addon === null) {
      onInstalled(result.value.id);
    } else {
      toastManager.add({ type: "success", title: gt`Saved ${{ name: addon.name }}` });
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {addon === null ? gt`Add an add-on` : gt`Edit ${{ name: addon.name }}`}
        </DialogTitle>
        <DialogDescription>
          {addon === null ? (
            <T>Paste the add-on's TypeScript file. It starts running as soon as it installs.</T>
          ) : (
            <T>Saving reloads the add-on with this source.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Alert variant="warning">
            <TriangleAlertIcon aria-hidden />
            <AlertTitle>
              <T>An add-on runs with full access to this machine</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                It can read and change your files, run commands and use your accounts, the same as
                you can. Only paste code you wrote or trust.
              </T>
            </AlertDescription>
          </Alert>
          <textarea
            value={source}
            rows={16}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            aria-label={gt`Add-on source`}
            aria-invalid={failure !== null}
            placeholder={gt`export default T3.addon({ … })`}
            className="max-h-[50vh] min-h-48 w-full resize-y rounded-lg border border-input bg-background p-3 font-mono text-xs text-foreground shadow-xs/5 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-invalid:border-destructive/36 dark:bg-input/32"
            onChange={(event) => setSource(event.target.value)}
          />
          {failure !== null ? (
            <p
              role="alert"
              className="font-mono text-xs whitespace-pre-wrap text-destructive-foreground"
            >
              {failure}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          form={formId}
          disabled={saving || source.trim() === ""}
          aria-busy={saving}
        >
          {saving ? <Spinner size="sm" /> : null}
          {addon === null ? <T>Install</T> : <T>Save</T>}
        </Button>
      </DialogFooter>
    </>
  );
}
