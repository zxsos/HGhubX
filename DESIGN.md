---
version: "alpha"
name: HGhubX Cinema Glass
description: Cold obsidian cinema dark and cool studio light design system with restrained coral accent, liquid glass floating chrome, and inset-track interactive controls across desktop, mobile, and TV.
colors:
  dark:
    canvas: "#07080b"
    bg: "#0c0e12"
    surface-1: "#14171f"
    surface-2: "#1b1f29"
    surface-3: "#242936"
    surface-4: "#353c4d"
    on-surface: "#f4f6fa"
    muted: "#a9b2c3"
    dim: "#8a94a8"
    primary: "#f4f6fa"
    on-primary: "#0c0e12"
    accent: "#ff6e66"
    accent-container: "#2b1a1d"
    on-accent-container: "#ffd8d4"
    secondary: "#1b202c"
    on-secondary: "#dce5f5"
    info: "#5cc8ff"
    star: "#f2c86e"
    success: "#7fd49c"
    warn: "#f4c152"
    danger: "#ff8680"
    on-danger: "#360d0b"
    edge: "rgb(224 234 252 / 0.09)"
    highlight: "rgb(240 246 255 / 0.08)"
    glass-bg: "rgb(18 21 28 / 0.84)"
    glass-edge: "rgb(224 234 252 / 0.14)"
    scrim: "rgb(4 6 10 / 0.68)"
    switch-off-thumb: "#96a0b3"
  light:
    canvas: "#ebeef3"
    bg: "#f3f5f8"
    surface-1: "#ffffff"
    surface-2: "#f6f8fb"
    surface-3: "#e7ebf1"
    surface-4: "#d0d7e2"
    on-surface: "#141821"
    muted: "#505868"
    dim: "#616a7c"
    primary: "#12151d"
    on-primary: "#ffffff"
    accent: "#c9332b"
    accent-container: "#fdebe9"
    on-accent-container: "#8e231c"
    secondary: "#edf1f8"
    on-secondary: "#2c3a52"
    info: "#0072b2"
    star: "#8a5600"
    success: "#1b5e36"
    warn: "#8f5200"
    danger: "#a82a24"
    on-danger: "#ffffff"
    edge: "rgb(18 24 38 / 0.09)"
    highlight: "rgb(255 255 255 / 0.80)"
    glass-bg: "rgb(255 255 255 / 0.86)"
    glass-edge: "rgb(18 24 38 / 0.10)"
    scrim: "rgb(12 16 24 / 0.36)"
  tv:
    bg: "#0c0f15"
    focus-bg: "#f5f7fa"
    focus-fg: "#090d13"
    accent: "#ff6e66"
typography:
  page-title-desktop:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 32px
    fontWeight: 800
    lineHeight: 1.2
    letterSpacing: 0em
  page-title-mobile:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 26px
    fontWeight: 800
    lineHeight: 1.2
    letterSpacing: 0em
  section-heading:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 18px
    fontWeight: 700
    lineHeight: 1.3
  card-title:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.35
  body-md:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
  body-sm:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.45
  label-section:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 12px
    fontWeight: 650
    lineHeight: 1.25
    letterSpacing: 0.04em
  numeric-control:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: 13.5px
    fontWeight: 650
    lineHeight: 1.3
    fontFeature: '"tnum"'
rounded:
  badge: 6px
  xs: 8px
  sm: 12px
  poster: 14px
  md: 20px
  lg: 28px
  glass: 32px
  full: 999px
spacing:
  xxs: 4px
  xs: 8px
  sm: 12px
  md: 16px
  page-min: 18px
  lg: 24px
  page-max: 32px
  touch-target: 44px
motion:
  press:
    duration: 55ms
    delay: 0ms
    timingFunction: ease-out
  control:
    duration: 160ms
    delay: 0ms
    timingFunction: ease
  glide-desktop:
    duration: 180ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
  glide-mobile:
    duration: 240ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
  tab-switch:
    duration: 210ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
  sheet-enter:
    duration: 280ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
