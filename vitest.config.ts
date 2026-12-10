import { defineConfig } from 'vitest/config';

// Workspace code resolves appfolio-sdk to its TypeScript source (the `appfolio-sdk-source` export condition),
// so tests never depend on a stale build.
const conditions = ['appfolio-sdk-source'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: conditions } },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'examples/scripts/test/**/*.test.ts', 'scripts/test/**/*.test.ts'],
    passWithNoTests: false,
    server: { deps: { inline: [/appfolio-sdk/] } },
  },
});
