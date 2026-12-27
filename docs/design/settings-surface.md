# Settings surface

The native Android/iOS alignment is documented in [Mobile desktop design alignment](mobile-surfaces.md).

Camellia's settings use the design language of the user's DeepSeek Harness screenshots: a continuous neutral surface, an unfilled navigation rail with soft selected rows, generous setting spacing, outlined cards and three icon-over-label appearance choices. The desktop settings window is a frameless rounded panel over a dimmed workbench, with a custom close button; see [window-chrome.md](window-chrome.md) for its window lifecycle and validation.

The public repository includes both the Electron desktop shell (`apps/desktop`) and the shared settings UI. Inspected revision: `ce7073d51254c26cd63b22a60835b8f948deb447` (2026-10-31).

Reference sources (MIT):

- https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/ui-settings-general/src/client/SettingsRoot.module.css
- https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/ui-theme/src/client/AppearanceRow.module.css
- https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/ui-settings-models/src/client/ModelsSection.module.css

This is an adaptation to Camellia's existing HTML and shared theme tokens, not an import of DeepSeek's React components. It preserves the current topic groups, account controls and autosave behavior. `settings-surface.css` owns the final settings-only material and layout rules. Appearance buttons use the existing theme select and save path; selected state is synchronized when preferences load. Narrow windows keep the existing icon rail; all new controls retain keyboard focus indicators and translated labels.

## Shared visual language

Every category uses one settings-only material system, defined on `body` in `settings-surface.css`: `--settings-accent`, `--settings-accent-strong`, `--settings-accent-soft`, `--settings-accent-ink`, `--settings-surface`, `--settings-surface-soft`, `--settings-control-fill`, `--settings-card-stroke`, `--settings-card-radius` and `--settings-control-radius`.

Pages keep their information layout and density, but not their own accent or surface palette. Selected tabs, checkboxes, switches, calendars, archive bulk actions, progress meters and primary buttons share the blue accent; cards, dialogs, tables and panels share the same neutral surface, 16px card radius and 10px control radius. Semantic colors remain semantic: success is green, warnings are amber, errors are red, and subscription quota meters keep their green/amber/red levels. Usage keeps a second teal color only to distinguish subscription records from API records in a chart legend.

Subscription totals, API routes, search/fetch and network diagnostics are topics, not visual sub-brands. Their page-specific variables must alias the shared tokens rather than introduce another blue. `settings-accent` is intentionally defined once; page styles should not redeclare it.

Validation: `tests/settings-page-smoke.py`, `tests/api-settings-ui.py`, `tests/settings-language-ui.py` and `tests/engine-settings-ui.py` passed. Appearance choices were checked against saved preference payloads and selected state; screenshots cover English/Chinese, light/dark, and widths 320, 390, 850 and 1180. API tests additionally exercise real settings persistence, provider import, model verification, chart interactions and responsive layouts through 1840px. Local preview images are generated under `dist/engine-settings-qa/settings-*.png`.

Divider spacing is owned by `settings-groups.css`: topic groups have 20px of space above and below their contents; edge rows shed duplicate padding, including inside section wrappers and around hidden status elements. Structural groups around nested topic lists add no extra space. Setting descriptions use a 4px title gap with no trailing paragraph margin. Space cleanup and connectivity testing use the same text-and-action row as other controls, so their buttons are centered against the complete title and description. The old storage-heading margin and conflicting surface overrides were removed.

Topic order follows the task, not the control type. General runs from display preferences through conversation handoff, quota refresh, workspace tools, shared resources and background behavior to the version row. Subscription quick jumps follow the engine-section order, and each engine section starts below the same rule. Keyboard shortcuts split app actions from zoom controls. Model Settings keeps only quick-switch defaults and model sessions; subscription visibility sits with Subscription accounts, API key routing with API access, web search and fetch with Network, computer use with Third-party integrations, and global review defaults in the Review panel. The category rail follows the same logic: accounts and usage, General and shortcuts, Engine and Model Settings, Network and Mobile access, then Data & backups and Archived.

Spacing QA on 2026-10-31 inspected six pages across Chinese/English, light/dark, and widths 320, 390, 700, 900 and 1180 (120 layouts, no page errors or horizontal overflow). Data and Network groups measured 20px at both content edges. Previews and measurements are in `dist/ui-preview/settings-spacing/`. Existing settings-page, data-migration, web-tools and engine-settings UI checks passed after the change.

## One style per control family

Controls that do the same job keep one style across every page. A new page must reuse the existing family rule instead of re-declaring padding, font size, radius or hover color. The settings UI renders each family from the same base rule, so a screenshot of two equivalents should measure identically.

Families and their owners:

- Text actions (blue inline actions such as `Refresh prices`, `View all details`, the API rail `Refresh` and provider `Manage keys`): 12px type, 30px inline box, 1px by 6px padding, 6px radius and a filled `--dsw-alias-interactive-bg-hover` pill on hover. Declared once in `api-settings.css` for all four selectors. Narrow containers raise them to a 44px touch target with a `body`-qualified rule so the page-scoped selectors in other stylesheets cannot outrank it.
- Segmented pickers (archived date filters, usage source tabs, usage metric tabs): reserved for local in-page `role="group"` filters and metric switches. They use a 3px-padded `--settings-surface-soft` track with no outer border, 10px track radius, 2px gap, and 28px buttons with 9px horizontal padding, 7px radius and 12px type. The selected segment uses `--settings-surface` with a 1px inset stroke.
- Inline row buttons (`Validate`/`Usage`/`Reset`, route rotation, model chips and model-table rows, archived row and bulk actions): 28px tall, 3px by 8px padding and 12px type.
- Icon buttons (the two shared-router copy buttons): one 24px square, 13px glyph and 12px font, including the one nested inside `.api-field`; the container's smaller type must not leak into the button.
- Underlined tabs (account shortcuts, API tabs, engine tabs): every top-level page `role="tablist"` view switcher shares one rule in `settings-surface.css` — 14px control type, 38px desktop height (44px narrow touch floor), borderless buttons with a 2px accent bottom border over a full-width 1px bottom rule, no hover fill, roving tabindex keyboard navigation, and optional 20px pill count badges (12px tabular numerals, hidden at zero, accent-tinted when selected).

The audit that produced this section measured every visible button on all thirteen settings pages and grouped them by computed padding, font size, radius, height and hover background. Any two instances of one family that fall into different groups are a regression. `tests/settings-page-smoke.py` compares the archived and usage segmented pickers as one family and the subscription, API and engine underlined tablists (including their active/inactive count badges) as another, `tests/subscription-usage-ui.py` compares the prices and view-all text actions with the provider rail action, and `tests/api-settings-ui.py` keeps the provider `Manage keys` and copy button sizes pinned at their touch-target floors.