components:
  button-primary-dark:
    backgroundColor: "{colors.dark.primary}"
    textColor: "{colors.dark.on-primary}"
    rounded: "{rounded.full}"
    typography: "{typography.card-title}"
    height: 36px
  button-primary-light:
    backgroundColor: "{colors.light.primary}"
    textColor: "{colors.light.on-primary}"
    rounded: "{rounded.full}"
    typography: "{typography.card-title}"
    height: 36px
  button-secondary-dark:
    backgroundColor: "{colors.dark.surface-1}"
    textColor: "{colors.dark.on-surface}"
    rounded: "{rounded.full}"
    typography: "{typography.card-title}"
    height: 36px
  button-danger-dark:
    backgroundColor: "{colors.dark.danger}"
    textColor: "{colors.dark.on-danger}"
    rounded: "{rounded.full}"
    typography: "{typography.card-title}"
  segmented-track-dark:
    backgroundColor: "{colors.dark.surface-3}"
    textColor: "{colors.dark.muted}"
    rounded: "{rounded.full}"
  segmented-active-light:
    backgroundColor: "{colors.light.surface-1}"
    textColor: "{colors.light.accent}"
    rounded: "{rounded.full}"
  stepper-inset-dark:
    backgroundColor: "{colors.dark.surface-3}"
    textColor: "{colors.dark.on-surface}"
    rounded: "{rounded.full}"
    typography: "{typography.numeric-control}"
    height: 36px
  select-inline-dark:
    backgroundColor: "{colors.dark.surface-2}"
    textColor: "{colors.dark.on-surface}"
    rounded: "{rounded.full}"
    height: 36px
  setting-card-dark:
    backgroundColor: "{colors.dark.surface-1}"
    textColor: "{colors.dark.on-surface}"
    rounded: "{rounded.md}"
    padding: "{spacing.md}"
  setting-card-light:
    backgroundColor: "{colors.light.surface-1}"
    textColor: "{colors.light.on-surface}"
    rounded: "{rounded.md}"
    padding: "{spacing.md}"
  live-badge-dark:
    backgroundColor: "{colors.dark.accent-container}"
    textColor: "{colors.dark.on-accent-container}"
    rounded: "{rounded.full}"
  live-badge-light:
    backgroundColor: "{colors.light.accent-container}"
    textColor: "{colors.light.on-accent-container}"
    rounded: "{rounded.full}"
  tv-focus:
    backgroundColor: "{colors.tv.focus-bg}"
    textColor: "{colors.tv.focus-fg}"
    rounded: "{rounded.sm}"
---

# HGhubX Design System

## Overview

HGhubX uses a **Cinema Glass** aesthetic: deep cold-obsidian theater surfaces in dark mode, clean cool-studio neutrals in light mode, and a single restrained coral accent (`#ff6e66` dark / `#c9332b` light). Visual hierarchy comes from tonal surface stepping (`canvas -> bg -> s1 -> s2 -> s3 -> s4`), 1px specular top rims, and typography scale rather than heavy borders, neon glow, or decorative gradients.

Translucent liquid glass is reserved strictly for floating chrome (mobile dock, active source pill, floating settings header, modals, and toasts) and is automatically disabled over hardware `<video>` layers, during route/tab transitions, and under reduced-transparency settings. Scrolling content cards always stay solid for crisp legibility and GPU efficiency.

Canonical stylesheets live in `@src/styles/ios.css`, `@src/styles/source-select.css`, `@src/styles/video-details.css`, `@src/app/shell/desktop-chrome.css`, and `@docs/subsystems/ui-components.md`.

## Colors

