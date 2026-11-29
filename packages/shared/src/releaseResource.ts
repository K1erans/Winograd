import { type CliReleaseChannel, cliReleaseChannelOf } from "./cliRelease.ts";
import { Predicate, Match } from "effect";

export type ReleaseChannel = "dev" | CliReleaseChannel;

// Desktop PR preview builds are stamped `X.Y.Z-pr.<number>.<run>`; the CLI updater must not see them as preview.
export const releaseChannelOf = (version: string): ReleaseChannel =>
  /-pr\.\d+\.\d+$/.test(version) ? "preview" : cliReleaseChannelOf(version);

// Effect lets code attributes beat OTEL_RESOURCE_ATTRIBUTES, so the operator value is applied here.
export const releaseResourceAttributes = (
  channel: ReleaseChannel,
  operatorAttributes: Readonly<Record<string, string | undefined>> = {},
) => {
  const operatorValue = (key: string) => {
    const value = operatorAttributes[key];

    return Predicate.isString(value) && value !== "" ? value : undefined;
  };

  return {
    "t3code.release.channel": operatorValue("t3code.release.channel") ?? channel,
    "deployment.environment.name":
      operatorValue("deployment.environment.name") ??
      Match.value(channel).pipe(
        Match.when("dev", () => "development"),
        Match.when("preview", () => "staging"),
        Match.orElse(() => "production"),
      ),
  };
};
