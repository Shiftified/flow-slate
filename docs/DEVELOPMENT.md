# FlowSlate development

One npm package owns `src/core`, `src/contracts`, `src/server`, and `src/web`; no workspaces or parallel state stores. `scripts/architecture.mjs` enforces those import boundaries during checks.

## Thai localization

Before changing Thai text, including during automated edits, consult the [Thai localization guide](THAI-STYLE-GUIDE.md). Preserve reviewed wording, check quoted labels against the target UI version and keep unresolved terminology choices out of unrelated changes.

## Commands

Use Node.js 22.12 or newer. Install the exact lock with `npm ci`, then install Chromium with `npx playwright install chromium`. `npm run verify` runs type/Biome/ownership checks, Node tests, production builds, the real ZIP extraction/staged-server check, and Playwright/axe browser journeys. A Linux pass does not establish Windows provisioning or real Microsoft access.

`npm run dev` serves Vite and the API on one loopback origin under `/_dev/`. Restart for server edits. `npm start` runs the built production server. `npm run package` builds the Windows ZIP without requiring end-user npm; `npm run package:check` extracts and starts it outside the checkout.

`npm run build:site` runs `scripts/build-site.mjs` to generate the static three-language GitHub Pages site from `site/` and `distribution/release.json` into `.cache/site`, separate from the Windows runtime ZIP.

`npm run compile:node` emits the shared Node modules for unit tests and the development server into `.cache/node`. `npm run verify` compiles them once. Standalone `npm test`, `npm run test:browser` and `npm run dev` compile before use. `npm run test:browser:run` requires an existing build and Node compilation.

## Documentation checks

Pull requests limited to the root README files and Markdown under `docs/` run link checks and a read-only Biome formatting check in the existing `verify` job. This path uses the Biome version in `package-lock.json` and skips the application build and browser setup.

To fix a formatting error locally after `npm ci`, run `npx biome format --write docs/THAI-STYLE-GUIDE.md` with the affected file path. Review the diff before committing.

## Inspect dependencies and browsing cost

`npm run maintenance:deps` uses the authenticated GitHub CLI to list open Dependabot PRs. An empty list stops the inspection. Add `-- <PR-number>` to inspect one Dependabot PR, including a closed or merged PR. The read-only report includes the current remote main SHA, each PR's base and head, changed files, checks and recent CI job steps. A successful job with a skipped `Validate application` step is not a full test pass. Inspect the actual diff, compatibility and official release information before deciding to merge. Recheck the base and head immediately before integration.

`npm run benchmark:browsing -- <baseline-commit>` compares the current browsing query against that Git revision. It alternates both implementations, checks complete result equality, and reports five measured runs after warmup. The generated inventories contain 250 or 5,000 flows with overlapping solution memberships. Results cover the pure search, sort and facet projection. They do not measure browser rendering, network requests or billed CI minutes. This optional local command is not part of CI.

## Distribution ownership

`runtime.json` pins official runtime versions. `Start FlowSlate.cmd` is the single root Windows entry point. `scripts/start.ps1` owns launcher lifecycle and exact CLI selection. Console and launcher messages use ASCII English; browser language is selected independently. `scripts/ensure-tools.ps1` owns first-run download and installation; completed pinned versions require no update request at startup. Setup text lives in `scripts/launcher-messages.json`; Node startup failures live in `src/server/startup.ts`.

`distribution/runtime-files.json` is the allowlist for the end-user Windows ZIP. `scripts/package.mjs` owns version/archive/manifest/notices generation; `scripts/package-check.mjs` checks the actual archive and its standalone server. `scripts/notices.mjs` collects installed, locked production licenses. Review every newly allowlisted path.

The Windows distribution workflow runs manually via `workflow_dispatch` or on `v*` tag pushes. Its Windows job runs `scripts/windows-check.ps1` on a ZIP in a spaced Unicode path, downloads real official runtimes, exercises the real PowerShell CLI wrapper, and starts the installed app. Normal PRs keep the single Linux CI job. Tag publication additionally requires a public repository, a matching `v<version>` tag, and a `release` channel declaration in `distribution/release.json`.

## Useful evidence

Keep one strongest test owner per observable contract. The ZIP check owns package inclusion, hashes, placeholder configuration and standalone startup; browser tests own editing transactions and accessibility; Windows checks own Windows runtime/CLI execution. Extend these boundaries rather than adding source-spelling tests. Record failed/skipped/unrun observations separately. Real tenant sign-in, access policy and explicitly approved remote-flow writes remain separate from mocked transports.
