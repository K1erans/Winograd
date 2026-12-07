import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AuthClientPresentationMetadata, EnvironmentId } from "@t3tools/contracts";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import type * as Types from "effect/Types";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m as mNow } from "../../i18n/messages.ts";
import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { t3Platform } from "../../platform/native.ts";
import { setComposerDraftText } from "../../state/composerDrafts.ts";
import { beginNewChat, newChatDraftAtom, selectNewChatProject } from "../../state/newChat.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { copyText, showAlert } from "../../ui/uikit.ts";

const CLI_COMMAND = "npx t3 triage";

function nitroClientMetadata(): AuthClientPresentationMetadata {
  const build = t3Platform().getAppBuild();
  const osMajorVersion = Number.parseInt(build.systemVersion.split(".")[0] ?? "", 10);
  const deviceModel = build.deviceName.trim();

  const os = Match.value(Platform.OS).pipe(
    Match.when("ios", () => "iOS" as const),
    Match.when("android", () => "Android" as const),
    Match.orElse(() => undefined),
  );

  const metadata: Types.Mutable<AuthClientPresentationMetadata> = {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
    label: "T3 Code Mobile",
    deviceType: "mobile",
    surface: "mobile",
  };

  if (os !== undefined) metadata.os = os;

  if (Number.isFinite(osMajorVersion) && osMajorVersion > 0)
    metadata.osMajorVersion = osMajorVersion;

  if (deviceModel) metadata.deviceModel = deviceModel;

  if (build.version) metadata.appVersion = build.version;

  return metadata;
}

function errorText(
  failure: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
): string {
  const error = squashAtomCommandFailure(failure);

  return error instanceof Error ? (errorDisplayMessage(error, mNow) ?? error.message) : fallback;
}

function showTriageFailure(message: string): void {
  void showAlert(
    mNow(msg("Could not start triage")),
    mNow(
      msg`${{ message }} Run ${{ command: CLI_COMMAND }} in a terminal on that machine instead.`,
    ),
    [
      { title: mNow(msg("Copy command")), style: "default" },
      { title: mNow(msg("OK")), style: "cancel" },
    ],
  ).then((index) => {
    if (index === 0) copyText(CLI_COMMAND);
  });
}

/**
 * In-app `t3 triage`, matching apps/mobile's `useStartTriage`:
 * asks the server to prepare the triage session files and source checkout, opens the scratch
 * project, pre-fills a NewChat draft with the triage playbook prompt, and opens NewChat.
 */
export async function startTriage(environmentId: EnvironmentId): Promise<void> {
  const scratch = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );

  if (Predicate.isTagged(scratch, "Failure")) {
    if (!isAtomCommandInterrupted(scratch)) {
      showTriageFailure(
        errorText(scratch, mNow(msg("This machine cannot start threads without a project."))),
      );
    }

    return;
  }

  const prepared = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.prepareTriage,
    { environmentId, input: { client: nitroClientMetadata() } },
    { reportFailure: false },
  );

  if (Predicate.isTagged(prepared, "Failure")) {
    if (!isAtomCommandInterrupted(prepared)) {
      showTriageFailure(errorText(prepared, mNow(msg("The server could not prepare it."))));
    }

    return;
  }

  beginNewChat();
  selectNewChatProject(environmentId, scratch.value.id);
  const draft = appAtomRegistry.get(newChatDraftAtom);

  if (draft !== null) {
    setComposerDraftText(`${environmentId}:${draft.threadId}`, prepared.value.prompt);
  }

  openNewChatWithDraft();
}

export function useStartTriage() {
  return startTriage;
}
