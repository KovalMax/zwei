---
name: zwei-grove-design
description: Apply and review the Grove design system in Zwei, including theme tokens, workspace components, responsive call layouts, loading states, and mobile PWA surfaces.
---

# Zwei Grove design system

Use the approved Grove prototype under `.local/ui-lab/` when available. Compare the rendered application against it in both themes. The prototype is a visual reference; the Angular code is the source for behavior and accessibility.

## Tokens

| Purpose | Existing token or source |
| --- | --- |
| Page canvas and inset surface | `--grove-paper`: light `#f4f6ef`, dark `#171f1e` |
| Raised panel, header, sheet and composer | `--grove-panel`: light `#fff`, dark `#202c2a` |
| Conversation wallpaper | `--grove-dots` and `--conversation-wallpaper`; respect selected wallpaper |
| Selected or primary control | `--zwei-mint` with `--zwei-mint-ink` |
| Subtle selection or hover | `--zwei-brand-surface` with `--zwei-brand-text` |
| Focus and emphasis | `--zwei-brand-edge` or the surface’s `--zwei-focus` |
| Text, secondary text and borders | `--chat-text-strong`, `--chat-muted`, `--chat-line` |
| Status and destructive actions | `--chat-info-*`, `--chat-warning-*`, `--chat-danger-*`, or `--zwei-danger` according to purpose |
| Typography and controls | `--zwei-font`, `--zwei-font-body`, `--zwei-space-sm` (8px), `--zwei-target` (44px) |

Read `frontend-app/src/styles.css` and `frontend-app/src/app/grove-entry.css` before introducing a token. Define theme values centrally, then consume semantic variables in components. Check both the base declaration and theme overrides: a literal in a more specific rule can silently override a migrated surface. Native manifest and initial theme-color metadata need literal values; keep them aligned with Grove.

## Components and states

- **Workspace:** reuse workspace navigation, search, filters, and the compact conversation rail. Selected navigation uses filled icons; inactive items use outlines. Keep unread counts and timestamps on one line and row actions aligned.
- **Thread:** use the selected wallpaper, shared message bubbles and composer. Header, list, and composer must remain independently usable at mobile widths. Keep overlays inset and ensure tap targets and keyboard focus do not overlap neighboring controls.
- **Calls:** reuse the call frame, icon actions, camera tiles, device controls and minimized banner. Show one call identity. Direct video uses the main peer feed plus a smaller self-preview; audio uses an avatar stage. Keep hang-up visually distinct and screen shares uncropped. Verify active, focused, split, device, and minimized states for both direct and group calls.
- **Group settings:** keep the Members roster and Add person dialog separate. Keep management actions gated by role. Check first-row action tooltips against the Add person control.
- **Loading and feedback:** use `app-loading-spinner` with one live status per loading region. Anchor the spinner to a stable container, outside the layout of labels and asynchronously appearing controls. Keep the viewport, shell, and workspace backgrounds on Grove tokens so a gesture or route change cannot expose a legacy canvas. Reuse `app-notice` for persistent feedback and provide a clear retry when appropriate.

## Review

Check first paint, route transitions, installed-PWA gestures, empty/loading/error states, hover, keyboard focus, disabled controls and reduced motion. Verify computed colors, contrast, target sizes, containment and overlap in a rendered browser; inspect captures in both themes. Use the Docker-backed targets in `AGENTS.md`. Chromium emulation does not validate native iOS gesture snapshots; verify those on an installed iPhone PWA.

For literal-color audits, distinguish central token values, intentionally fixed media/brand artwork and selectable chat palettes from legacy component overrides. Review remaining literals especially in call surfaces and device controls, profile/auth forms, admin fallback styles, and Material overlays before claiming a complete migration.
