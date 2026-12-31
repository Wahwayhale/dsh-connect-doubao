import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

// Scope the suite to this plugin's own tests. Without an explicit include,
// vitest walks the whole tree and picks up the locally cloned marketplace
// repo (awesome-dsh-plugin/, gitignored) whose node:test scripts and missing
// js-yaml dependency are not ours to run — they failed the release gate.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Several suites start real hosts, child processes or multi-MiB image
    // round trips. Avoid running one such fork per logical CPU on big machines.
    maxWorkers: Math.min(5, availableParallelism()),
    // Isolate account data, profile discovery, CLI paths and output directories.
    setupFiles: ['tests/setup-env.ts'],
    // Vitest's 5s default is too tight for the HTTP round-trip tests: a real
    // localhost server, an SSE stream and a stubbed upstream are involved, and
    // the slowest case measures 3.2-5.3s on this machine alone. On a slower
    // one the default turns a healthy test into a flaky failure, which is the
    // worst kind — it trains people to re-run instead of read the output.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    exclude: ['**/node_modules/**', '**/lib/**', 'awesome-dsh-plugin/**', '.pr/**'],
  },
})
