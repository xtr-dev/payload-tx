import type { Payload, PayloadRequest, Where } from 'payload'

import type { SqlValue } from './sql.js'
import type { TransactionCarrier } from './transaction.js'

import { adapterInternals, isMongooseAdapter, sqlDialect } from './adapter.js'
import { executeSqlUpdate, sqlIdentifier, sqlIdLiteral, sqlLiteral, toSnakeCase } from './sql.js'
import { requirePayload } from './transaction.js'

/** A value `claimUpdate` can compare a field with or write to it. */
export type ClaimValue = boolean | Date | null | number | string

export interface ClaimUpdateArgs {
  /** Slug of the collection the document is in. */
  collection: string
  /**
   * Id of the document to change, as a number or as text whichever the collection uses:
   * `'42'` finds the document with id `42`, and `42` the one with text id `'42'`. An id
   * the collection cannot have (text that is no number, no UUID or no ObjectId where the
   * collection's ids are that) belongs to no document, so the result is `false`.
   */
  id: number | string
  /**
   * What the document must look like for the update to happen: every field named here
   * must currently equal the given value. `null` matches a field that is empty, which on
   * MongoDB includes a field that was never stored. Leave it empty to only require that
   * the document exists.
   */
  onlyIf?: Record<string, ClaimValue>
  /**
   * The request whose transaction the update joins. Without it, or when it has no open
   * transaction, the update is committed on its own.
   */
  req?: null | TransactionCarrier
  /** The fields to write when the conditions hold. */
  set: Record<string, ClaimValue>
}

/**
 * Thrown by `claimUpdate` when it cannot do the update as one atomic statement: the
 * database adapter is not one it knows, or it could not find the collection's table or a
 * field's column. It is thrown before anything is written.
 *
 * Catch it to fall back to something weaker, such as a read followed by a write. Doing
 * that silently inside `claimUpdate` would hide that two callers can then both win.
 */
export class AtomicUpdateUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AtomicUpdateUnavailableError'
  }
}

/** Field types stored as one plain column (or one plain property) of the document itself. */
const TEXT_FIELD_TYPES = new Set(['code', 'email', 'radio', 'select', 'text', 'textarea'])

type FieldConfig = {
  hasMany?: boolean
  localized?: boolean
  name?: string
  options?: Array<{ value: string } | string>
  type: string
}

/**
 * Checks that `value` is something the field can hold and returns it in the form used for
 * the statement. Dates given as text are parsed, so that a condition is about the moment
 * and not about its notation.
 *
 * The checks are the same on every adapter on purpose. Left to the databases, the same
 * mistake has three outcomes: a value outside a select's options is an error on Postgres
 * (the column is an enum), is written without complaint by SQLite and MongoDB, and as a
 * condition silently matches nothing there.
 */
const normalizeValue = (collection: string, field: FieldConfig, value: unknown): ClaimValue => {
  if (value === null) {
    return null
  }
  const fail = (expected: string): never => {
    throw new Error(
      `claimUpdate: field "${field.name}" of collection "${collection}" is a ${field.type} field and takes ${expected} or null`,
    )
  }
  if (field.type === 'checkbox') {
    return typeof value === 'boolean' ? value : fail('a boolean')
  }
  if (field.type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) ? value : fail('a finite number')
  }
  if (field.type === 'date') {
    const date =
      value instanceof Date ? value : typeof value === 'string' ? new Date(value) : undefined
    return date && !Number.isNaN(date.getTime()) ? date : fail('a Date or a date string')
  }
  if (typeof value !== 'string') {
    return fail('a string')
  }
  if ((field.type === 'select' || field.type === 'radio') && Array.isArray(field.options)) {
    const options = field.options.map((option) =>
      typeof option === 'string' ? option : option.value,
    )
    if (!options.includes(value)) {
      return fail('one of its options')
    }
  }
  return value
}

const NUMERIC_TEXT = /^-?\d+(?:\.\d+)?$/
const OBJECT_ID_TEXT = /^[0-9a-f]{24}$/i
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What a collection's ids are, beyond being numbers or text. */
type IdKind = 'number' | 'objectId' | 'text' | 'uuid'

/**
 * Returns `id` in the type the collection's ids have, or `undefined` when no document of
 * the collection can have this id.
 *
 * An id reaches a caller as a number or as text depending on where it came from (a
 * document, a URL, a job's input), and the databases disagree on a comparison between
 * the two: Postgres refuses to compare an integer or UUID column with other text and the
 * MongoDB adapter refuses to make an ObjectId of it, while SQLite finds nothing. Sorting
 * that out here gives every adapter the same answer: such a document does not exist.
 */
