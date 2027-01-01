import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import {
  closeProjectNestingDialog,
  useCreateSubProject,
  useMoveProject,
  useProjectNestingDialog,
  useProjectNestingSupported,
  type ProjectNestingDialogRequest,
} from "../../projectNesting";
import { useProject, useProjects, useServerConfigs, waitForProject } from "../../state/entities";
import { projectMoveChoices, projectMoveOptions } from "../Sidebar.drag";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";

/** The "New sub-project" and "Move into…" dialogs a project menu opens, on every route. */
export function ProjectNestingDialogHost() {
  const request = useProjectNestingDialog();

  if (request === null) return null;

  const key = `${request.kind}:${request.environmentId}:${request.projectId}`;

  return request.kind === "new-sub-project" ? (
    <NewSubProjectDialog key={key} request={request} />
  ) : (
    <MoveIntoDialog key={key} request={request} />
  );
}

export function NestingDialog(props: {
  title: string;
  description: string;
  formId: string;
  pending: boolean;
  canSubmit: boolean;
  submitLabel: string;
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.pending) props.onClose();
      }}
    >
      <DialogPopup showCloseButton={!props.pending}>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{props.description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={props.formId}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();

              if (props.canSubmit && !props.pending) props.onSubmit();
            }}
          >
            {props.children}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose} disabled={props.pending}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={props.formId} disabled={props.pending || !props.canSubmit}>
            {props.submitLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function NewSubProjectDialog({ request }: { readonly request: ProjectNestingDialogRequest }) {
  const gt = useGT();
  const router = useRouter();
  const parent = useProject(scopeProjectRef(request.environmentId, request.projectId));
  const createSubProject = useCreateSubProject();
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);

  const submit = async () => {
    setPending(true);
    const projectId = await createSubProject(request.environmentId, request.projectId, name);
    setPending(false);

    if (projectId === null) return;
    closeProjectNestingDialog();

    const projectRef = scopeProjectRef(request.environmentId, projectId);
    // The page renders from the synced record; a slow sync still lands on it, just later.
    await waitForProject(projectRef, 3_000).catch(() => null);
    await router.navigate({
      to: "/projects/$environmentId/$projectId",
      params: { environmentId: request.environmentId, projectId },
    });
  };

  return (
    <NestingDialog
      title={gt`New sub-project`}
      description={gt`Creates a project in a new folder inside ${{ project: parent?.title ?? "" }}.`}
      formId="new-sub-project-form"
      pending={pending}
      canSubmit={name.trim().length > 0}
      submitLabel={pending ? gt`Creating…` : gt`Create`}
      onSubmit={() => void submit()}
      onClose={closeProjectNestingDialog}
    >
      <Input
        aria-label={gt`Project name`}
        placeholder={gt`Project name`}
        value={name}
        autoFocus
        disabled={pending}
        onChange={(event) => setName(event.target.value)}
      />
    </NestingDialog>
  );
}

const TOP_LEVEL = "top-level";

function MoveIntoDialog({ request }: { readonly request: ProjectNestingDialogRequest }) {
  const gt = useGT();
  const projectRef = scopeProjectRef(request.environmentId, request.projectId);
  const project = useProject(projectRef);
  const projects = useProjects();
  const nestingSupported = useProjectNestingSupported(request.environmentId);

  const scratchWorkspaceRoot =
    useServerConfigs().get(request.environmentId)?.scratchWorkspaceRoot ?? null;

  const moveProject = useMoveProject();
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<ProjectId | typeof TOP_LEVEL | null>(null);
  const [pending, setPending] = useState(false);

  const choices =
    project === null
      ? { topLevel: false, parents: [] }
      : projectMoveChoices(
          projectMoveOptions({ project, projects, nestingSupported, scratchWorkspaceRoot }),
          projects,
          query,
        );

  const submit = async () => {
    if (selection === null) return;
    setPending(true);
    const moved = await moveProject(projectRef, selection === TOP_LEVEL ? null : selection);
    setPending(false);

    if (moved) closeProjectNestingDialog();
  };

  return (
    <NestingDialog
      title={gt`Move into…`}
      description={gt`Puts ${{ project: project?.title ?? "" }} inside another project. Its folder stays where it is.`}
      formId="move-into-project-form"
      pending={pending}
      canSubmit={selection !== null}
      submitLabel={pending ? gt`Moving…` : gt`Move`}
      onSubmit={() => void submit()}
      onClose={closeProjectNestingDialog}
    >
      <Input
        type="search"
        aria-label={gt`Search projects`}
        placeholder={gt`Search projects`}
        value={query}
        autoFocus
        onChange={(event) => setQuery(event.target.value)}
      />
      <RadioGroup
        aria-label={gt`Destination`}
        value={selection ?? ""}
        // SAFETY: the only Radio values in this group are project ids and TOP_LEVEL.
        onValueChange={(value) => setSelection(value as ProjectId | typeof TOP_LEVEL)}
        disabled={pending}
      >
        {choices.topLevel ? (
          <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-border p-3">
            <Radio value={TOP_LEVEL} />
            <span className="text-sm font-medium">
              <T>Top level</T>
            </span>
          </label>
        ) : null}
        {choices.parents.map((choice) => (
          <label
            key={choice.id}
            className="flex cursor-pointer items-center gap-3 rounded-lg border border-border p-3"
          >
            <Radio value={choice.id} />
            <span className="min-w-0 truncate text-sm font-medium">{choice.label}</span>
          </label>
        ))}
        {!choices.topLevel && choices.parents.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No project can hold this one.</T>
          </p>
        ) : null}
      </RadioGroup>
    </NestingDialog>
  );
}
