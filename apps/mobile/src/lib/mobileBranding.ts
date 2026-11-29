export type MobileStageLabel = "Beta" | "Dev" | "Nightly";

export function resolveMobileStageLabel(appVariant: string | undefined): MobileStageLabel {
  if (appVariant === "development") return "Dev";

  if (appVariant === "preview") return "Nightly";

  return "Beta";
}