- **Surfaces (Dark):** Pure obsidian stage (`#07080b` canvas, `#0c0e12` page background) stepped up through cold slate cards (`#14171f` `s1`, `#1b1f29` `s2`, `#242936` `s3` recessed control tracks, `#353c4d` `s4` hover/borders).
- **Surfaces (Light):** Neutral studio mist (`#ebeef3` canvas, `#f3f5f8` page background) paired with pure white cards (`#ffffff` `s1`), soft secondary pills (`#f6f8fb` `s2`), and cool recessed tracks (`#e7ebf1` `s3`).
- **Primary vs. Accent Restraint:** High-contrast ink (`#f4f6fa` dark / `#12151d` light) carries primary actions and active dark-mode segmented thumbs; coral (`#ff6e66` dark / `#c9332b` light) is reserved for brand highlights, active switches, light-mode active segmented text, slider fills, hot-search/top-3 rank anchors, and live timer badges.
- **Semantic Status:** Warning/retry states use dedicated amber tokens (`#f4c152` dark / `#8f5200` light) so they never collide with coral selection states. Danger actions use semantic red (`#ff8680` / `#a82a24`), never muted opacity tricks.
- **TV Edition:** Shares the cold-obsidian stage (`#0c0f15`) and coral brand accent (`#ff6e66`), using high-contrast white focus surfaces (`#f5f7fa` background, `#090d13` text) for 10-foot D-pad legibility.

## Typography

- **System-First Stack:** Uses native platform sans-serif (`system-ui, -apple-system, BlinkMacSystemFont, sans-serif`) for zero web-font flash and crisp CJK + Latin rendering. Accessibility bold text (`html.font-bold`) remaps `--hg-fw-*` tokens globally.
- **Responsive Title Scale:** Page titles step cleanly across container sizes (`26px` narrow mobile -> `30px` tablet -> `32px` desktop) with `font-weight: 800`, `line-height: 1.2`, and `text-wrap: balance`.
- **Tabular Numerals:** All counters, durations, ratings, rankings, sliders, and numeric steppers enforce `font-variant-numeric: tabular-nums` (`"tnum"`) so live countdowns and stepping values never jitter horizontally.
- **Mobile Input Zoom Guard:** Text and numeric inputs on coarse pointers / mobile platforms always compute to `>= 16px` font-size so iOS WebKit never auto-zooms the viewport on focus.

## Layout

- **Page Insets & Container Queries:** Headers and scroll containers share `--ios-page-inset` (`clamp(18px, 2.5vw, 32px)`) plus safe-area insets (`--sal`, `--sar`, `--sat`, `--sab`). Component layouts adapt via CSS `@container` queries (with `@supports not (container-type: inline-size)` media-query fallbacks for legacy WebViews) instead of brittle global viewport checks.
- **Maximum Content Width:** Desktop browsing surfaces cap at `1720px` (`--ios-content-max`) with a docked left navigation sidebar.
- **Dual-Column Alignment:** Wide multi-column views (such as Search discovery `>= 820px` and Settings master-detail) align column bottom edges and keep sibling toolbar controls on a unified desktop height baseline (`36px` in settings controls, `38px` in library/browse toolbars).
- **Touch Target Floor:** All interactive controls on `@media (pointer: coarse)` maintain `44px × 44px` hit areas (visually compact controls use pseudo-element hit-target expanders `::after`).

## Elevation & Depth

- **Solid Cards:** Settings groups, discovery cards, and rank rows rely on `1px solid var(--ios-edge)` + subtle `--surface-shadow` + `1px` top highlight rim (`--ios-highlight`), with zero scroll-area `backdrop-filter`.
- **Recessed Groove vs. Raised Thumb:** Interactive selectors (`SegmentedControl`, `SleepTimerSetting` track, playback rate/quality tracks, and `SkipIntroOutroSetting` inset stepper) share a physical depth metaphor: a recessed `s3` outer capsule groove (`padding: 3px`) holding a raised `s1`/white active pill or value readout.
- **Floating Liquid Glass:** Modals, sheets, toasts, and mobile navigation chrome use `--glass-bg`, `blur(18px–20px) saturate(145%)`, diagonal specular shine, and deep floating shadow—stripped immediately during animated transitions and over video surfaces.

## Shapes

- **Pill Controls (`999px`):** Buttons, switches, segmented controls, filter chips, inline `SourceSelect` triggers, range tracks, and inset steppers all share `--control-radius: 999px`.
- **Media & Cards:** Posters use `14px` radius (`12px` landscape) with a `1px` inner edge ring so dark covers stay separated from `#0c0e12` backgrounds; badges use `5px–6px` micro-corners; dialogs/menus use `12px–16px`; settings groups use `20px` (`--r-md`); floating glass chrome uses `32px` (`--glass-radius`).

## Motion & Micro-interaction

