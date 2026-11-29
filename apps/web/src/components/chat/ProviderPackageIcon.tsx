import { useId, type CSSProperties, type SVGProps } from "react";

import type { ProviderIcon } from "@t3tools/provider-core/client";

import { cn } from "~/lib/utils";

type ThemeFill = ProviderIcon["fill"];

function fillVariables(prefix: "icon" | "path", fill: ThemeFill): CSSProperties {
  // SAFETY: CSSProperties declares no custom properties; both keys are CSS variables.
  return { [`--${prefix}-light`]: fill.light, [`--${prefix}-dark`]: fill.dark } as CSSProperties;
}

export function ProviderPackageIcon({
  icon,
  className,
  ...props
}: { readonly icon: ProviderIcon } & SVGProps<SVGSVGElement>) {
  const gradientId = useId();

  return (
    <svg
      {...props}
      viewBox={icon.viewBox}
      fill="none"
      data-provider-package-icon
      className={cn("fill-(--icon-light) dark:fill-(--icon-dark)", className)}
      style={fillVariables("icon", icon.fill)}
    >
      {icon.paths.some((path) => path.gradient) ? (
        <defs>
          {icon.paths.map((path, index) =>
            path.gradient ? (
              <linearGradient
                key={path.d}
                id={`${gradientId}-${index}`}
                x1={path.gradient.x1}
                y1={path.gradient.y1}
                x2={path.gradient.x2}
                y2={path.gradient.y2}
                gradientUnits="userSpaceOnUse"
              >
                {path.gradient.stops.map((stop) => (
                  <stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
                ))}
              </linearGradient>
            ) : null,
          )}
        </defs>
      ) : null}
      {icon.paths.map((path, index) => (
        <path
          key={path.d}
          d={path.d}
          fillRule={path.fillRule}
          fill={path.gradient ? `url(#${gradientId}-${index})` : undefined}
          data-icon-detail={path.fill ? true : undefined}
          className={path.fill ? "fill-(--path-light) dark:fill-(--path-dark)" : undefined}
          style={path.fill ? fillVariables("path", path.fill) : undefined}
        />
      ))}
    </svg>
  );
}
