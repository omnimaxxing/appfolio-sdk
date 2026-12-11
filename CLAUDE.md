# CLAUDE.md

This repo builds `appfolio-sdk`, an unofficial, typed, AI-legible TypeScript SDK for the AppFolio Database API v0.

## Layout

- `packages/appfolio`: the SDK. Generated code in `src/generated/`, hand-written runtime in `src/core/`.
- `packages/codegen`: the generator (spec + overlays + our descriptions → types, resources, docs).
- `spec/overlays/`: our corrections and additions to AppFolio's spec, with evidence.
- `spec/descriptions/`: every description we publish, written by us. One YAML file per resource.
- `examples/`, `evals/`: example apps and the AI eval tasks and harness.

**AppFolio's spec is login-gated and lives in a private companion repo**, `appfolio-sdk-private`, checked out next to
this one (`../appfolio-sdk-private/spec`, or set `APPFOLIO_SPEC_DIR`). It holds the spec snapshots, the built spec,
spec diffs and live observations. Without it you can build, test and use everything here (generated output is
committed); you can't run `pnpm gen`, and spec-backed tests skip.

## Rules

- **No AppFolio documentation text in this repo or the npm package.** Endpoints, names, types, enums and formats are
  facts and stay; AppFolio's descriptions, summaries and examples never appear. Write descriptions in
  `spec/descriptions/` from the API's structure and our own observations, never by reading or paraphrasing
  AppFolio's. `pnpm descriptions:check` must report no hits before every commit.
- Never commit anything from the private companion (spec snapshots, built spec, observations, build notes).
- Commits are authored by Jake only: no Claude co-author trailer.
- Zero runtime dependencies in `packages/appfolio`. Ask before adding any.
- Never edit files under `src/generated/`. Change the overlays, the descriptions or the generator, then `pnpm gen`.
- Never modify the spec snapshots in the private repo.
- Never commit secrets or real AppFolio data. Never log tokens, secrets or sensitive fields.
- Never write to a production AppFolio database. `pnpm test:live:write` refuses unless `APPFOLIO_LIVE_WRITES=practice`.
- When the live API contradicts the spec, reality wins. Record it in `packages/appfolio/docs/gotchas.md` and as an
  overlay correction with evidence (a changelog date or `live <date>`).

## Commands

- `pnpm gen`: apply overlays, write the built spec (private), regenerate `packages/appfolio/src/generated/` and docs
- `pnpm typecheck` / `pnpm lint` / `pnpm test` / `pnpm test:types`
- `pnpm check:dist`: build, then import every export from plain Node and type-check a scratch consumer
- `pnpm docs:check`: type-check every ```ts block in the published docs (fixtures: `packages/codegen/docs-check/`)
- `pnpm descriptions:lint [resource]`: our description files match the real types, cover every field, and (with the
  private spec) don't reuse AppFolio's wording
- `pnpm descriptions:check [dir]`: scan the public tree (or a directory, such as an unpacked tarball) for AppFolio text
- `pnpm spec:diff <old> <new>`: report to the private repo's `spec/diffs/` (see `docs/updating-the-spec.md`)
- `pnpm test:live` (read-only; needs `.env.local`; writes observations to the private repo)
- Releasing: push a `vX.Y.Z` tag; `.github/workflows/release.yml` publishes to npm. Steps in `docs/releasing.md`.
- Before committing: `pnpm typecheck && pnpm lint && pnpm test && pnpm test:types && pnpm docs:check && pnpm check:dist
  && pnpm descriptions:check`, then (with the private spec) `pnpm gen && git diff --exit-code`
