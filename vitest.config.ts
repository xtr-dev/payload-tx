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
    // vitest 5 clears every mock's recorded calls before each test by default. Tests in
    // this suite assert on calls recorded by an earlier test or hook (tests/afterCommit.spec.ts,
    // "runs none of it later either"), so the calls have to survive between tests.
    clearMocks: false,
    environment: 'node',
    globalSetup: ['./tests/helpers/globalSetup.ts'],
    hookTimeout: 60_000,
    include: ['tests/**/*.spec.ts'],
    testTimeout: 30_000,
  },
})
