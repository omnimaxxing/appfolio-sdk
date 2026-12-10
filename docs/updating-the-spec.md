# Updating the AppFolio spec

AppFolio changes the Database API often (see the changelog). Refreshing the SDK is a manual, reviewable process.

**AppFolio's spec is login-gated and never goes in this public repo.** It lives in the private companion repo
`appfolio-sdk-private`, checked out next to this one (or point `APPFOLIO_SPEC_DIR` at its `spec/` folder). Below,
`<private>` means that folder. Without it you can still build and test the SDK (generated output is committed);
you can't regenerate it.

## 1. Download

The spec endpoint needs a logged-in **Developer Space** browser session; OAuth API credentials can't fetch it.

1. Log in to AppFolio Developer Space.
2. Download the Database API OpenAPI spec (`https://developer.appfolio.com/api/api_docs?api_type=database`) and the Database API changelog.
3. Save them **unchanged** as `<private>/snapshots/<YYYY-MM-DD>/openapi.json`, `changelog.md` (and `changelog.json` if you have it).

A Claude session with browser access can do steps 1–3.

## 2. Diff

```sh
pnpm spec:diff <previous-date> <new-date>
```

This writes `<private>/diffs/<previous>__<new>.md`. Read it top to bottom:

- **Operations added**: each needs a name in `10-naming.overlay.yaml` (the build fails until it has one), and probably required filters (`30`), pagination (`40`) and behavior (`50`) entries.
- **Operations removed / changed**: check that overlays and docs still make sense.
- **AppFolio changelog entries**: behavior changes that aren't visible in the schema (rate limiting, new 422s) belong in `packages/appfolio/docs/gotchas.md`.
- **Overlay breakage**: targets that no longer match. Fix or remove each one; never silence the check.
- **Build validation**: unnamed operations, collisions, bad required filters.

## 3. Switch and regenerate

```sh
echo <new-date> > <private>/CURRENT
pnpm gen
pnpm descriptions:lint      # new operations and fields need our own text in spec/descriptions/
pnpm descriptions:check     # nothing public may reuse AppFolio's wording
pnpm typecheck && pnpm lint && pnpm test && pnpm test:types
```

Review the regenerated code diff (`git diff packages/appfolio/src/generated`) for surprises: renamed fields, narrowed enums, removed methods.

## 4. Release

Bump the SDK version (SemVer, 0.x: spec additions → minor; breaking renames → minor with a migration note; fixes → patch). Add a plain-language `CHANGELOG.md` entry that summarizes the diff report and names the snapshot date.
