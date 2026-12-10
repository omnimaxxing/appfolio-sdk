# appfolio-sdk

Workspace for `appfolio-sdk`, a typed, AI-legible TypeScript SDK for the AppFolio Property Manager Database API v0.

> **Unofficial.** Not affiliated with, endorsed by, or supported by AppFolio, Inc. "AppFolio" is their trademark. You
> need your own AppFolio API credentials; this package contains no AppFolio documentation, and its descriptions are
> written independently from the API's structure and observed behavior.

| Path | What |
|---|---|
| `packages/appfolio` | The SDK (`appfolio-sdk`). Zero runtime dependencies. |
| `packages/codegen` | Private code generator: spec + overlays → types, resources, docs. |
| `spec/` | AppFolio spec snapshots, our overlays, and the built spec. |
| `examples/` | Next.js example app and small runnable scripts. |

## Commands

| Command | Does |
|---|---|
| `pnpm gen` | Apply overlays and regenerate code and docs |
| `pnpm typecheck` / `pnpm lint` / `pnpm test` / `pnpm test:types` | Checks |
| `pnpm spec:diff <old> <new>` | Report changes between two spec snapshots |
| `pnpm test:live` | Read-only live probes (needs `.env.local`) |

Requires Node ≥ 22.18 for development (scripts run through Node's built-in TypeScript type stripping) and pnpm 10.
