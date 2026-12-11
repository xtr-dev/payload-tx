import type { CollectionAfterChangeHook, CollectionConfig, Payload } from 'payload'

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

export interface TestPayloadOptions extends Omit<TestDatabaseAdapterArgs, 'name'> {
  /** Distinguishes the databases of the instances one test file starts. */
  name: string
}

/**
 * Starts a Payload instance of its own on an empty database. `BasePayload` is initialised
 * directly because `getPayload` caches one instance per process, while test files here
 * start several (with and without transactions).
 */
export const startPayload = async ({ name, ...database }: TestPayloadOptions): Promise<Payload> => {
  const config = buildConfig({
    collections: [
      hookedCollection({ slug: 'posts', fields: [{ name: 'title', type: 'text' }] }),
      hookedCollection({
        slug: 'articles',
        fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }],
      }),
      tasks,
      renamed,
    ],
    db: testDatabaseAdapter({ name, ...database }),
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
