# Releasing

HoBo publishes two npm packages from `Hobo-Labs/HoBo`:

| Package | Source | Workflow | Tag |
|---|---|---|---|
| `@hobo-labs/cli` (bins `hobo`, `hobo-mcp`) | `packages/hobo` with every `@hobo/*` workspace package bundled | `.github/workflows/release-cli.yml` | `cli-v<version>` |
| `@hobo-labs/pwa` (static build of the Pages site) | `site/dist` | `.github/workflows/release-pwa.yml` | `pwa-v<version>` |

The `@hobo/*` npm scope belongs to someone else. Internal packages are never installed from the registry: `scripts/release/stage-npm-package.mts` copies them into the CLI tarball as `bundleDependencies`.

## Flow

1. Add a changeset to your PR (`pnpm exec changeset`).
2. On main, `release-pr.yml` opens or updates **chore(release): version packages**.
3. Merging that PR (via the merge queue) bumps the versions. `release-cli.yml` / `release-pwa.yml` then build on the `hobo` runner, pack, and smoke-test.
4. The `production` environment needs approval for `latest`. Then the `npm` environment publishes from a GitHub-hosted runner with `--provenance`, attests the tarball, and creates the GitHub Release.

Prereleases: run a release workflow by hand with `channel=next`. That publishes `<version>-next.<run>` under the `next` dist-tag.

## Auth

npm trusted publishing (OIDC) is configured per package with repo `Hobo-Labs/HoBo`, the workflow file above, and environment `npm`. `NPM_TOKEN` in the `npm` environment is only for the first publish, which creates the package. Once trusted publishing is configured, delete the token; the publish action then uses OIDC automatically.

## Pages

`pages.yml` builds `site/` and deploys it with GitHub Pages (source: GitHub Actions). The site is an installable PWA: `site/public/manifest.webmanifest` and `site/public/sw.js`. `pnpm site:deploy` (push to `gh-pages`) is kept only for emergencies.
