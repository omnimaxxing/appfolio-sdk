# Releasing

Pushing a version tag (`v1.2.3`) publishes `packages/appfolio` to npm as `appfolio-sdk`, through
`.github/workflows/release.yml`. There's no npm token anywhere: npm trusts that workflow in this repository
(trusted publishing), and each release gets a provenance attestation linking it to the commit it was built from.

## One-time setup

On npmjs.com: **appfolio-sdk → Settings → Trusted Publisher → GitHub Actions**, with organization or user
`omnimaxxing`, repository `appfolio-sdk` and workflow filename `release.yml` (no environment). The filename must match
exactly: an entry for `release.yaml` makes the publish step fail with a 404. `npm trust list appfolio-sdk` shows the
entry.

Optional, once a tagged release has worked: under **Settings → Publishing access**, choose "Require two-factor
authentication and disallow tokens". Trusted publishing keeps working; leaked tokens can't publish.

## Each release

Work in a clone of this repository with `appfolio-sdk-private` checked out next to it.

1. **Make the change.** If the spec, overlays or descriptions changed, run `pnpm gen`, then
   `pnpm descriptions:lint` and `pnpm descriptions:check`. These need AppFolio's private spec, so CI can't run them:
   they are the release's only check that no AppFolio documentation text ships.
2. **Run the checks:** `pnpm typecheck && pnpm lint && pnpm test && pnpm test:types && pnpm docs:check &&
   pnpm check:dist`.
3. **Bump the version** in both `packages/appfolio/package.json` and `packages/appfolio/src/core/version.ts` (a test
   fails if they differ). Follow semver: a breaking change to a method, type or default is a minor bump while we're
   on 0.x.
4. **Add a CHANGELOG entry** in `packages/appfolio/CHANGELOG.md` under `## <version> (<date>)`.
5. **Commit, tag and push:**
   ```sh
   git commit -am "release 0.1.1"
   git tag v0.1.1
   git push && git push origin v0.1.1
   ```
6. **Watch the Release workflow** (Actions tab, or `gh run watch`). It refuses a tag that doesn't match
   `package.json`, and a version already on npm, then runs the checks and publishes.

To rehearse without publishing: **Actions → Release → Run workflow**. A manual run runs every check, then builds
and packs the package without publishing it.

## After a release

- `npm view appfolio-sdk version` shows the new version within a few minutes (npm processes new versions first).
- A bad release can't be replaced: publish a fixed version, then `npm deprecate appfolio-sdk@<bad> "<why>"`.
  Unpublishing is only possible within 72 hours and breaks anyone who installed it.
