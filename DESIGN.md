---
name: NVCode
description: A precise code workbench with smoked glass context and a stable reading plane.
colors:
  accent: "#8ab4ff"
  accent-hover: "#adcaff"
  accent-light: "#b8d2ff"
  editor-bg: "#101722"
  editor-fg: "#e0e8f5"
  editor-line-highlight: "#172131"
  editor-selection: "#294769"
  editor-cursor: "#a9c9ff"
  ui-bg: "#151e2c"
  ui-bg-secondary: "#1c283a"
  ui-bg-tertiary: "#26364c"
  ui-border: "#2b384c"
  ui-border-hover: "#526582"
  text-primary: "#e8eef8"
  text-secondary: "#a4b2c8"
  text-tertiary: "#93a2b9"
  text-inverse: "#101a2b"
  success: "#8ed8b5"
  warning: "#e7bf83"
  error: "#f49da5"
  sidebar-item-hover: "#1f2c40"
  sidebar-item-active: "#253c5a"
  glass-panel: "color-mix(in srgb, var(--ui-bg) 82%, transparent)"
  glass-border: "color-mix(in srgb, var(--text-primary) 12%, transparent)"
  glass-highlight: "color-mix(in srgb, var(--text-primary) 8%, transparent)"
  surface-hover: "color-mix(in srgb, var(--text-primary) 6%, transparent)"
  accent-soft: "color-mix(in srgb, var(--accent) 12%, transparent)"
  control-bg: "color-mix(in srgb, var(--editor-bg) 65%, transparent)"
  light-accent: "#285da8"
  light-accent-hover: "#204d8e"
  light-accent-light: "#346bb8"
  light-editor-bg: "#f9fbff"
  light-editor-fg: "#253247"
  light-editor-line-highlight: "#edf2fa"
  light-editor-selection: "#c6dbfa"
  light-ui-bg: "#eaf0f9"
  light-ui-bg-secondary: "#e0e8f4"
  light-ui-bg-tertiary: "#d4dfef"
  light-ui-border: "#c6d2e3"
  light-ui-border-hover: "#879bb7"
  light-text-secondary: "#4d607b"
  light-text-tertiary: "#586a83"
  light-text-inverse: "#fff"
  light-success: "#267153"
  light-warning: "#8a5c16"
  light-error: "#af3443"
  light-sidebar-item-hover: "#dde7f6"
  light-sidebar-item-active: "#cbdcf5"
  contrast-bg: "#000"
  contrast-text: "#ffff00"
  contrast-secondary: "#fff"
  contrast-tertiary: "#ccc"
  contrast-raised: "#1a1a1a"
  contrast-ui-tertiary: "#333"
  contrast-accent: "#1e90ff"
  contrast-accent-hover: "#69b7ff"
  contrast-accent-soft: "#132b45"
  contrast-success: "#00ff00"
  contrast-warning: "#ffa500"
  contrast-error: "#ff8080"
typography:
  display:
    fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "38px"
    fontWeight: 650
    lineHeight: 1.15
    letterSpacing: "-.035em"
  headline:
    fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "19px"
    fontWeight: 400
    letterSpacing: "-.015em"
  title:
    fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-.025em"
  body:
    fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "12px"
    lineHeight: 1.75
  body-base:
    fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "13px"
  label:
    fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "11px"
    fontWeight: 600
    letterSpacing: ".01em"
  metadata:
    fontFamily: "'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "10px"
  mono:
    fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace"
    fontSize: "12px"
    lineHeight: 1.6
  terminal:
    fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace"
    fontSize: "13px"
    lineHeight: 1.4
rounded:
  inline-highlight: "2px"
  xs: "4px"
  sm: "6px"
  control: "7px"
  button: "8px"
  rail: "9px"
  standard: "10px"
  panel: "12px"
  composer: "13px"