const normalizeId = (id: unknown, kind: IdKind): number | string | undefined => {
  if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isFinite(id))) {
    throw new Error('claimUpdate: id must be a number or a string')
  }
  if (kind === 'number') {
    if (typeof id === 'number') {
      return id
    }
    return NUMERIC_TEXT.test(id) ? Number(id) : undefined
  }
  const text = String(id)
  if (kind === 'objectId') {
    return OBJECT_ID_TEXT.test(text) ? text : undefined
  }
  if (kind === 'uuid') {
    return UUID_TEXT.test(text) ? text : undefined
  }
  return text
}

/**
 * Looks up the fields named in `values` and normalizes their values. Only top-level fields
 * holding a single plain value are accepted: those are the ones every adapter stores on
 * the document's own row, where one statement can both test and change them. Localized
 * fields, fields with `hasMany`, relationships, and fields inside groups, arrays or blocks
 * are stored elsewhere or in a shape that differs per adapter.
 */
const resolveFields = (
  payload: Payload,
  collection: string,
  values: Record<string, unknown>,
): Array<{ name: string; value: ClaimValue }> => {
  const fields = payload.collections[collection].config.flattenedFields as FieldConfig[]

  return Object.entries(values).map(([name, value]) => {
    const field = fields.find((candidate) => candidate.name === name)
    if (!field) {
      throw new Error(`claimUpdate: collection "${collection}" has no top-level field "${name}"`)
    }
    const supported =
      field.type === 'checkbox' ||
      field.type === 'date' ||
      ((field.type === 'number' || TEXT_FIELD_TYPES.has(field.type)) && !field.hasMany)
    if (!supported || (field.localized && payload.config.localization)) {
      throw new Error(
        `claimUpdate: field "${name}" of collection "${collection}" cannot be used: only top-level checkbox, date, number and text-like fields that are not localized and hold one value are supported`,
      )
    }
    return { name, value: normalizeValue(collection, field, value) }
  })
}

/**
 * Changes a document only if it still looks the way the caller expects, and tells whether
 * it did: sets the fields in `set` when every field in `onlyIf` equals the given value,
 * as one atomic statement. Of several callers racing with the same condition (and a `set`
 * that makes the condition false), exactly one gets `true`.
 *
 * Use it to claim something: a pending job (`status: 'pending'` to `'running'`), a flag
 * that may be cleared once, a value that may only be replaced by whoever read the current
 * one. Returns `false`, having written nothing, when a condition does not hold or the
 * document does not exist.
 *
 * How it is done per adapter:
 * - Postgres and SQLite: one `UPDATE … WHERE id = … AND <conditions> RETURNING id`
 *   through the adapter's `execute`. (Payload's own `updateOne` with a `where` selects the
 *   row first and updates it in a second statement, on most supported versions.)
 * - MongoDB: Payload's `payload.db.updateOne` with the conditions in its `where`, which
 *   the adapter runs as a single `findOneAndUpdate`.
 * - Any other adapter: throws `AtomicUpdateUnavailableError`.
 *
 * The update goes straight to the database: no hooks, no access control, no validation
 * and no version is created. `updatedAt` is moved to the current time, as for any other
 * write, unless `set` gives it a value.
 *
 * What goes wrong, the same on every adapter:
 * - a collection with drafts (`versions.drafts`) throws an `Error` before the database is
 *   touched, because Payload would write the old value back on the next update. A
 *   collection with versions but no drafts is accepted;
 * - a field or value `claimUpdate` cannot handle (an unknown, localized or nested field, a
 *   value of the wrong type, a value outside a select's options) throws before the
 *   database is touched;
 * - an id that no document of the collection can have gives `false`;
 * - an error of the database itself (a lock timeout, a serialization failure, a write
 *   conflict) is thrown. On Postgres and SQLite the transaction of `req` stays usable
 *   after it, see `executeSqlUpdate`; a MongoDB transaction is aborted by the server and
 *   can only be rolled back.
 */
