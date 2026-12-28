import type { AddonId, AddonLogLine, EnvironmentId } from "@t3tools/contracts";
import { Predicate } from "effect";
import { T, useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";

import { useAddonLogs, useAddonSource, useRemoveAddon } from "../../../addons/hooks";
import { formatEnvironmentQueryError } from "../../../state/query";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Dialog, DialogPopup } from "../../ui/dialog";
import { Label } from "../../ui/label";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { AddonSourceForm } from "./AddonSourceForm";
import { AddonLogsView, AddonSourceView } from "./AddonViewDialogs";

interface AddonRef {
  readonly id: AddonId;
  readonly name: string;
}

type Session =
  | { readonly kind: "install" }
  | { readonly kind: "edit"; readonly addon: AddonRef; readonly source: string }
  | { readonly kind: "source"; readonly addon: AddonRef; readonly source: string }
  | { readonly kind: "logs"; readonly addon: AddonRef; readonly lines: ReadonlyArray<AddonLogLine> }
  | { readonly kind: "remove"; readonly addon: AddonRef };

/** Install, edit, view the source of, read the logs of and remove an environment's add-ons. */
export function useAddonDialogs({
  environmentId,
  onInstalled,
}: {
  readonly environmentId: EnvironmentId;
  readonly onInstalled: (id: AddonId) => void;
}) {
  const [session, setSession] = useState<{ readonly value: Session; readonly id: number } | null>(
    null,
  );

  // Never reset, so a request that finishes late can't touch a dialog opened after it.
  const sessions = useRef(0);
  const getSource = useAddonSource();
  const getLogs = useAddonLogs();
  const open = (value: Session) => setSession({ value, id: ++sessions.current });

  const openWithSource = async (addon: AddonRef, kind: "edit" | "source") => {
    const result = await getSource({ environmentId, input: { id: addon.id } });

    // A failure has already been reported by the command.
    if (Predicate.isTagged(result, "Success")) open({ kind, addon, source: result.value.source });
  };

  const fetchLogs = async (addon: AddonRef) => {
    const result = await getLogs({ environmentId, input: { id: addon.id } });

    return Predicate.isTagged(result, "Success") ? result.value.lines : null;
  };

  const refreshLogs = async (addon: AddonRef, sessionId: number) => {
    const lines = await fetchLogs(addon);

    if (lines === null) return;
    setSession((current) =>
      current?.id === sessionId && current.value.kind === "logs"
        ? { ...current, value: { ...current.value, lines } }
        : current,
    );
  };

  const close = (sessionId: number) =>
    setSession((current) => (current?.id === sessionId ? null : current));

  const body = (current: { readonly value: Session; readonly id: number }) => {
    const value = current.value;
    const onClose = () => close(current.id);

    switch (value.kind) {
      case "install":
        return (
          <AddonSourceForm
            key={current.id}
            environmentId={environmentId}
            addon={null}
            initialSource=""
            onClose={onClose}
            onInstalled={onInstalled}
          />
        );
      case "edit":
        return (
          <AddonSourceForm
            key={current.id}
            environmentId={environmentId}
            addon={value.addon}
            initialSource={value.source}
            onClose={onClose}
            onInstalled={onInstalled}
          />
        );
      case "source":
        return <AddonSourceView name={value.addon.name} source={value.source} onClose={onClose} />;
      case "logs":
        return (
          <AddonLogsView
            name={value.addon.name}
            lines={value.lines}
            onRefresh={() => refreshLogs(value.addon, current.id)}
            onClose={onClose}
          />
        );
      case "remove":
        return null;
    }
  };

  const removing = session?.value.kind === "remove" ? session.value.addon : null;

  const dialog = (
    <>
      <Dialog
        open={session !== null && session.value.kind !== "remove"}
        onOpenChange={(next) => {
          if (!next) setSession(null);
        }}
      >
        <DialogPopup className="max-w-2xl">{session === null ? null : body(session)}</DialogPopup>
      </Dialog>
      <RemoveAddonDialog
        key={session?.id}
        environmentId={environmentId}
        addon={removing}
        onClose={() => session !== null && close(session.id)}
      />
    </>
  );

  return {
    install: () => open({ kind: "install" }),
    editSource: (addon: AddonRef) => void openWithSource(addon, "edit"),
    viewSource: (addon: AddonRef) => void openWithSource(addon, "source"),
    viewLogs: async (addon: AddonRef) => {
      const lines = await fetchLogs(addon);

      if (lines !== null) open({ kind: "logs", addon, lines });
    },
    remove: (addon: AddonRef) => open({ kind: "remove", addon }),
    dialog,
  };
}

function RemoveAddonDialog({
  environmentId,
  addon,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly addon: AddonRef | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const checkboxId = useId();
  const remove = useRemoveAddon();
  const [deleteData, setDeleteData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const submit = async (target: AddonRef) => {
    setBusy(true);
    setFailure(null);
    const result = await remove({ environmentId, input: { id: target.id, deleteData } });
    setBusy(false);

    if (Predicate.isTagged(result, "Failure")) {
      setFailure(formatEnvironmentQueryError(result.cause, m));

      return;
    }

    if (!result.value.ok) {
      setFailure(result.value.message);

      return;
    }

    onClose();
    toastManager.add({ type: "success", title: gt`Removed ${{ name: target.name }}` });
  };

  return (
    <AlertDialog
      open={addon !== null}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Remove ${{ name: addon?.name ?? "" }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              Its file is deleted from this server and everything it added goes away. Settings and
              stored data stay unless you delete them too.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid gap-3 px-6 pb-4">
          <div className="flex items-center gap-2">
            <Checkbox
              id={checkboxId}
              checked={deleteData}
              disabled={busy}
              onCheckedChange={(checked) => setDeleteData(checked === true)}
            />
            <Label htmlFor={checkboxId}>
              <T>Also delete its stored data</T>
            </Label>
          </div>
          {failure !== null ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          ) : null}
        </div>
        <AlertDialogFooter>
          <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={busy || addon === null}
            onClick={() => addon !== null && void submit(addon)}
          >
            {busy ? <Spinner size="sm" /> : null}
            <T>Remove</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
