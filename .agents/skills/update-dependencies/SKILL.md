---
name: update-dependencies
description: Audits and upgrades dependencies, Effect core, @effect/ui* pkg.pr.new snapshots, @effect/tsgo, tsrs, oxlint, oxfmt, vite-plus, vitest, knip, pnpm, and GitHub Actions in this repository to their latest compatible versions while preserving strict typecheck, lint, bundle isolation, and SSR/hydration guarantees. Activate when asked to update dependencies, bump toolchain packages, refresh @effect/ui, or check for outdated packages.
---

# Update Dependencies

Follow this runbook whenever upgrading dependencies or toolchain packages in `effect-ui-ssr-lazy-routes`.

## 1. Audit Current vs. Latest Versions

Run the zero-dependency audit script first:

```bash
node .agents/skills/update-dependencies/scripts/check-latest.mjs
```

The script inspects `package.json`, `pnpm-workspace.yaml`, and `.github/workflows/ci.yml` against:

- The npm registry (latest stable `dist-tags.latest` and publish dates, ignoring betas unless a package only publishes betas like `tsrs`)
- `Effect-TS/ui` `main` commits + `pkg.pr.new` `HEAD` checks to find the newest commit SHA where **all three** tarballs (`@effect/ui`, `@effect/ui-kit`, `@effect/ui-devtools`) return HTTP `200`
- GitHub Releases for every action pinned in `.github/workflows/ci.yml`

## 2. Compatibility Matrix & Pinning Rules

Apply these repo-specific constraints before editing manifests:

1. **Effect core (`effect`, `@effect/platform-node`, `@effect/vitest`):**
   - Pin all three to the exact same stable version.
   - Verify it satisfies `node_modules/@effect/ui/package.json`'s `peerDependencies.effect`.

2. **`@effect/ui` family (`@effect/ui`, `@effect/ui-kit`, `@effect/ui-devtools`):**
   - Pin all three to the **exact same** `Effect-TS/ui` commit SHA whose all-3 `pkg.pr.new` tarballs return HTTP `200`.

3. **`@effect/tsgo`, `oxlint`, `@oxlint/plugins`, and `tsrs`:**
   - `@effect/tsgo` enforces strict allowlists of supported `oxlint` and `tsrs` versions at runtime inside `effect-tsgo vp lint`.
   - Always test `tsrs` and `oxlint` bumps with **both** `pnpm typecheck` (`effect-tsgo tsrs --noEmit`) **and** `pnpm lint` (`effect-tsgo vp lint`). If `effect-tsgo vp` rejects a newer `oxlint` or `tsrs` version, hold at the highest version supported by the installed `@effect/tsgo` and document the exact error.
   - Keep `@oxlint/plugins` overridden to the exact same version as `oxlint` (otherwise `vite-plus` pins an older `@oxlint/plugins`).
   - Whenever `@effect/tsgo` itself upgrades, compare `node_modules/@effect/tsgo/schema.json` diagnostic keys against `tsconfig.plugins.json` (`scripts/lib/effect-diagnostics.mjs` derives `effecttsgo/*` rules from both).

4. **`vite-plus` and `"vite@*"` override:**
   - Keep `"vite@*"` mapped to `npm:@voidzero-dev/vite-plus-core@<latest>`.
   - **Never** replace `@voidzero-dev/vite-plus-core` with vanilla `vite` even if vanilla `vite` has a newer release — `vite-plus` requires `@voidzero-dev/vite-plus-core` for Vite+ runtime features.

5. **`vitest` and `@vitest/*` overrides:**
   - Prefer the latest stable `vitest` (skip `beta` tags).
   - Align `vitest@*` and all transitive `@vitest/*` sub-packages (`@vitest/browser`, `@vitest/browser-preview`, `@vitest/mocker`, `@vitest/pretty-format`, `@vitest/snapshot`, `@vitest/spy`, `@vitest/ui`, `@vitest/utils`) to that exact version to eliminate peer-dependency warnings.

6. **`oxfmt`:**
   - Upgrade `oxfmt` in `pnpm-workspace.yaml` `overrides` independently of `oxlint`.
   - Always run `pnpm format` after bumping `oxfmt` so formatting matches the new release.

7. **`pnpm-workspace.yaml` `minimumReleaseAgeExclude`:**
   - pnpm 12 enforces a 24-hour `minimumReleaseAge` supply-chain policy by default.
   - For any newly published package (< 24 hours old), add it **and every cross-platform optional binding** (e.g. `@oxfmt/binding-*`, `@oxlint/binding-*`, `@tsrs/*`, `@effect/tsgo-*`) as explicit `name@version` entries — pnpm rejects wildcard name patterns combined with `@version` unions (`ERR_PNPM_INVALID_MINIMUM_RELEASE_AGE_EXCLUDE`).
   - Prune entries whose publish timestamp is older than 24 hours so `minimumReleaseAgeExclude` stays minimal.
   - If rolling back a newly published override, restore `pnpm-lock.yaml` (`git checkout -- pnpm-lock.yaml`) before re-running `pnpm install` so pnpm does not reject the stale lockfile entry first.

8. **`everystate`:**
   - Pin an exact version in `package.json` `devDependencies` (never `^` or `~`) because `everystate` is pre-`1.0` with rapid releases and newly published tarballs (< 24 hours old) require an explicit `everystate@<version>` entry in `pnpm-workspace.yaml` `minimumReleaseAgeExclude`.
   - After bumping `everystate`, verify both `pnpm verify:everystate` (native CLI + `conform` checks) and `vp test run test/everystate-conform.test.ts` (WASM `check()` + `conform()`) pass cleanly, watching for any upstream TLA+/SANY parser or JSON-schema changes.

## 3. Upgrade & Adaptation Procedure

1. Update `package.json`, `pnpm-workspace.yaml`, and `.github/workflows/ci.yml` according to the audit and compatibility matrix.
2. Regenerate the lockfile and verify clean resolution:
   ```bash
   pnpm install
   pnpm install --frozen-lockfile
   ```
   Confirm zero peer-dependency warnings and `Lockfile passes supply-chain policies`.
3. Inspect upstream `Effect-TS/ui` commits between the old and new SHA for breaking changes (e.g. stricter ARIA attribute types, Dialog/AlertDialog portal tag changes, ToastProvider, Router, lazy child hydration behavior, or `scripts/verify-bundles.ts` marker strings).
4. Adapt affected app code, UI wrappers, `scripts/verify-bundles.ts`, or tests cleanly — zero `any`, unsafe casts, `!`, or lint/type suppressions without rationale.
5. Run `pnpm format` to apply any `oxfmt` formatting updates.

## 4. Verification

Run the quick checks before committing:

```bash
node .agents/skills/update-dependencies/scripts/check-latest.mjs
pnpm install --frozen-lockfile
pnpm format && pnpm lint && pnpm typecheck
```

Then push. CI runs the full `pnpm check` on the pull request: `format:check`, `lint`, `typecheck`, `build:client`, `build:server`, `verify:bundles`, `test`, `verify:everystate`, `smoke`, and `knip`. The update is done when CI is green; when one part is red, repeat only that part locally.

Review `git diff --stat` and include a complete **Before -> After** version table in your report or PR description, explicitly noting any held-back packages and the exact technical reason.
