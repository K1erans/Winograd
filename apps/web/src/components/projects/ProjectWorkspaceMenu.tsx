import { T, useGT } from "gt-react";
import { ChevronDownIcon, MonitorIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import type { ProjectWorkspace } from "./projectsPage.logic";

export function ProjectWorkspaceMenu(props: {
  readonly workspaces: ReadonlyArray<ProjectWorkspace>;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly filter?: boolean;
}) {
  const gt = useGT();
  const current = props.workspaces.find((workspace) => workspace.key === props.value);

  return (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="ghost-muted" />}>
        <MonitorIcon />
        {props.filter ? null : <T>Run on</T>}
        <span className="max-w-44 truncate">{current?.label ?? gt`All environments`}</span>
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup value={props.value} onValueChange={props.onChange}>
          {props.filter ? (
            <MenuRadioItem closeOnClick value="">{gt`All environments`}</MenuRadioItem>
          ) : null}
          {props.workspaces.map(({ key, project, label }) => (
            <MenuRadioItem closeOnClick key={key} value={key}>
              <span className="flex min-w-0 max-w-72 flex-col">
                <span className="truncate">{label}</span>
                <span className="text-xs break-all text-muted-foreground">
                  {project.workspaceRoot}
                </span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
