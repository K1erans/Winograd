# Brand icons

The three Icon Composer projects are the source of truth for full application icons:

- `dev/app-icon.icon`
- `nightly/app-icon.icon`
- `prod/app-icon.icon`

Each project uses the same 1024px Winograd artwork in `Assets/winograd.png`. Keep the Nitro iOS project’s copy in sync. Its lightning badge is a separate layer.

Run `vp run icons:export` from the repository root to regenerate the tracked iOS, Linux, Windows, and web assets. The development web exports are also copied to `apps/web/public` for the browser favicon, web app manifest icons, and splash screen. Run `vp run icons:check` to verify that the generated assets and public copies match their sources without changing files.

Exporting requires Icon Composer 2 or newer on macOS. The script selects the newest compatible exporter from Xcode or a standalone Icon Composer installation and pins design generation 26. Set `ICON_COMPOSER_TOOL` to the full path of `Icon Composer.app/Contents/Executables/ictool` to override automatic discovery.

## macOS exports

Icon Composer's command-line exporter does not expose the `macOS pre-Tahoe` preset. A plain command-line `macOS` export is full bleed and is not suitable for the desktop app, so the export script intentionally leaves the tracked macOS PNGs unchanged and prints a reminder after every run.

After changing an Icon Composer project, open it in Icon Composer and export the macOS PNG with exactly these settings:

- Platform: `macOS pre-Tahoe`
- Appearance: `Default`
- Size: `1024pt`
- Scale: `1×`

Save the three exports to:

- `dev/app-icon.icon` -> `dev/blueprint-macos-1024.png`
- `nightly/app-icon.icon` -> `nightly/nightly-macos-1024.png`
- `prod/app-icon.icon` -> `prod/black-macos-1024.png`

The result must be a 1024×1024 PNG with the classic macOS safe area: the opaque icon body is 824×824, inset 100 pixels on every side, with only the native Icon Composer shadow extending into the surrounding transparent canvas.

To have Codex perform the native exports, paste this prompt into a task opened at the repository root:

```text
Use [@Computer](plugin://computer-use@openai-bundled) and the Icon Composer app to export the three macOS app icons in this repository.

For each project below, use Platform: macOS pre-Tahoe, Appearance: Default, Size: 1024pt, and Scale: 1×, then save the PNG to the exact destination:

- assets/dev/app-icon.icon -> assets/dev/blueprint-macos-1024.png
- assets/nightly/app-icon.icon -> assets/nightly/nightly-macos-1024.png
- assets/prod/app-icon.icon -> assets/prod/black-macos-1024.png

Do not resize, composite, or otherwise post-process the exported PNGs.

Verify every result is 1024×1024 and has the classic macOS safe area: an 824×824 opaque body inset 100px on every side, with only Icon Composer's native shadow extending beyond it.
```

Do not edit the generated PNG or ICO files directly.

For macOS 26 and newer, `scripts/build-desktop-artifact.ts` compiles `Assets.car` directly from `assets/nightly/app-icon.icon` or `assets/prod/app-icon.icon` into the build stage using `xcrun actool` (Xcode 26+) and sets `CFBundleIconName: "app-icon"`. Precompiled `Assets.car` binaries are intentionally not committed to `assets/` so upstream syncs cannot silently replace Winograd's macOS icon; when building on a host without Xcode 26 `actool` support, the build omits `Assets.car` and `CFBundleIconName` and falls back to `icon.icns`.

To test compiling a catalog locally on macOS with Xcode 26 or newer (shown for `nightly`):

```sh
mkdir -p /tmp/winograd-actool
xcrun actool assets/nightly/app-icon.icon --compile /tmp/winograd-actool --app-icon app-icon \
  --output-partial-info-plist /dev/null --target-device mac --platform macosx \
  --minimum-deployment-target 26.0
```

## Android launcher artwork

Run `vp run icons:export:android` after changing the production artwork or the Android background layers. Both mobile clients use the same padded foreground so Android’s launcher mask leaves the computer visible. The development and nightly backgrounds still use their respective SVG layers.

The themed launcher and notification icons use the single-color monitor face in `prod/logo.svg`. Keep the widget SVGs in sync with this mark.
