import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import * as NodeURL from "node:url";
import { remoteCacheUrl } from "./infra/task-cache/src/remoteCache.ts";
import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
import { cliTestFiles } from "./scripts/lib/cli-test-files.ts";

const TEST_EXCLUDE = [
  "**/.repos/**",
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/dist-electron/**",
  "**/.{idea,git,cache,output,temp}/**",
];

// Directories whose tests belong to a package's own test config. desktop also
// owns the kde-snap-shot tests through its `include`.
const TEST_CONFIG_PACKAGES = [
  "apps/desktop",
  "apps/mobile",
  "apps/mobile-nitro",
  "apps/server",
  "apps/web",
  "packages/client-runtime",
];

// `vp test run <file>` from the repo root hands each file to its package's
// config. Packages that borrow this config (`--config ../../vite.config.ts`) run
// from their own directory, as CI does, so they keep one plain project.
const isRepoRootTestRun = process.cwd() === import.meta.dirname;

// Setting up every package's project costs 5-20 s; a run that names test files
// only needs the projects that own them.
const ownedTestProjects = await (async () => {
  const files = isRepoRootTestRun ? await cliTestFiles() : undefined;

  if (!files) return undefined;

  const owner = (file: string) => {
    if (file.startsWith("native/kde-snap-shot/")) return "apps/desktop";

    return TEST_CONFIG_PACKAGES.find((dir) => file.startsWith(`${dir}/`)) ?? "root";
  };

  return new Set(files.map(owner));
})();

const includesTestProject = (project: string) => ownedTestProjects?.has(project) ?? true;

const RESTRICTED_IMPORT_PATHS = [
  {
    name: "react-native",
    importNames: ["FlatList"],
    message:
      "Use LegendList from @legendapp/list/react-native, with renderScrollComponent={NativeScrollView} in a screen. Pass whatever renderItem reads through extraData: rows only re-render when their item or extraData changes.",
  },
  {
    name: "@t3tools/client-runtime",
    message:
      "Import from an explicit @t3tools/client-runtime/* subpath. The package has no root export.",
  },
  {
    name: "@pierre/diffs/react",
    importNames: ["CodeView"],
    message: "Use StyledDiffCodeView so web diff surfaces share styling and virtualized geometry.",
  },
  {
    name: "react-native-screens",
    importNames: ["ScrollViewMarker"],
    message:
      "Use NativeScrollViewMarker or NativeScrollView (src/native/NativeScrollViewMarker.tsx): they carry the header's scroll-edge blur under the Duo's vertical bar.",
  },
  {
    name: "react-native",
    importNames: ["RefreshControl"],
    message:
      "Use RefreshControl from src/components/ui/RefreshControl: Android bottom sheets own the pull at the top, so it steps aside there.",
  },
];

const RESTRICTED_UI_VARIANT_PATTERNS = [
  {
    group: ["**/components/ui/*", "**/ui/*", "./ui/*"],
    importNames: ["buttonVariants", "toggleVariants", "badgeVariants", "selectTriggerVariants"],
    message:
      "Render the components/ui export instead of borrowing its class recipe (render={<Button …/>}, SelectButton, ToggleGroup).",
  },
];

const RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS = {
  name: "lucide-react",
  importNames: [
    "GitMerge",
    "GitMergeIcon",
    "GitPullRequest",
    "GitPullRequestIcon",
    "GitPullRequestArrow",
    "GitPullRequestArrowIcon",
    "GitPullRequestClosed",
    "GitPullRequestClosedIcon",
    "GitPullRequestDraft",
    "GitPullRequestDraftIcon",
    "GitPullRequestCreate",
    "GitPullRequestCreateIcon",
    "GitPullRequestCreateArrow",
    "GitPullRequestCreateArrowIcon",
  ],
  message:
    "Pick a glyph by meaning from PullRequestGlyph in apps/web/src/components/pullRequest/pullRequestIcons.tsx so every surface draws the same pull request the same way.",
};

// Vite+ supports remote configuration before its published types include it.
const cacheUrl = remoteCacheUrl(import.meta.dirname);

const taskCacheConfig = cacheUrl
  ? { scripts: false, remote: { url: cacheUrl } }
  : { scripts: false };

const baseTestSetupFiles = [
  NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/longTempDir.ts", import.meta.url)),
  NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/providerEnv.ts", import.meta.url)),
  NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/gitEnv.ts", import.meta.url)),
];

const fakeTimerTargets: Array<
  | "setTimeout"
  | "clearTimeout"
  | "setInterval"
  | "clearInterval"
  | "setImmediate"
  | "clearImmediate"
  | "Date"
  | "performance"
  | "requestAnimationFrame"
  | "cancelAnimationFrame"
  | "requestIdleCallback"
  | "cancelIdleCallback"
> = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "Date",
  "performance",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "requestIdleCallback",
  "cancelIdleCallback",
];

const baseTestConfig = {
  environment: "node" as const,
  // Fixture subprocesses must not inherit the outer task runner’s cache policy.
  env: { VP_REMOTE_CACHE: "off", VP_REMOTE_CACHE_URL: "" },
  exclude: TEST_EXCLUDE,
  hookTimeout: 60_000,
  testTimeout: 60_000,
  allowOnly: !process.env.CI,
  // Flaky tests are fixed, not retried.
  retry: 0,
  fakeTimers: {
    toFake: fakeTimerTargets,
  },
  setupFiles: baseTestSetupFiles,
};

const rootTestProject = {
  extends: true as const,
  test: {
    name: "root",
    exclude: [
      ...TEST_EXCLUDE,
      ...TEST_CONFIG_PACKAGES.map((dir) => `${dir}/**`),
      "native/kde-snap-shot/**",
    ],
  },
};

const testConfig = isRepoRootTestRun
  ? {
      ...baseTestConfig,
      projects: [
        ...TEST_CONFIG_PACKAGES.filter(includesTestProject),
        ...(includesTestProject("root") ? [rootTestProject] : []),
      ],
    }
  : baseTestConfig;

export default defineConfig({
  run: {
    cache: taskCacheConfig,
    tasks: {
      ...cachedTestTasks(process.env.T3_CACHED_TESTS),
    },
  },
  resolve: {
    alias: {
      "~": NodeURL.fileURLToPath(new URL("./apps/web/src", import.meta.url)),
    },
  },
  test: testConfig,
  staged: {
    // In order, so lint reads the formatted file. CI lint failures cost a full round trip.
    "*": ["vp fmt --no-error-on-unmatched-pattern", "vp lint --no-error-on-unmatched-pattern"],
    // knip checks the whole repo, so it takes no file list. Any code or manifest change can leave
    // a file, export, or dependency unused.
    "{*.{js,jsx,ts,tsx,mjs,cjs,mts,cts},package.json,knip.jsonc}": () => "vp run knip:check",
  },
  fmt: {
    ignorePatterns: [
      ".agent/**",
      ".agents/**",
      ".claude/**",
      ".codex/**",
      ".continue/**",
      ".cursor/**",
      ".gemini/**",
      ".opencode/**",
      ".pi/**",
      ".roo/**",
      ".windsurf/**",
      "tools/oxlint/anti-slop/**",
      ".repos/**",
      "infra/task-cache/vendor/**",
      // Macroscope requires one glob per line; Markdown formatting corrupts it.
      ".macroscope/ignore.md",
      ".alchemy",
      "dist",
      "dist-electron",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/routeTree.gen.ts",
      "**/*.graphql.ts",
      "packages/source-control-github/schema/**",
      "apps/server/schema/**",
      "apps/mobile/android/**",
      "apps/mobile/ios/**",
      "apps/mobile/uniwind-types.d.ts",
      // Vendored and generated C.
      "apps/mobile/modules/t3-highlights/Vendor/**",
      "apps/mobile/modules/t3-highlights/cpp/generated/**",
      "apps/mobile/modules/t3-highlights/nitrogen/generated/**",
      "apps/mobile-nitro/Modules/T3Highlights/lexer/Vendor/**",
      "apps/mobile-nitro/Modules/T3Highlights/lexer/generated/**",
      "*.icon/**",
    ],
    sortPackageJson: {},
    overrides: [
      {
        files: [".devcontainer/devcontainer.json"],
        options: {
          trailingComma: "none",
        },
      },
    ],
  },
  lint: {
    ignorePatterns: [
      ".agent/**",
      ".agents/**",
      ".claude/**",
      ".codex/**",
      ".continue/**",
      ".cursor/**",
      ".gemini/**",
      ".opencode/**",
      ".pi/**",
      ".roo/**",
      ".windsurf/**",
      "tools/oxlint/anti-slop/**",
      ".repos",
      ".repos/**",
      "infra/task-cache/vendor/**",
      "dist",
      "dist-electron",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/routeTree.gen.ts",
      "**/*.gen.ts",
      "**/_generated/**",
      "**/*.graphql.ts",
      "packages/source-control-github/schema/**",
      "apps/server/schema/**",
      "apps/mobile/android/**",
      "apps/mobile/ios/**",
      "apps/mobile/uniwind-types.d.ts",
    ],
    plugins: ["eslint", "oxc", "react", "unicorn", "typescript"],
    jsPlugins: [
      "./oxlint-plugin-t3code/index.ts",
      "@shadcn/lint",
      { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
      { name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop/effect/index.ts" },
    ],
    settings: {
      shadcn: { ui: "~/components/ui" },
    },
    categories: {
      correctness: "warn",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
      "eslint/no-control-regex": "off",
      "typescript/no-this-alias": "off",
      "unicorn/prefer-add-event-listener": "off",
      "unicorn/prefer-string-starts-ends-with": "off",
      "unicorn/prefer-set-has": "off",
      "unicorn/prefer-array-find": "off",
      "unicorn/no-new-array": "off",
      "unicorn/no-array-reverse": "off",
      "react/no-object-type-as-default-prop": "off",
      "react/jsx-no-constructed-context-values": "off",
      "react/memo-dependencies": "error",
      "react/purity": "error",
      "react/refs": "error",
      "react/exhaustive-effect-dependencies": "error",
      "react/set-state-in-effect": "error",
      "react/immutability": "error",
      "react/no-array-index-key": "error",
      "react/no-unstable-nested-components": "error",
      "react/static-components": "error",
      "react/capitalized-calls": "error",
      "typescript/no-extraneous-class": "error",
      "eslint/no-empty-pattern": "error",
      "eslint/no-new": "error",
      "unicorn/no-useless-spread": "error",
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "eslint/no-unsafe-optional-chaining": "error",
      "eslint/no-unneeded-ternary": "error",
      "unicorn/no-useless-fallback-in-spread": "error",
      "unicorn/require-module-specifiers": "error",
      "unicorn/no-array-sort": "off",
      "unicorn/consistent-function-scoping": "off",
      "oxc/no-map-spread": "off",
      "react-in-jsx-scope": "off",
      "react-hooks/exhaustive-deps": "off",
      "eslint/no-shadow": "off",
      "eslint/no-await-in-loop": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/consistent-return": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-duplicate-type-constituents": "off",
      "typescript/no-floating-promises": "off",
      "typescript/no-implied-eval": "off",
      "typescript/no-meaningless-void-operator": "off",
      "typescript/no-redundant-type-constituents": "off",
      "typescript/no-unnecessary-boolean-literal-compare": "off",
      "typescript/no-unnecessary-type-conversion": "off",
      "typescript/no-unnecessary-type-arguments": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unnecessary-type-parameters": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/await-thenable": "off",
      "typescript/require-array-sort-compare": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "eslint/no-restricted-imports": [
        "error",
        { paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS] },
      ],
      "t3code/no-global-process-runtime": "error",
      "t3code/no-inline-schema-compile": "error",
      "t3code/no-low-value-comments": "error",
      "t3code/no-manual-effect-runtime-in-tests": "error",
      "t3code/no-native-title-tooltip": "error",
      // Test files only (the rule checks the filename).
      "t3code/no-polling-loop-in-tests": "error",
      "t3code/no-layout-command-approval-writes": "error",
      "t3code/no-raw-mcp-registration": "error",
      "t3code/no-real-time-wait-in-tests": "error",
      "t3code/no-test-in-loop": "error",
      "t3code/no-test-timeout-or-unreasoned-skip": "error",
      "t3code/no-rpc-permission-bypass": ["error", { allowRawClientAccess: true }],
      "t3code/no-unscoped-has": "error",
      "t3code/no-wall-clock-in-tests": "error",
      "t3code/namespace-node-imports": "error",
      "t3code/prefer-catch-tags": "error",
      "t3code/prefer-effect-fn": "error",
      "t3code/require-centered-scroll-gutter": "error",
      "t3code/require-suppression-reason": "error",
      "anti-slop/no-array-filter-map": "error",
      "anti-slop/no-reduce-accumulator-copy": "error",
      "anti-slop/no-chained-type-assertions": "error",
      "anti-slop/no-conditional-empty-object-spread": "error",
      "anti-slop/no-known-value-widening": "error",
      "anti-slop/no-module-mocking": "error",
      "anti-slop/no-object-parameters": "error",
      "anti-slop/no-reflect-apply": "error",
      "anti-slop/no-reflect-get": "error",
      "anti-slop/no-runtime-typeof": "error",
      "anti-slop/no-shape-in-symbol-names": "error",
      "anti-slop/no-unknown-parameters": "error",
      "anti-slop/no-unknown-returns": "error",
      "anti-slop/no-unknown-type-aliases": "error",
      "anti-slop/no-unsafe-dictionary-type": "error",
      "anti-slop/no-widen-then-assert": "error",
      "anti-slop/require-readable-spacing": "error",
      "anti-slop/require-safety-comment-for-type-assertion": "error",
      "anti-slop-effect/no-manual-effect-error-tag": "error",
      "anti-slop-effect/no-manual-tag-comparison": "error",
      "anti-slop-effect/no-manual-tagged-construction": "error",
      "anti-slop-effect/no-service-constructor-imports": "error",
      "anti-slop-effect/prefer-effect-match": "error",
    },
    overrides: [
      {
        // These load before Effect is available: sandboxed preloads, the web boot path, WebView
        // scripts, e2e page callbacks, the startup profiler, the task-cache lookup in filtered CI
        // installs, and the server compile cache inside the packaged app.
        files: [
          "apps/desktop/src/preload.ts",
          "apps/desktop/src/legacyLocalStorageMerge.ts",
          "apps/desktop/src/preview-pip-preload.ts",
          "apps/desktop/src/preview/PasskeyBridge.ts",
          "apps/desktop/src/preview/PickPreload.ts",
          "apps/desktop/src/preview/RecordingCursor.ts",
          "apps/web/src/bootstrap.ts",
          "infra/task-cache/src/remoteCache.ts",
          "scripts/lib/server-compile-cache.ts",
          "apps/web/src/lib/bootError.ts",
          "apps/web/src/lib/chunkReloadGuard.ts",
          "apps/mobile/src/features/browser/preview-stream.browser.ts",
          "packages/client-runtime/src/preview/serverBrowserStream.ts",
          "scripts/scenarios/**/*.e2e.ts",
          "scripts/profile-startup-modules.mjs",
        ],
        rules: {
          "anti-slop/no-runtime-typeof": "off",
          "anti-slop-effect/no-manual-tag-comparison": "off",
          "anti-slop-effect/prefer-effect-match": "off",
        },
      },
      {
        // These files inspect values whose type is unknown at the boundary: provider tool payloads,
        // replay frames, persisted settings and policy trees, RPC and IPC/postMessage payloads,
        // thrown error causes, and span attributes, so `unknown` and string-keyed records are honest.
        files: [
          "apps/desktop/src/app/DesktopApp.ts",
          "apps/desktop/src/app/DesktopAppActivation.ts",
          "apps/desktop/src/app/DesktopEnvironment.ts",
          "apps/desktop/src/app/DesktopObservability.ts",
          "apps/desktop/src/app/stdioErrors.ts",
          "apps/desktop/src/backend/DesktopBackendRecovery.ts",
          "apps/desktop/src/linuxSecretStorage.ts",
          "apps/desktop/src/permissions/MacPermissionHelper.ts",
          "apps/desktop/src/preload.ts",
          "apps/desktop/src/preview-pip-preload.ts",
          "apps/desktop/src/settings/DesktopAppSettings.ts",
          "apps/desktop/src/updates/DesktopUpdates.ts",
          "apps/desktop/src/updates/releaseNotes.ts",
          "apps/desktop/src/updates/updatesTestHarness.ts",
          "apps/desktop/src/wsl/wslPathParsing.ts",
          "apps/mobile/src/state/use-composer-drafts.ts",
          "apps/server/src/auth/RpcAuthorization.ts",
          "apps/server/src/cloud/ManagedEndpointRuntime.ts",
          "apps/server/src/mcp/AcpMcpStdioBridge.ts",
          "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
          "apps/server/src/orchestration-v2/Adapters/CursorAdapterV2.testkit.ts",
          "apps/server/src/orchestration-v2/Adapters/MuseAdapterV2.testkit.ts",
          "apps/server/src/orchestration-v2/Adapters/claudeWorkflowProgress.ts",
          "apps/server/src/orchestration-v2/ClaudeAutomaticDelivery.integration.test.ts",
          "apps/server/src/orchestration-v2/OpenCode2OrchestratorV2.integration.test.ts",
          "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
          "apps/server/src/orchestration-v2/unknownField.ts",
          "apps/server/src/policy/managedProviders.ts",
          "apps/server/src/policy/managedSettings.ts",
          "apps/server/src/policy/policyTemplates.ts",
          "apps/server/src/provider/CodexManagedErrors.ts",
          "apps/server/src/serverSettings.ts",
          "apps/server/src/settingsSecrets.ts",
          "apps/server/src/sourceControl/sourceControlHostSecrets.ts",
          "apps/server/src/telemetry/FeatureUsage.ts",
          "apps/server/src/telemetry/ProviderDimensions.ts",
          "apps/server/src/textGeneration/ClaudeTextGeneration.ts",
          "apps/server/src/usage/usageScanCache.ts",
          "apps/server/src/vcs/VcsStatusBroadcaster.ts",
          "apps/server/src/workflows/Workflows.ts",
          "apps/server/src/workflows/stepServices.ts",
          "apps/server/src/workflows/workflow.ts",
          "apps/web/src/browser/browserRecording.ts",
          "apps/web/src/components/workflows/workflowPane.logic.ts",
          "packages/client-runtime/src/mcpApps/host.ts",
          "packages/client-runtime/src/preview/serverBrowserStream.ts",
          "packages/client-runtime/src/state/issueTrackers.ts",
          "packages/client-runtime/src/state/runtime.ts",
          "packages/client-runtime/src/state/server.ts",
          "packages/client-runtime/src/state/serverConfigProjection.ts",
          "packages/client-runtime/src/state/shellPullRequests.ts",
          "packages/client-runtime/src/t3ToolSummary.ts",
          "packages/client-runtime/src/work-log/embeddedScripts.ts",
          "packages/client-runtime/src/work-log/itemDetail.ts",
          "packages/client-runtime/src/work-log/presentation.ts",
          "packages/client-runtime/src/work-log/toolPresentation.ts",
          "packages/client-runtime/src/work-log/userInput.ts",
          "packages/provider-acp/src/server/adapter.ts",
          "packages/provider-acp/src/server/runtimeModel.ts",
          "packages/shared/src/htmlRender.ts",
          "packages/shared/src/httpReadiness.ts",
          "packages/shared/src/mcpApp.ts",
          "packages/shared/src/model.ts",
          "packages/shared/src/nodeSqliteClient.ts",
          "packages/shared/src/observability.ts",
          "packages/shared/src/t3McpToolPresentation.ts",
          "packages/shared/src/toolActivity.ts",
          "packages/shared/src/toolActivityCopy.ts",
          "packages/shared/src/toolOutput.ts",
        ],
        rules: {
          "anti-slop/no-unknown-parameters": "off",
          "anti-slop/no-unknown-returns": "off",
          "anti-slop/no-unsafe-dictionary-type": "off",
        },
      },
      {
        files: [
          "**/*.{test,spec,testkit}.{ts,tsx}",
          "**/{test,tests,testkit,testing,fixtures,integration}/**",
          "packages/provider-testing/**",
        ],
        rules: { "t3code/prefer-effect-fn": "off" },
      },
      {
        // Effect's `PlatformError.systemError` takes `_tag` as an argument, and `toMatchObject`
        // matchers and wire-format fixtures describe tagged values rather than construct them.
        // observability.ts builds Effect's `Tracer.SpanStatus`, a plain union with no constructor.
        files: [
          "**/*.{test,spec}.{ts,tsx}",
          "apps/desktop/src/updates/updatesTestHarness.ts",
          "packages/shared/src/observability.ts",
        ],
        rules: { "anti-slop-effect/no-manual-tagged-construction": "off" },
      },
      {
        // Generated lookup tables are indexed by runtime strings (language ids, provider drivers,
        // forge kinds); the open dictionary type is the contract their readers index with.
        files: ["apps/mobile/src/lib/*.generated.ts"],
        rules: { "anti-slop/no-known-value-widening": "off" },
      },
      {
        // Names fixed by external APIs: the SF Symbol id "gearshape", Jetpack Compose's `Shape`
        // export and the `shape` prop on its `Surface`.
        files: [
          "apps/mobile/src/components/ui/AppSymbol.android.tsx",
          "apps/mobile/src/features/threads/CustomSnoozeSheet.android.tsx",
          "apps/mobile-nitro/src/ui/icons/androidSymbols.ts",
        ],
        rules: { "anti-slop/no-shape-in-symbol-names": "off" },
      },
      {
        // Provider instance config is `Schema.Unknown` in contracts; each driver decodes its own
        // keys and the form passes keys it does not own through untouched.
        files: ["apps/web/src/components/settings/ProviderSettingsForm.tsx"],
        rules: { "anti-slop/no-unsafe-dictionary-type": "off" },
      },
      {
        // unified plugins (attachers) are always invoked as `plugin.call(processor, ...)`; the
        // processor is only reachable through `this`.
        files: [
          "packages/shared/src/markdownLeadingWhitespace.ts",
          "packages/shared/src/markdownOrderedListNumbers.ts",
          "packages/shared/src/markdownWindowsPaths.ts",
          "packages/shared/src/markdownPipeline.ts",
        ],
        rules: { "oxc/no-this-in-exported-function": "off" },
      },
      {
        // These diagnostics label an unknown value with its JS type name for logs and telemetry
        // rather than narrowing input.
        files: [
          "apps/server/src/vcs/VcsStatusBroadcaster.ts",
          "packages/shared/src/observability.ts",
        ],
        rules: { "anti-slop/no-runtime-typeof": "off" },
      },
      {
        // Partial projection fakes stand in for service reads; completing them would change which
        // fields recovery and dedupe code sees, and so the paths these tests exercise.
        files: [
          "apps/server/src/orchestration-v2/EffectWorker.test.ts",
          "apps/server/src/orchestration-v2/FoundationPersistence.test.ts",
          "packages/shared/src/orchestrationV2DedupedBodies.test.ts",
        ],
        rules: { "anti-slop/no-chained-type-assertions": "off" },
      },
      {
        files: ["apps/web/src/**", "apps/mobile/src/**", "apps/desktop/src/**"],
        // Users still pick their own project icon from the full Lucide set.
        excludeFiles: ["apps/web/src/projectIconOptions.ts"],
        rules: { "t3code/no-sparkles-icon": "error" },
      },
      {
        files: ["apps/web/**/*.test.{ts,tsx}"],
        rules: { "t3code/require-disposable-render": "error" },
      },
      {
        files: ["apps/web/src/**/*.browser.test.{ts,tsx}"],
        rules: { "t3code/no-frame-waits-in-browser-tests": "error" },
      },
      {
        files: ["apps/**/src/**", "packages/**/src/**"],
        rules: { "t3code/no-dom-test-environment": "error" },
      },
      {
        files: ["packages/client-runtime/src/state/**", "apps/{web,mobile,desktop}/src/**"],
        rules: { "t3code/no-rpc-permission-bypass": ["error", { allowRawClientAccess: false }] },
      },
      {
        files: [
          "packages/client-runtime/src/state/runtime.ts",
          "packages/client-runtime/src/state/vcsAction.ts",
        ],
        rules: {
          "t3code/no-rpc-permission-bypass": [
            "error",
            { allowGuardInstallation: true, allowRawClientAccess: false },
          ],
        },
      },
      {
        files: [
          "apps/web/src/components/settings/AuthorizedClientsSettings.tsx",
          "apps/mobile/src/features/updates/app-updates.ts",
          "apps/web/src/components/device/DevicePhoneViewport.tsx",
          "apps/web/src/components/device/DeviceDuoViewport.tsx",
        ],
        rules: { "t3code/no-rpc-permission-bypass": ["error", { allowRawClientAccess: true }] },
      },
      {
        files: ["packages/client-runtime/src/connection/outdatedHostUpdate.ts"],
        rules: { "t3code/no-rpc-permission-bypass": "off" },
      },
      {
        files: [
          "packages/client-runtime/src/rpc/**",
          "**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
        ],
        rules: { "t3code/no-rpc-permission-bypass": "off" },
      },
      {
        files: ["packages/shared/src/HostProcess.ts"],
        rules: { "t3code/no-global-process-runtime": "off" },
      },
      {
        // The `t3` npm launcher is published as plain, dependency-free Node.
        files: ["scripts/npm-launcher/**"],
        rules: {
          "t3code/no-global-process-runtime": "off",
          "t3code/namespace-node-imports": "off",
        },
      },
      {
        files: ["apps/server/src/mcp/McpHttpServer.ts"],
        rules: { "t3code/no-raw-mcp-registration": "off" },
      },
      {
        // The client RPC, the layer that builds it, and the tests that stand in for a person.
        files: [
          "apps/server/src/ws.ts",
          "apps/server/src/server.ts",
          "apps/server/src/ws.test.ts",
          "apps/server/src/workspace/TaskFolders.testkit.ts",
        ],
        rules: { "t3code/no-layout-command-approval-writes": "off" },
      },
      {
        files: ["apps/web/src/**"],
        excludeFiles: ["apps/web/src/components/ui/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS],
              patterns: RESTRICTED_UI_VARIANT_PATTERNS,
            },
          ],
        },
      },
      {
        files: ["apps/web/src/components/pullRequest/pullRequestIcons.tsx"],
        rules: { "eslint/no-restricted-imports": ["error", { paths: RESTRICTED_IMPORT_PATHS }] },
      },
      {
        // The server and every client load a forge's shared definition, so a UI runtime
        // imported there would break the server; client-only forge code goes in `src/client/`.
        files: ["packages/source-control-*/src/shared/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS],
              patterns: [
                {
                  group: [
                    "react",
                    "react/*",
                    "react-*",
                    "expo",
                    "expo-*",
                    "lucide-react",
                    "@t3tools/client-runtime",
                    "@t3tools/client-runtime/*",
                    "../client/*",
                    "../server/*",
                    "../../client/*",
                    "../../server/*",
                    "../../../client/*",
                    "../../../server/*",
                    "@t3tools/source-control-*/client/*",
                    "@t3tools/source-control-*/server/*",
                  ],
                  message:
                    "Shared forge definitions load on the server and every client; keep UI and server code out.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/server/src/**", "packages/source-control-*/src/server/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS],
              patterns: [
                {
                  group: [
                    "@t3tools/source-control-*/client/*",
                    "../client/*",
                    "../../client/*",
                    "../../../client/*",
                  ],
                  message:
                    "A forge's client entry is UI-only; the server reads its `shared/definition`.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/mobile/src/**"],
        rules: {
          "t3code/no-mobile-uniwind-theme-escape-hatches": "error",
          "t3code/require-registered-list-scroll": "error",
        },
      },
      {
        files: ["apps/mobile/src/**"],
        excludeFiles: [
          "apps/mobile/src/components/ui/AppSymbol.tsx",
          "apps/mobile/src/components/ui/AppSymbol.android.tsx",
          "apps/mobile/src/features/pull-requests/pullRequestGlyphs.ts",
        ],
        rules: { "t3code/no-mobile-pull-request-glyph-literals": "error" },
      },
      {
        files: ["apps/mobile/src/**"],
        excludeFiles: ["**/*.test.{ts,tsx}"],
        rules: { "t3code/no-ambiguous-detail-navigation": "error" },
      },
      {
        // Raw ResizeObserver state commits miss the paint; observeResize flushes derived layout together.
        files: ["apps/web/src/**"],
        excludeFiles: [
          "apps/web/src/lib/observeResize.ts",
          "**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
        ],
        rules: { "t3code/no-raw-resize-observer": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "shadcn/no-unknown-classes": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "t3code/no-outset-state-indicators": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "t3code/max-settings-description-length": "error" },
      },
      {
        files: ["apps/*/src/**", "packages/*/src/**"],
        excludeFiles: [
          "**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
          "**/testkit/**",
          "**/_generated/**",
          // Real user quotes stay verbatim.
          "apps/marketing/src/lib/tweets.ts",
        ],
        rules: { "t3code/no-em-dash-copy": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "shadcn/no-raw-colors": "error" },
      },
      {
        // Third-party marks must retain their exact colors.
        files: ["apps/web/src/components/Icons.tsx", "apps/web/src/components/JetBrainsIcons.tsx"],
        rules: { "shadcn/no-raw-colors": "off" },
      },
      {
        files: ["apps/web/src/**"],
        excludeFiles: ["apps/web/src/components/ui/**"],
        rules: {
          "shadcn/require-static-classes": "error",
          "shadcn/no-arbitrary-values": [
            "error",
            {
              allow: [
                "layout",
                "transition",
                "rounded-[inherit]",
                "gap-[0.33em]",
                "gap-[0.2em]",
                "leading-[normal]",
                "underline-offset-[0.2em]",
                "rounded-[25%]",
                "text-[length:80cqh]",
                "bg-[Highlight]",
                "fill-[#26251E]",
                "fill-[#EDECEC]",
                "fill-[#0F0F0F]",
                "fill-[#F5F5F5]",
                "fill-[#d97757]",
                "text-[#d97757]",
              ],
            },
          ],
          "shadcn/no-restyle": [
            "error",
            {
              allow: ["layout"],
              contracts: [
                {
                  // CollapsibleTrigger has no styled counterpart; other triggers use render={<Button …/>}.
                  pattern: "^CollapsibleTrigger$",
                  allow: ["layout", "color", "typography", "spacing", "shape", "effects", "motion"],
                },
              ],
            },
          ],
        },
      },
      // Registered always so a disable comment for intentional English counts as used.
      // `vp run i18n:untranslated` counts what it flags.
      {
        files: [
          "apps/web/src/**",
          "apps/mobile/src/**",
          "apps/mobile-nitro/src/**",
          "packages/client-runtime/src/**",
        ],
        excludeFiles: [
          "**/*.{test,spec,bench}.{ts,tsx}",
          "**/{test,testkit,testing,fixtures}/**",
          "**/*.test-fixtures.ts",
          "**/{test-fixtures,*TestFixtures}.ts",
          "apps/mobile/src/features/development/**",
          "packages/client-runtime/src/rpc/**",
        ],
        rules: { "t3code/no-untranslated-copy": "error" },
      },
      {
        // React Compiler owns memoization; upstream rules do not ban redundant useMemo/useCallback.
        files: ["apps/web/src/**/*.{ts,tsx}"],
        rules: {
          "react/exhaustive-effect-dependencies": "error",
          "react/globals": "error",
          "react/hooks": "error",
          "react/immutability": "error",
          // The compiler memoizes context values; this rule would ask for useMemo.
          "react/jsx-no-constructed-context-values": "off",
          "react/memo-dependencies": "error",
          "react/preserve-manual-memoization": "error",
          // Render-time clock reads use @t3tools/client-runtime/clock or state seeded with the
          // time; any other read carries a suppression that says why. oxlint also flags time reads
          // inside event handlers (oxc#27309); those suppressions cite it.
          "react/purity": "error",
          "react/refs": "error",
          "react/set-state-in-effect": "error",
          "react/set-state-in-render": "error",
          "react/static-components": "error",
          "react/unsupported-syntax": "error",
          "t3code/no-manual-memo": "error",
        },
      },
      {
        // ESNext types allow APIs absent from Hermes; restrict shared client code, exempting Node tests.
        files: [
          "apps/mobile/src/**",
          "packages/client-runtime/src/**",
          "packages/contracts/src/**",
          "packages/shared/src/**",
        ],
        excludeFiles: ["**/*.test.ts", "**/*.test.tsx"],
        rules: { "t3code/no-hermes-unsupported-apis": "error" },
      },
      {
        // Directives hide bailouts from mobile's compiler-coverage check; retain hooks until its allowlist is empty.
        files: ["apps/mobile/src/**/*.{ts,tsx}"],
        rules: { "t3code/no-manual-memo": ["error", { allowMemoHooks: true }] },
      },
      {
        files: ["apps/web/src/**", "apps/mobile/src/**", "packages/*/src/**"],
        rules: { "t3code/no-unreasoned-state-sync": "error" },
      },
      {
        // React Compiler caches use* functions only if they call a hook.
        files: ["apps/web/src/**/*.{ts,tsx}", "apps/mobile/src/**/*.{ts,tsx}"],
        excludeFiles: ["**/*.test.ts", "**/*.test.tsx"],
        rules: { "t3code/no-hookless-use-function": "error" },
      },
      {
        files: [
          "apps/mobile/src/features/archive/ArchivedThreadsScreen.tsx",
          "apps/mobile/src/features/connection/ConnectionsNewRouteScreen.tsx",
          "apps/mobile/src/features/files/FileMarkdownPreview.tsx",
          "apps/mobile/src/features/files/SourceFileSurface.tsx",
          "apps/mobile/src/features/files/AttachmentFileScreen.tsx",
          "apps/mobile/src/features/files/ThreadFilesRouteScreen.tsx",
          "apps/mobile/src/features/files/thread-file-navigator-pane.tsx",
          "apps/mobile/src/features/layout/nested-stacks.tsx",
          "apps/mobile/src/features/review/ReviewSheet.tsx",
          "apps/mobile/src/features/review/useNativeReviewDiffBridge.ts",
          "apps/mobile/src/features/settings/SettingsEnvironmentsRouteScreen.tsx",
          "apps/mobile/src/features/threads/ThreadComposer.tsx",
          "apps/mobile/src/components/ComposerSurface.tsx",
          "apps/mobile/src/features/threads/ThreadFeed.tsx",
          "apps/mobile/src/features/threads/ThreadQueueControl.tsx",
          "apps/mobile/src/features/review/ReviewCommentCard.tsx",
          "apps/mobile/src/features/threads/thread-list-v2-items.tsx",
          "apps/mobile/src/components/ui/SecretTextInput.android.tsx",
          "apps/mobile/src/lib/useMobileNavigationTheme.ts",
          "apps/mobile/src/native/T3ComposerEditor.ios.tsx",
          "apps/mobile/src/native/T3ComposerEditor.native.tsx",
          "apps/mobile/src/native/SelectableMarkdownText.tsx",
          "apps/mobile/src/native/useEnrichedLinkVariants.ts",
        ],
        rules: {
          "t3code/no-mobile-uniwind-theme-escape-hatches": ["error", { allowUniwindTheme: true }],
        },
      },
    ],
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: false,
      typeCheck: false,
    },
  },
});
