import path from 'path'
import { fileURLToPath } from 'url'
import { defineConfig } from 'vitest/config'

const dirname = path.dirname(fileURLToPath(import.meta.url))

// DATABASE_ADAPTER selects the database (sqlite by default; `pnpm test:postgres` and
// `pnpm test:mongo` set it). The global setup prepares that database for the run and
// cleans up after it; see src/testing/globalSetup.ts.
export default defineConfig({
  // Keep the cache inside this package. A bare `vitest` otherwise walks up to a
  // workspace-level config and tries to write node_modules/.vite-temp there.
  cacheDir: path.resolve(dirname, 'node_modules/.vite'),
  test: {
    environment: 'node',
    globalSetup: ['./tests/helpers/globalSetup.ts'],
    hookTimeout: 60_000,
    include: ['tests/**/*.spec.ts'],
    testTimeout: 30_000,
  },
})
