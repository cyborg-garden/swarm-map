import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    // A scratch home directory for every test file (vitest.setup.ts), and a
    // check after the run that the real one gained no agent folder.
    // vitest.delete-guard.ts first: no recursive delete outside the temp
    // folder or this checkout, whatever lib/ does (the 11 Dec 2026 wipe).
    setupFiles: ['./vitest.delete-guard.ts', './vitest.setup.ts'],
    globalSetup: ['./vitest.global-setup.ts'],
    // Nested git worktrees (`.wt-<topic>/`) are full checkouts of this repo
    // living inside it. Vitest's default include globs scoop up their test
    // files, so a run on THIS branch reports other branches' failures as its
    // own (33 of them as of 2026-08-06, none from this tree) — which makes
    // every run dishonest and trains everyone to ignore red. Excluded, not
    // deleted: these are live worktrees someone is working in.
    // `*.real.test.ts` needs a real harness installed, which CI does not have.
    // It runs through `npm run conformance` (vitest.conformance.config.ts).
    // `*.docker.test.ts` needs a Docker daemon and the lab's images, which CI
    // does not have. It runs through `npm run conformance:docker`.
    // A desktop build (`desktop/`) traces the whole checkout, tests included,
    // into `.next/standalone`; those copies are build output, not this tree.
    // `*.stack.test.ts` needs a local AT Protocol stack running. It runs through
    // `npm run colibri:stack` (vitest.colibri-stack.config.ts).
    exclude: [...configDefaults.exclude, '**/.wt-*/**', '.next/**', 'desktop/build/**', 'desktop/dist/**', 'conformance/suites/*.real.test.ts', 'conformance/suites/*.docker.test.ts', 'lib/door/__tests__/*.stack.test.ts'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
})
