import { T } from "gt-react";
import { createContext, use, type ReactNode } from "react";
import { Separator } from "~/components/ui/separator";

export const DesktopChrome = createContext<{
  fullscreen: boolean;
  poppedOut: boolean;
  switcher: ReactNode;
  actions: ReactNode;
  /** Reports each separate window opening or closing, so the thread keeps its desktops mounted. */
  onPoppedOut: (open: boolean) => void;
}>({ fullscreen: false, poppedOut: false, switcher: null, actions: null, onPoppedOut: () => {} });

const revealed =
  "opacity-0 pointer-events-none transition-opacity duration-150 group-hover/bar:pointer-events-auto group-hover/bar:opacity-100 group-has-[:focus-visible]/bar:pointer-events-auto group-has-[:focus-visible]/bar:opacity-100";

export function FullscreenBar({
  title,
  locked,
  children,
}: {
  title?: string;
  locked?: boolean;
  children?: ReactNode;
}) {
  const { switcher, actions } = use(DesktopChrome);

  return (
    <div
      data-screen-bar={title ? "" : undefined}
      className="group/bar absolute inset-x-0 top-0 z-20 h-2 [@media(hover:none)]:static [@media(hover:none)]:flex [@media(hover:none)]:h-auto [@media(hover:none)]:justify-center [@media(hover:none)]:pt-1"
    >
      <div
        className={`${revealed} absolute top-1.5 left-1/2 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-1 rounded-lg border bg-popover/90 p-1 text-xs text-popover-foreground shadow-lg [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:static [@media(hover:none)]:translate-x-0 [@media(hover:none)]:opacity-100 [@media(hover:none)]:shadow-none`}
      >
        {title ? (
          <>
            <span className="min-w-0 truncate px-2 font-medium">{title}</span>
            <Separator orientation="vertical" className="h-4" />
          </>
        ) : null}
        {switcher}
        <Separator orientation="vertical" className="h-4" />
        {children}
        {actions}
      </div>
      <p
        className={`${revealed} fixed right-3 bottom-2.5 rounded-md border bg-popover/90 px-2 py-1 text-xs text-muted-foreground shadow-lg [@media(hover:none)]:hidden`}
      >
        {locked ? <T>Hold Esc to exit full screen</T> : <T>Esc to exit full screen</T>}
      </p>
    </div>
  );
}
