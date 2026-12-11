import type {
  CollectionAfterChangeHook,
  CollectionConfig,
  DatabaseAdapterObj,
  Payload,
} from 'payload'

import { readFileSync } from 'fs'
import path from 'path'
import { BasePayload, buildConfig } from 'payload'

import type { TestDatabaseAdapterArgs } from '../../src/testing/index.js'

import { testDatabaseAdapter } from '../../src/testing/index.js'

/**
 * What the `afterChange` hooks of the test collections do. A test assigns the behaviour
 * it needs and `resetHooks` clears it, so one Payload instance serves a whole test file.
 * `first` runs before `second`, which lets a test register work in one hook and fail the
 * operation in a later one.
 */
export const hooks: {
  first?: CollectionAfterChangeHook
  second?: CollectionAfterChangeHook
} = {}

export const resetHooks = (): void => {
  hooks.first = undefined
  hooks.second = undefined
}

const hookedCollection = (collection: CollectionConfig): CollectionConfig => ({
  ...collection,
  hooks: {
    afterChange: [
      async (args) => (await hooks.first?.(args)) ?? args.doc,
      async (args) => (await hooks.second?.(args)) ?? args.doc,
    ],
  },
})

/** A collection with one field of every kind `claimUpdate` accepts, and some it refuses. */
const tasks: CollectionConfig = {
  slug: 'tasks',
  fields: [
    {
      name: 'status',
      type: 'select',
      defaultValue: 'pending',
      options: ['pending', 'running', 'done'],
    },
    { name: 'attempts', type: 'number' },
    { name: 'locked', type: 'checkbox' },
    { name: 'firedAt', type: 'date' },
    { name: 'owner', type: 'text' },
    { name: 'note', type: 'text' },
    // Unique, so that a second document with the same key is refused by the database.
    { name: 'key', type: 'text', unique: true },
    { name: 'title', type: 'text', localized: true },
    { name: 'labels', type: 'text', hasMany: true },
    { name: 'details', type: 'group', fields: [{ name: 'count', type: 'number' }] },
    { name: 'post', type: 'relationship', relationTo: 'posts' },
  ],
}

/** A collection whose table has another name than its slug suggests. */
const renamed: CollectionConfig = {
  slug: 'renamed-things',
  dbName: 'custom_things',
  fields: [{ name: 'state', type: 'text' }],
  timestamps: false,
}

/** A collection whose ids are text the application chooses, such as an email address. */
const customs: CollectionConfig = {
  slug: 'customs',
  fields: [
    { name: 'id', type: 'text' },
    { name: 'state', type: 'text' },
  ],
}

/**
 * A collection with drafts. Payload reads and updates such a document through its latest
 * version, which a statement on the collection's own table does not change.
 */
const drafted: CollectionConfig = {
  slug: 'drafted',
  fields: [
    { name: 'state', type: 'text' },
    { name: 'note', type: 'text' },
  ],
  versions: { drafts: true },
}

/** A collection that keeps versions as history only: without drafts, and so without `_status`. */
const versioned: CollectionConfig = {
  slug: 'versioned',
  fields: [
    { name: 'state', type: 'text' },
    { name: 'note', type: 'text' },
  ],
  versions: true,
}

export interface TestPayloadOptions extends Omit<TestDatabaseAdapterArgs, 'name'> {
  /**
   * A database adapter to use instead of the one `testDatabaseAdapter` builds, for a
   * server the test run's own setup does not cover.
   */
  db?: DatabaseAdapterObj
  /** Distinguishes the databases of the instances one test file starts. */
  name: string
}

/**
 * Starts a Payload instance of its own on an empty database. `BasePayload` is initialised
 * directly because `getPayload` caches one instance per process, while test files here
 * start several (with and without transactions).
 */
export const startPayload = async ({
  name,
  db,
  ...database
}: TestPayloadOptions): Promise<Payload> => {
  const config = buildConfig({
    collections: [
      hookedCollection({ slug: 'posts', fields: [{ name: 'title', type: 'text' }] }),
      hookedCollection({
        slug: 'articles',
        fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }],
      }),
      tasks,
      renamed,
      customs,
      drafted,
      versioned,
    ],
    db: db ?? testDatabaseAdapter({ name, ...database }),
    localization: { defaultLocale: 'en', locales: ['en', 'nl'] },
    secret: 'test-secret-key',
    // Payload otherwise spawns a detached `payload generate:types` process on every
    // init, which outlives the test run.
    typescript: { autoGenerate: false },
  })
  return await new BasePayload().init({ config })
}

/**
 * Closes the instance's database connections. Older supported Payload versions have no
 * `payload.destroy`, only the adapter's own `destroy`.
 */
export const stopPayload = async (payload: Payload | undefined): Promise<void> => {
  if (!payload) {
    return
  }
  const instance = payload as unknown as { destroy?: () => Promise<void> }
  if (typeof instance.destroy === 'function') {
    await instance.destroy()
    return
  }
  await payload.db.destroy?.()
}

/** The two ways every adapter is tested: with database transactions and without. */
export const transactionModes = [
  { label: 'with transactions', transactions: true },
  { label: 'without transactions', transactions: false },
] as const

/**
 * Whether the installed Payload reports a failed commit on the Drizzle adapters. Before
 * 3.95.0 those adapters swallowed the error of the `COMMIT` statement, so
 * `commitTransaction` resolved for a transaction the database had not committed.
 */
export const commitFailuresSurface = (): boolean => {
  const { version } = JSON.parse(
    readFileSync(path.resolve(process.cwd(), 'node_modules/payload/package.json'), 'utf8'),
  ) as { version: string }
  const [major, minor] = version.split('.').map(Number)
  return major > 3 || (major === 3 && minor >= 95)
}

/**
 * Runs a statement through the Drizzle adapter's own `execute` and returns its rows, in the
 * transaction with id `transactionID` when one is given. For checks on what is really in
 * the database, around the library under test.
 */
export const rawRows = async (
  payload: Payload,
  raw: string,
  transactionID?: number | string,
): Promise<Array<Record<string, unknown>>> => {
  const db = payload.db as unknown as {
    drizzle: unknown
    execute: (args: { db?: unknown; drizzle: unknown; raw: string }) => Promise<{
      rows: Array<Record<string, unknown>>
    }>
    sessions: Record<string, { db: unknown }>
  }
  const session = transactionID === undefined ? undefined : db.sessions[String(transactionID)].db
  return (await db.execute({ db: session, drizzle: db.drizzle, raw })).rows
}