spacing:
  xs: "4px"
  sm: "8px"
  compact: "10px"
  md: "12px"
  lg: "16px"
  content: "18px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.text-inverse}"
    rounded: "{rounded.button}"
    padding: "0 14px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  button-secondary:
    backgroundColor: "{colors.control-bg}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.button}"
    padding: "0 14px"
  button-subtle:
    backgroundColor: "color-mix(in srgb, var(--accent) 14%, transparent)"
    textColor: "{colors.accent}"
    rounded: "{rounded.control}"
    padding: "7px 12px"
  input-search:
    backgroundColor: "{colors.control-bg}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.control}"
    padding: "7px 9px"
  nav-rail:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.accent}"
    rounded: "{rounded.rail}"
    size: "36px"
  context-chip:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.accent}"
    rounded: "{rounded.sm}"
    padding: "3px 9px"
  extension-row:
    backgroundColor: "transparent"
    textColor: "{colors.text-primary}"
    rounded: "0"
    padding: "12px 10px"
  editor-tab:
    backgroundColor: "{colors.editor-bg}"
    textColor: "{colors.text-primary}"
    rounded: "7px 7px 0 0"
    padding: "0 11px"
    height: "37px"
  ai-composer:
    backgroundColor: "{colors.control-bg}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.composer}"
    padding: "11px 12px 9px"
---

# Design System: NVCode

## Overview

**Creative North Star: "Smoked optical workbench"**

NVCode uses smoked slate glass around a steady code surface. Thin illuminated edges, low saturation layers, and a restrained ice blue accent give the desktop IDE the precision of an optical instrument. The reading plane stays calm while surrounding controls remain distinguishable at working density.

The material supports long editing sessions: system typography for controls, monospace for code and terminal output, compact navigation, and clear keyboard focus. The same geometry carries through dark, light, high contrast, and extension themes. The main window uses one integrated renderer header in place of the native title and menu rows; native shortcuts and window behavior remain connected through scoped Electron commands.

**Key Characteristics:**

- Smoked glass context panels around an opaque editor.
- Ice blue selection and action states with quiet semantic colors.
- Compact system typography and shared outline SVG icons.
- Thin boundaries, restrained reflections, and visible keyboard focus.
- Theme aware surfaces with reduced motion and transparency fallbacks.

Extracted from `src/renderer/styles/glass.css`, `glass-shell.css`, `glass-ai.css`, `components/ThemeManager.js`, `components/terminal.js`, and the shared icon source. The frontmatter records implemented tokens; `.impeccable/design.json` holds depth, motion, breakpoint metadata, and component specimens. Color ramps in the sidecar are synthesized preview metadata, not additional application palette tokens.

## Colors

The palette combines blue black reading surfaces, cool slate context, pale foregrounds, and a single ice accent. Unprefixed frontmatter colors describe the dark theme; `light-` and `contrast-` entries record the alternate built-in palettes.

### Primary

- **Ice Blue** (`accent`): selected navigation, primary actions, focus, folders, and the refracted monogram. The hover and light variants distinguish state without introducing another brand hue.
- **Deep Ice Blue** (`light-accent`): the light theme's stronger blue supports readable actions on pale chrome.
- **Contrast Blue** (`contrast-accent`): explicit selection and focus in the high contrast theme.

### Neutral

- **Midnight Reading Plane** (`editor-bg`, `editor-fg`): editor and terminal canvas. Code selection, current line, and cursor use their dedicated editor tokens.
- **Smoked Slate** (`ui-bg`, `ui-bg-secondary`, `ui-bg-tertiary`): context, raised controls, and hover layering. The border pair supplies quiet separation and stronger interaction boundaries.
- **Frosted Ink** (`text-primary`, `text-secondary`, `text-tertiary`): primary information, supporting copy, and compact metadata. `text-inverse` supplies primary action contrast.
- **Pale Crystal** (`light-editor-bg`, `light-ui-bg` and their related tokens): the light theme keeps the same structural roles with darker foregrounds.
- **Explicit Contrast** (`contrast-bg`, `contrast-text`, `contrast-secondary`): solid black, yellow reading text, and white supporting text and borders replace translucency.
- **Optical Material** (`glass-panel`, `glass-border`, `glass-highlight`, `surface-hover`, `control-bg`): source `color-mix()` expressions remain live against the active theme. Preserve these expressions rather than baking dark values into new components.

### Semantic States

Success, warning, and error use their named tokens for actual outcomes, unsaved markers, and problems. Their light and high contrast counterparts serve the same roles. Syntax highlighting and terminal ANSI colors belong to their own reading systems; they do not expand the interface accent palette.

**The Reading Plane Rule.** Keep the editor and terminal backgrounds opaque. Apply glass to peripheral context and floating controls.

The stylesheet bridges legacy `bg0`–`bg4`, `text0`–`text2`, semantic, Monaco, and panel aliases to the current token system. Extension themes map their editor, sidebar, list, border, text, accent, and terminal colors through ThemeManager; material expressions then adapt to those values. Built-in themes clear the injected extension overrides. Use the semantic CSS properties in new work rather than adding a second palette.

