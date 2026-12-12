import { defineConfig } from 'vitest/config'

// The local-only conformance run, against a real harness install.
// Usage: SWARMLAB_PI_BIN=/path/to/pi npm run conformance
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    // No recursive delete outside the temp folder or this checkout (vitest.delete-guard.ts).
    setupFiles: ['./vitest.delete-guard.ts'],
    include: ['conformance/suites/*.real.test.ts'],
    fileParallelism: false,
  },
})
