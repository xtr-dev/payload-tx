// Vitest wants a file with a default export; the setup itself is the one the library
// ships for the packages that test with it, so every run of this suite exercises it.
export { globalSetup as default } from '../../src/testing/index.js'