## Typography

**Display and Body Font:** Segoe UI Variable with Segoe UI and system fallbacks, as recorded in the frontmatter.

**Code Font:** Cascadia Code with JetBrains Mono and Consolas fallbacks. The terminal intentionally prioritizes JetBrains Mono before Cascadia Code.

The interface uses compact, familiar operating system type. Restrained weight and tracking carry hierarchy; code and numeric data keep their own fixed width rhythm.

### Hierarchy

- **Display:** the welcome product title; it reduces to (32px) in the medium layout and (29px) in the compact layout.
- **Headline:** the welcome supporting heading; compact layout uses (16px).
- **Title:** assistant welcome headings; at widths up to (1100px), the assistant title reduces to (15px).
- **Body:** assistant messages and explanatory reading. The welcome description uses the base body size with generous leading. File labels and tabs use (12px); assistant supporting text commonly uses line height (1.7).
- **Label:** section headers, compact actions, and control names. Headers use sentence case with restrained tracking.
- **Metadata:** status bar, model, token, and history details; the smallest contextual hints use (9px).
- **Mono:** code blocks and code data. Terminal type has its own explicit role. Cursor coordinates and token counts use tabular numerals where implemented.

**The Control Type Rule.** Use the system stack for navigation, buttons, settings, and shortcuts. Reserve monospace for code, terminal content, and code related data.

## Layout

The workbench fills the available window height. A compact toolbar (46px) and status bar (26px) frame the working area. The toolbar centers the real project control in a column that grows from (160px) to (380px). The main area uses a persistent navigation rail and sidebar, a flexible editor, and a resizable assistant. Desktop sidebar width starts at (260px); its minimum is (210px). The assistant uses a preferred width of `clamp(300px, 30vw, 420px)` and a minimum of (290px). Resize gutters are (8px), with a small centered grip rather than a heavy divider.

Use the observed compact spacing values in the frontmatter. Outer workbench padding is (10px) horizontally. File and tab headers are (44px); editor breadcrumbs are at least (29px). File rows are at least (29px), and tabs are (37px) tall inside the tab header. Long paths truncate; content regions retain `min-width: 0` and `min-height: 0` so their own scroll areas work.

At (1200px) and below, secondary central status content is hidden. Between (769px) and (1100px), the assistant narrows to (300px), the sidebar is bounded between (200px) and (260px), welcome spacing tightens, and actions can wrap. At (768px) and below, the toolbar becomes (42px), the navigation rail is (46px), the editor and assistant stack, and resize gutters are hidden. The assistant row reserves at least (230px); opening a sidebar panel uses a reachable overlay with width capped at (320px). The compact status bar is (24px).

Extension results form a single scrollable sidebar list. Rows size to their content, titles wrap, descriptions clamp to two lines, and actions wrap within the available width. Floating settings and menus are bounded by the viewport and scroll vertically. Keep these content limits when adding longer labels or recovery states.

## Elevation & Depth

Depth comes from tonal layering, fine borders, a faint inset reflection, and selective blur. Peripheral panels use blur (24px) and saturation (115%) with a diagonal highlight; the editor remains solid. Floating menus and settings use a structural shadow to distinguish their temporary layer. Ordinary rows, tabs, and assistant messages remain quiet at rest and on hover.

### Shadow Vocabulary

- **Glass inset** (`--glass-inset`): `inset 0 1px 0 var(--glass-highlight)` marks the upper edge of the main panel shells.
- **Popover** (`--shadow-popover`): `0 16px 48px #0005` supports context menus, theme selection, history, and assistant settings.
- **Welcome refraction:** the monogram combines an inset highlight with `0 12px 28px #0002`; keep this effect attached to the identity mark.
- **Compact sidebar overlay:** `12px 0 32px rgb(0 0 0 / 28%)` separates the opened navigation panel from the editor.

**The Quiet Depth Rule.** Use material and boundaries for persistent panels; reserve the large shadow for temporary overlays.

State changes use (120ms) control feedback, (170–180ms) view/message reveals, and (220ms) panel arrivals, with `cubic-bezier(.16, 1, .3, 1)` deceleration. The shared motion controller observes specific UI roots and schedules finite animations; it never watches Monaco's changing subtree or runs a permanent animation loop. Streaming responses and interactive resizing batch work with `requestAnimationFrame`, following the display cadence without a fixed 30/60 FPS timer. Reduced motion removes spatial arrivals, ghost text animation and button scaling; existing color/focus feedback remains available. Reduced transparency solidifies panel backgrounds and removes the principal panel blur. High contrast removes glass reflections, uses solid backgrounds and explicit boundaries, and disables peripheral backdrop blur.

