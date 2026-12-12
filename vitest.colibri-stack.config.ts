import { defineConfig } from 'vitest/config'

// The local-only run of the Colibri connector against a real AT Protocol stack
// on this machine. It needs that stack running, which CI does not have.
// Usage: COLIBRI_STACK_NET=/path/to/net.json COLIBRI_STACK_LEXICON_PASSWORD=... npm run colibri:stack
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    // No recursive delete outside the temp folder or this checkout (vitest.delete-guard.ts).
    setupFiles: ['./vitest.delete-guard.ts'],
    include: ['lib/door/__tests__/*.stack.test.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
})
