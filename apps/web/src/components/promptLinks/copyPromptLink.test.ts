import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { composerPromptLink, promptLinkFor } from "./copyPromptLink";

describe("composerPromptLink", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const input = (target: ReturnType<typeof scopeThreadRef>) => ({
    target,
    project: undefined,
    providers: [],
    threadModelSelection: null,
    threadStarted: false,
    withContext: false,
  });

  it("offers no prompt link when no hosted app is configured", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
    useComposerDraftStore.getState().setPrompt(target, "Fix the build");

    expect(composerPromptLink(input(target))).toBeNull();
    expect(promptLinkFor("Fix the build")).toBeNull();
  });

  it("shares a draft's context chips as their labels, as a sent message's link does", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://hosted.example.test");
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));

    const image = formatComposerContextReference({
      kind: "image",
      contextId: ComposerContextId.make("image_abc"),
      label: "screenshot.png",
    });

    useComposerDraftStore.getState().setPrompt(target, `Why does ${image} look wrong?`);

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: "Why does screenshot.png look wrong?" } },
    });
  });

  it("keeps the first line's indentation, as a sent message does", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://hosted.example.test");
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
    useComposerDraftStore.getState().setPrompt(target, '    if ready:\n        print("go")\n');

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: '    if ready:\n        print("go")' } },
    });
  });
});
