import { T } from "gt-react";
import { createContext, use, type ReactNode } from "react";
import { Separator } from "~/components/ui/separator";

export const DesktopChrome = createContext<{
  fullscreen: boolean;
  poppedOut: boolean;
  switcher: ReactNode;
  actions: ReactNode;
}>({ fullscreen: false, poppedOut: false, switcher: null, actions: null });

export function FullscreenBar({ title, children }: { title?: string; children?: ReactNode }) {
  const { switcher, actions } = use(DesktopChrome);

  return (
    <div
      data-screen-bar={title ? "" : undefined}
      className="group/bar absolute inset-x-0 top-0 z-20 h-2"
    >
      <div className="invisible absolute top-1.5 left-1/2 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-1 rounded-lg border bg-popover/90 p-1 text-xs text-popover-foreground opacity-0 shadow-lg transition-[opacity,visibility] duration-150 group-hover/bar:visible group-hover/bar:opacity-100">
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
      <p className="invisible fixed right-3 bottom-2.5 text-white/60 opacity-0 transition-[opacity,visibility] duration-150 group-hover/bar:visible group-hover/bar:opacity-100">
        <T>Esc to exit full screen</T>
      </p>
    </div>
  );
}