Visibility changes use the shared `surface-motion.js` lifecycle: (220ms) entry, (150ms) exit, then layout removal. Closing makes controls inert immediately; reopening cancels the outgoing transition and its delayed cleanup. Transforms respect existing centering and responsive positioning. Internal views sequence their exits and entries without competing flex panes. Menus, dialogs, context chips, tabs, terminal instances and extension views retain their content until the exit finishes. Reduced motion and hidden documents commit visibility immediately. The ghost typing animation is independent of these visibility transitions.

## Shapes

Small curved controls sit within gently rounded panel shells. Use the frontmatter radius roles: compact fields and actions, slightly rounder navigation controls, and larger panel and composer corners. File tabs round only the top corners and join the editor plane. Extension results use square, contiguous rows with bottom separators. Keyboard hints use the smallest corner treatment; status and dirty markers remain circular.

The welcome monogram is the main geometric signature: two offset outline N strokes create refraction inside a soft square (76px with 20px corners). Its compact treatment is (50px with 14px corners). The mark is a contained identity detail, not a reason to add decorative glass badges to unrelated content.

## Components

### Buttons

Primary welcome actions use Ice Blue, inverse text, medium weight, a minimum height of (40px), and the button radius. Secondary actions use the control surface with a fine glass border. Hover changes the material or accent shade; controls do not jump or lift. Explorer actions use a translucent accent fill with an accent border, a minimum height of (32px), and compact (11px) text. Generic primary actions use the control radius and a minimum height of (32px).

Keyboard focus uses a visible accent outline (2px) with an offset of (3px). Contained file and extension rows move the outline inside their bounds. Disabled buttons reduce opacity to (.45) and use the disabled cursor; extension installation progress uses (.6) and a waiting cursor.

### Inputs / Fields

Search fields use the control surface, primary text, a fine glass boundary, and the control radius. They are at least (32px) tall; focus strengthens the border to the accent. Placeholder text uses the tertiary foreground at full opacity. The assistant composer contains a transparent multiline field within the larger control shell; `focus-within` accents the shell border. Preserve the caret accent and keyboard focus treatment.

File and folder creation dialogs use text actions (`.fm-dialog-btn`), with content-sized width, at least (86px) by (36px), and a (10px) action gap. Reserve `.fm-btn` for the small icon controls in the explorer toolbar. The dialog field has one (2px) accent outline at (-1px) offset and no focus shadow. Dialogs are (400px) wide, bounded by (16px) viewport margins, with (24px) padding and scrollable overflow. Keep Tab within their controls, allow Escape from every control, and restore the opener's focus on close.

### Chips

Assistant context chips use the soft accent fill, glass border, small radius, and compact type. Long names truncate within the available width. Removal is an explicit icon button whose hover uses the error color. Extension category filters use compact horizontal scrolling controls with the same soft accent selection language.

### Navigation

Shared decorative SVG icons use a (24px) view box, no fill, current color strokes (1.6px), and rounded line caps and joins. Most appear at (16px); context controls can be smaller. Labels and accessible names belong to the containing controls.

The rail uses (36px) square targets. Active controls use accent text, a soft accent fill, and a fine inset stroke. File rows use quiet hover fills and soft accent selection without decorative left rails. Tabs use muted inactive text, a solid editor active surface, and an accent file icon. Close controls become visible for the active tab and keyboard focus; unsaved state is a small warning marker.

### Cards / Containers

Persistent panel shells use the panel radius, glass border, and inset reflection. The assistant shares this shell, with restrained user message bubbles and bordered code blocks. Extension entries are content sized list rows rather than floating tiles; their hover uses the raised UI surface with no transform or shadow. Popovers use the panel radius, near opaque theme surface, viewport limits, and popover shadow.

### Terminal and Editor

Monaco uses the matching built-in theme or the chosen extension theme. Preserve its dedicated syntax, selection, cursor, line number, and diagnostic colors. The terminal takes background, foreground, cursor, and selection from the active CSS tokens. Its ANSI palette switches to darker readable inks when the active color scheme is light, including light extension themes; the dark ANSI palette uses brighter colors. Theme changes update existing terminal instances. Keep terminal output opaque and retain the explicit terminal typography.

