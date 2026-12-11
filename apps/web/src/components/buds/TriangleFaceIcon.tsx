import type { SVGProps } from "react";

export function TriangleFaceIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <path d="M12 3 L22 20.5 H2 Z" />
      <circle cx="9.5" cy="13.5" r="0.6" fill="currentColor" />
      <circle cx="14.5" cy="13.5" r="0.6" fill="currentColor" />
      <path d="M9.5 16.5 Q12 18.5 14.5 16.5" />
    </svg>
  );
}
