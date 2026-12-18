# Documentation — where to author it

There are **two** documentation domains. Putting a change in the wrong place means it
silently never reaches the live site. Read this before editing any docs.

## 1. CopilotKit product docs → `showcase/shell-docs/`

All CopilotKit documentation is authored in **`showcase/shell-docs/src/content/`**, which
builds and serves **docs.copilotkit.ai**:

| Content type                   | Location                                               |
| ------------------------------ | ------------------------------------------------------ |
| Guide / how-to / concept pages | `showcase/shell-docs/src/content/docs/`                |
| API reference                  | `showcase/shell-docs/src/content/reference/`           |
| Reusable snippets (shared MDX) | `showcase/shell-docs/src/content/snippets/`            |
| Framework overview pages       | `showcase/shell-docs/src/content/framework-overviews/` |

When you add a **guide page** under `showcase/shell-docs/src/content/docs/`, also update
that section's `meta.json` so it appears in navigation.

When the page is customer-facing Intelligence docs, follow
`skills/intelligence-vocabulary/SKILL.md` before writing. One concept gets one
approved name. Do not rename code identifiers, route slugs, env vars, or API
fields to match that list.

### Hybrid docs architecture

Framework docs are in a hybrid state while showcase coverage is being completed. The
framework's `docs_mode` controls how shell-docs resolves routes, sidebars, snippets, and
search content. The source of truth for showcase integrations is
`showcase/integrations/<slug>/manifest.yaml`; shell-docs reads the generated registry via
`showcase/shell-docs/src/components/docs-mdx/data.ts`.

Use these human-facing terms when discussing modes:

| User-facing term | Code value             | Meaning                                                                                                                                          |
| ---------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Showcase-driven  | `docs_mode: generated` | Framework overview, supported features, demos, source snippets, and search data come from showcase registry/generated data plus shared/root MDX. |
| Authored         | `docs_mode: authored`  | The framework has its own MDX tree under `showcase/shell-docs/src/content/docs/integrations/<docsFolder>/` and its own `meta.json` sidebar.      |
| Hidden           | `docs_mode: hidden`    | The framework is excluded from docs routes and framework switchers until it is ready to be shown.                                                |

Content resolution differs by mode:

- **Authored frameworks** load the framework-owned MDX tree first, then fall back to
  shared/root pages for intentionally shared content.
- **Showcase-driven frameworks (`docs_mode: generated`)** resolve a page in this order: the
  frontend's own page first (for example a Vue page under the `vue` folder wins over a new
  `integrations/<docsFolder>/` copy of the same feature), then framework-specific overrides
  under `integrations/<docsFolder>/`, then shared/root MDX (`index.react` for React, then
  `index.shared` for any frontend).
- **Hidden frameworks (`docs_mode: hidden`)** should not receive user-facing docs edits until
  the framework is ready to become authored or showcase-driven.

Framework slugs do not always match docs folder names. Check `getDocsFolder()` in
`showcase/shell-docs/src/components/docs-mdx/data.ts` before creating or moving framework-owned pages.

### How humans and agents should work

Before editing framework docs, check the framework's `docs_mode`.

- For **showcase-driven frameworks (`docs_mode: generated`)**, update the showcase inputs:
  integration manifests, demos, feature coverage, source regions, generated registry inputs,
  shared/root MDX, and sparse framework overrides. The framework's landing page is the
  exception: it is authored in
  `showcase/shell-docs/src/content/docs/integrations/<docsFolder>/index.mdx`
  (`<FrameworkOverview>`), so edit it by hand.
- For **authored frameworks (`docs_mode: authored`)**, update the framework MDX tree under
  `showcase/shell-docs/src/content/docs/integrations/<docsFolder>/` and its `meta.json`.
- For **reference docs**, edit `showcase/shell-docs/src/content/reference/`. The v2
  reference navigation is generated from frontmatter, not `meta.json`.
- For **snippets**, edit `showcase/shell-docs/src/content/snippets/`; snippets feed both
  shared/root pages and framework-specific pages.
- When adding, renaming, or removing an Inspector pane, follow
  `skills/inspector-docs/SKILL.md` so the matching docs Callout stays in sync.
- When an Intelligence feature ships or Intelligence docs are added, renamed, or
  removed, follow `skills/intelligence-docs/SKILL.md` so `/intelligence/overview`
  stays in sync.
- Inspector UI, chrome, and overlay work uses
  `skills/inspector-workbench/SKILL.md`. Start the standalone lab and take
  screenshots. Do not use a showcase app as the default host.
- To **flip a framework to showcase-driven docs**, complete showcase coverage first, then
  change `docs_mode`, regenerate shell-docs data, and verify routes, sidebar entries, search
  results, snippets, and framework switching.

**API reference is different.** The reference root is React's v2 tree (`reference/components/`,
`reference/hooks/`), served under `/reference/v2`. The other SDK folders — `reference/core/`,
`reference/channels/`, `reference/angular/`, `reference/react-native/`, `reference/vue/` — have
their own sidebars and URLs (for example `/reference/vue/`) and do not appear in the React v2
sidebar. Navigation is generated automatically by walking the tree and reading each page's
`title`/`description` frontmatter (see `showcase/shell-docs/src/lib/live-nav.ts`), with **no
`meta.json`** for the React v2 pages. To add a React v2 reference page, drop an `.mdx` file
with frontmatter into the right subdirectory; it appears in nav on its own. The exception is
`reference/channels/sdk/`, which has a `meta.json` (`{"title": "Provider SDKs"}`); the legacy
`reference/v1/` tree uses `meta.json` throughout, so a new page under `reference/v1/` only
appears in the sidebar once its name is added to that folder's `meta.json` page list. For the
full new-hook checklist see [Hook Development](hooks.md).

**The top-level `docs/` path is only a symlink to `showcase/shell-docs/`.**
It exists for `cd docs` muscle memory, not as a separate docs app. The old
`docs/content/docs/` tree and retired Next app no longer publish anything. Historical
content remains recoverable from the archive refs: `archive/docs-save-do-not-prune` and
`archive/docs-retired-2026-06-17`.

## Quick decision

- Changing a CopilotKit guide, reference, snippet, or framework page? → `showcase/shell-docs/src/content/`
- Changing AG-UI protocol docs? → upstream `ag-ui-protocol/ag-ui`
- Tempted to recreate `docs/content/docs/`? → stop, it's retired; use `showcase/shell-docs/`