### Integrated window header

The single (46px) workbench header contains the official mark and NVCode, Archivo / Editar / Ver, project control, panel toggles, and custom minimize / maximize or restore / close buttons. The native Windows title and application menu strips must not appear, including on Alt. Blank header regions drag the frameless, resizable native window; interactive controls and popup menus are explicitly excluded from drag regions.

Menus use the same semantic glass surfaces and text tokens as the workbench, with short entry/exit animations, Spanish labels, shortcut hints, keyboard navigation and focus restoration before editing commands. Window controls use quiet (30px) targets and standard thin line icons; only close turns semantic red on hover. State updates reflect maximize, restore, fullscreen and focus. Keep these controls readable in light, dark and high contrast themes and accessible by keyboard.

### Ghost text and terminal controls

Ghost text uses a finite (180ms) reveal and a (240ms) accepted-text highlight. These effects never edit the model or delay typing; Monaco owns acceptance, partial acceptance, and undo. HTML prose keeps ordinary text suggestions separate from markup snippets and the suggestion toolbar appears on hover. The agent has two views, Agente and Historial, with one shared conversation workflow.

The terminal retains a (10px) separator when its UI is mounted. Its drag, arrow-key and explicit reduce/grow controls adjust height within the available workbench; maximize/restore preserves the normal height. The editor reappears when a maximized terminal is hidden. Keep fit/layout work coalesced per display frame.

### Planetary identity and startup

The official mark is the supplied image of two dark planets meeting at a blue illuminated rim. Preserve the original composition and RGB pixels. `public/branding/nvcode-source.png` is the unchanged source; `nvcode-mark.png` derives only its alpha from the measured silhouettes and original light. Use this transparent mark in the toolbar, welcome screen, favicon and application icons. Never substitute a monogram or redraw it.

Startup occupies the renderer of the same Electron window on pure black. A real Canvas renderer composes fixed ambient planet silhouettes, each source-derived blue rim, atmosphere, and the authentic white-blue junction independently. Additive light intensity changes without changing body opacity or geometry. The reflected canvas copies the same rendered frame, then receives vertical inversion, compression, blur and a fading glass mask.

The authored five-second sequence starts with all illumination off: (0ms) off, (1250ms) on, (2500ms) off, (3750ms) on, (5000ms) on. Cosine interpolation controls each light layer; only atmospheric light expands slightly. Keep the final lit state for entry. If initialization needs longer, continue (2500ms) breathing loops from the lit state and settle fully illuminated before revealing. The minimum counts visible composited frames after texture decoding and the initial appearance, excluding hidden windows and long unrendered gaps. Internal IDE initialization runs concurrently. Optional AI discovery, extension contributions, highlighting and terminal resources do not gate editor readiness.

After both visual presentation and essential readiness, stabilize lighting while the workbench stays hidden. The same composited canvas then travels to the measured toolbar slot in (1000ms), preserving aspect ratio. Black and reflection dissolve during the flight. Flatten that same canvas once to a small static backing store in the toolbar. Resize retargets from the current rendered position and animation time; hiding the window pauses the flight. Reduced motion removes atmospheric expansion while preserving the explicitly requested breathing and shared-element journey. Startup bitmaps, frame callbacks, timers, observers and listeners are released on completion, failure or disposal. Essential loading failure stops motion and presents a retry action.

## Do's and Don'ts

### Do:

- **Do** build new surfaces from the semantic CSS tokens and their existing legacy aliases.
- **Do** keep code and terminal reading planes opaque while context panels carry the glass material.
- **Do** preserve visible keyboard focus, readable alternate themes, and reduced motion and transparency behavior.
- **Do** use shared outline SVG icons with accessible names on their containing controls.
- **Do** let long content wrap, truncate, or scroll within the panel instead of imposing a fixed result row height.
- **Do** retain native Electron shortcuts and window behavior behind the integrated header controls.

### Don't:

- **Don't** introduce a competing hardcoded interface palette in a component.
- **Don't** spread the startup reflection and light effects to ordinary rows or controls.
- **Don't** add perpetual decorative motion or hover movement to the working surfaces.
- **Don't** use accent or semantic colors to imply project state, diagnostics, connectivity, or outcomes that the application has not reported.
- **Don't** replace compact control typography with display styling or use monospace for ordinary operating controls.