export const claimUpdate = async (
  payload: Payload,
  { id, collection, onlyIf = {}, req, set }: ClaimUpdateArgs,
): Promise<boolean> => {
  requirePayload(payload, 'claimUpdate')
  const collectionConfig = payload.collections[collection]?.config
  if (!collectionConfig) {
    throw new Error(`claimUpdate: unknown collection "${collection}"`)
  }
  // With drafts, Payload reads a document for `draft: true` and for the start of every
  // update from its latest version, which lives in the versions table. A statement on the
  // collection's own table leaves that version alone, so the claim would report success
  // while draft reads keep the old value and the next `payload.update` writes it back.
  // This is a plain `Error` and not `AtomicUpdateUnavailableError`, because callers catch
  // that class to fall back to a read followed by a write: the fallback would quietly give
  // up the one-winner guarantee, or repeat the same lost write through `payload.db`, for a
  // collection whose configuration has to change instead. Versions without drafts are not
  // refused: there Payload works from the document's own row, and the claim only lacks a
  // version of its own.
  if (collectionConfig.versions?.drafts) {
    throw new Error(
      `claimUpdate: collection "${collection}" has drafts enabled (versions.drafts) and cannot be claimed on. Payload reads and updates such a document through its latest version, which a direct write to the collection's table does not change, so the next update would write the old value back. Keep the claimed fields in a collection without drafts.`,
    )
  }

  const changes = resolveFields(payload, collection, set)
  const conditions = resolveFields(payload, collection, onlyIf)
  if (changes.length === 0) {
    throw new Error('claimUpdate: `set` must name at least one field')
  }

  const hasUpdatedAt = (collectionConfig.flattenedFields as FieldConfig[]).some(
    (field) => field.name === 'updatedAt' && field.type === 'date',
  )
  if (hasUpdatedAt && !changes.some((change) => change.name === 'updatedAt')) {
    changes.push({ name: 'updatedAt', value: new Date() })
  }

  const db = adapterInternals(payload)
  const customIdType = payload.collections[collection].customIDType
  const idType = customIdType ?? payload.db.defaultIDType

  if (isMongooseAdapter(db)) {
    // Without an id field of its own, a collection's ids are MongoDB ObjectIds.
    const documentId = normalizeId(id, customIdType ? idType : 'objectId')
    if (documentId === undefined) {
      return false
    }
    // Dates travel as ISO text, the form Payload's own operations hand the adapter.
    const plain = (value: ClaimValue) => (value instanceof Date ? value.toISOString() : value)
    const where: Where = {
      and: [
        { id: { equals: documentId } },
        ...conditions.map(({ name, value }) => ({ [name]: { equals: plain(value) } })),
      ],
    }
    const updated = await payload.db.updateOne({
      collection,
      // A fresh object: the adapter rewrites the data it is given into its storage form.
      data: Object.fromEntries(changes.map(({ name, value }) => [name, plain(value)])),
      // `updatedAt` is already among the changes when the collection has it. Left on,
      // Mongoose's own timestamp handling would overwrite a value the caller gave.
      options: { timestamps: false },
      req: (req ?? undefined) as Partial<PayloadRequest> | undefined,
      where,
    })
    return updated !== null && updated !== undefined
  }

  if (db.drizzle && typeof db.execute === 'function' && db.tableNameMap && db.tables) {
    const tableName = db.tableNameMap.get(toSnakeCase(collectionConfig.slug))
    const table = tableName === undefined ? undefined : db.tables[tableName]
    if (!tableName || !table) {
      throw new AtomicUpdateUnavailableError(
        `claimUpdate: no table found for collection "${collection}" in database adapter "${db.name ?? 'unknown'}"`,
      )
    }
    // The table definition maps each field name to its column, so the column name comes
    // from the adapter rather than from a naming rule repeated here.
    const column = (fieldName: string): string => {
      const name = (table[fieldName] as { name?: unknown } | undefined)?.name
      if (typeof name !== 'string') {
        throw new AtomicUpdateUnavailableError(
          `claimUpdate: no column found for field "${fieldName}" of collection "${collection}" in database adapter "${db.name ?? 'unknown'}"`,
        )
      }
      return sqlIdentifier(name)
    }

    const qualifiedTable = db.schemaName
      ? `${sqlIdentifier(db.schemaName)}.${sqlIdentifier(tableName)}`
      : sqlIdentifier(tableName)
    const assignments = changes.map(
      ({ name, value }) => `${column(name)} = ${sqlLiteral(payload, value as SqlValue)}`,
    )
    const dialect = sqlDialect(db)
    const tests = conditions.map(({ name, value }) => {
      if (value === null) {
        return `${column(name)} IS NULL`
      }
      if (value instanceof Date && dialect === 'sqlite') {
        // SQLite keeps a date as the text Payload was given: with or without
        // milliseconds, with any UTC offset, or as a date without a time. Comparing that
        // text with the ISO form of the condition would only match one notation, so the
        // stored text is brought to the same form first (UTC, milliseconds, `Z`).
        return `strftime('%Y-%m-%dT%H:%M:%fZ', ${column(name)}) = ${sqlLiteral(payload, value)}`
      }
      return `${column(name)} = ${sqlLiteral(payload, value as SqlValue)}`
    })
    const idColumn = column('id')
    const isUuidColumn = (table.id as { columnType?: unknown } | undefined)?.columnType === 'PgUUID'
    const documentId = normalizeId(id, isUuidColumn ? 'uuid' : idType)
    if (documentId === undefined) {
      return false
    }

    return await executeSqlUpdate(
      payload,
      req,
      `UPDATE ${qualifiedTable} SET ${assignments.join(', ')} WHERE ${[`${idColumn} = ${sqlIdLiteral(payload, documentId)}`, ...tests].join(' AND ')} RETURNING ${idColumn}`,
    )
  }

  throw new AtomicUpdateUnavailableError(
    `claimUpdate: database adapter "${db.name ?? 'unknown'}" is not supported; it works with Payload's Postgres, SQLite and MongoDB adapters`,
  )
}