- **Signature Curve:** All primary glides use `cubic-bezier(0.22, 1, 0.36, 1)` (`--motion-glide`), tuned snappier on fine-pointer desktops (`180ms`) than touch devices (`240ms`).
- **Tactile Press Feedback:** Standard buttons compress subtly (`scale: 0.965`, `55ms`); switches stretch their thumb capsule horizontally (`+5px` width) on press; range slider thumbs expand (`scale: 1.08` hover, `1.14` active) with a soft coral halo and highlight their numeric pill badge while dragging.
- **Zero-Jank Transitions:** Route and tab transitions animate GPU-only `transform` and `opacity`, pausing `backdrop-filter` readbacks while moving.
- **Reduced Motion & Contrast:** `@media (prefers-reduced-motion: reduce)` eliminates all keyframe motion and scale/width transforms while preserving logical thumb positions; `@media (forced-colors: active)` restores explicit `ButtonText` borders and `Highlight` focus/selection states.

## Voice & Content Strategy

- **No Decorative Subtitles:** Pages, panels, and dialogs keep only their primary title unless helper text conveys necessary state, constraints, or visible consequences.
- **User-Facing Consequences Only:** Setting descriptions explain what the user sees or gets—never internal frameworks, fallback chains, IPC names, or storage keys.
- **Strict Semantic i18n:** Zero hardcoded natural-language copy in frontend or Rust code; all visible strings and accessible labels resolve through semantic keys in `i18n/packs/`.

## Components

- **Inset Track Stepper (`SkipIntroOutroSetting`, custom `SleepTimerSetting`):** Outer `s3` pill groove (`36px` desktop / `52px` touch), borderless `−5` (true Unicode minus `−`) and `+5` buttons with long-press auto-repeat (`350ms` delay / `95ms` interval), raised central value pill (`s1` dark / `#ffffff` light) with tight value+unit pairing, muted zero-value state, focus auto-select, and `↑/↓` (`±5`) / `Shift+↑/↓` (`±1`) keyboard nudging.
- **Recessed Track Presets (`SegmentedControl`, `SleepTimerSetting`, playback drawer speed/quality/sleep tracks):** Continuous `s3` capsule groove (`padding: 3px`) with high-contrast raised active pill (`primary` in dark, pure `#ffffff` with coral `--p-accent` text in light).
- **Unified Settings Slider (`.ios-settings-range`):** Shared across `IdleControlsSetting` and `DanmakuSettings`; `6px` coral-filled groove, pure white `20px` (`22px` touch) thumb with `2px` accent ring, dragging value pill badge, and double-click to reset to default.
- **Inline Select Capsule (`SourceSelect` inline mode):** Raised `999px` pill trigger (`36px` desktop / `44px` touch) with `180°` rotating chevron and focus ring when expanded; opens anchored portal menu on desktop and bottom `Sheet` on mobile.
- **Toggle Switch (`.ios-switch`):** `52px × 28px` track inside a `44px` touch slot; dark-mode off thumb softened to cool slate (`#96a0b3`) for instant on/off contrast against pure white on-state thumb + coral track.

## Do's and Don'ts

- **Do** reuse shared primitives (`Button`, `Input`, `SegmentedControl`, `SourceSelect`, `Toggle`, `.ios-settings-range`, `.ios-skip-seconds-editor`) instead of creating one-off per-page controls.
- **Do** keep one primary high-contrast CTA per view (e.g., Import Source in Source Manager) and demote sibling actions to secondary or subtle pills.
- **Do** maintain parity across desktop and mobile platforms, restricting a feature by OS only when a verified system/WebView/hardware limitation exists.
- **Don't** apply `backdrop-filter` over live `<video>` elements or inside scrolling content card lists.
- **Don't** mix Tailwind layout utilities (`flex`, `min-h-8`, `!px-*`) to override `@layer components` responsive grids or `44px` coarse-pointer touch targets.
- **Don't** use recessed text-input styling (`12px` inset box) for non-editable select triggers or bare unstyled native `<input type="range">` sliders.
- **Don't** decorate every list icon or rank row with the coral brand accent—reserve coral for active state, top-3 ranks, and primary focal anchors.
