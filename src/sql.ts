import type { Payload } from 'payload'

import snakeCase from 'to-snake-case'

import type { SqlDialect } from './adapter.js'
import type { TransactionCarrier } from './transaction.js'

import { adapterInternals, sqlDialect } from './adapter.js'
import { getSharedState } from './sharedState.js'
import { getTransactionSession, requirePayload } from './transaction.js'

/**
 * Building blocks for one-statement conditional updates on Payload's Drizzle adapters
 * (Postgres, SQLite).
 *
 * Payload's Local API can only write absolute values, and its `where` updates read the
 * matching rows before writing them. "Change this row only if it still looks like that"
 * and "subtract n if at least n is left" therefore need a statement of their own, so that
 * the database applies it to one caller at a time. `claimUpdate` covers the equality case;
 * these pieces are exported for statements it cannot express, such as counters.
 *
 * The adapter's `execute` takes SQL text without parameters, so every value is inlined.
 * The `sql*` functions below are the only way a value should reach that text: each one
 * validates or escapes what it is given.
 */

/**
 * Converts a collection slug or field name to the table or column name Payload's Drizzle
 * adapters derive from it (`workflow-runs` and `workflowRuns` both become `workflow_runs`).
 * It is the same conversion Payload uses, so the result can be given to `resolveSqlTable`.
 */
export const toSnakeCase = (value: string): string => snakeCase(value)

/** Quotes a table or column name, so that reserved words and mixed case are taken literally. */
export const sqlIdentifier = (name: string): string => {
  if (name.includes('\0')) {
    throw new Error('Unexpected NUL character in an SQL identifier')
  }
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * The dialect the literals for `payload`'s database are written in. Literals are not the
 * same text on every database (see `sqlLiteral`), so there is none for a database this
 * library does not know.
 */
const requireSqlDialect = (payload: Payload, helper: string): SqlDialect => {
  requirePayload(payload, helper)
  const db = adapterInternals(payload)
  const dialect = sqlDialect(db)
  if (!dialect) {
    throw new Error(
      `${helper}: database adapter "${db.name ?? 'unknown'}" is not one of Payload's Drizzle adapters, so there is no SQL dialect to write a literal in`,
    )
  }
  return dialect
}

const numberLiteral = (value: number, what: string): string => {
  if (!Number.isFinite(value)) {
    throw new Error(`Expected a finite number${what} but got ${value}`)
  }
  // `String(-0)` is `0`, so the sign test must be on the text. A negative number is
  // wrapped in parentheses because a caller may put it right after a minus sign
  // (`"stock"-${literal}`), and two minus signs in a row start an SQL comment that hides
  // the rest of the statement, its WHERE clause included.
  const text = String(value)
  return text.startsWith('-') ? `(${text})` : text
}

const textLiteral = (dialect: SqlDialect, value: string): string => {
  if (value.includes('\0')) {
    throw new Error('Unexpected NUL character in a text value')
  }
  const quoted = value.replace(/'/g, "''")
  if (dialect === 'postgres' && value.includes('\\')) {
    // How Postgres reads a backslash in an ordinary literal depends on the setting
    // `standard_conforming_strings`, which a server, a role or a single connection can
    // turn off: the backslash then escapes the character after it, and `\'` no longer ends
    // the literal. An escape string (`E'…'`) with every backslash doubled is read the same
    // way under either setting, so nothing has to be known about the connection the
    // statement will run on. The space keeps the `E` from merging with a word in front.
    return ` E'${quoted.replace(/\\/g, '\\\\')}'`
  }
  // SQLite never treats a backslash as special, and has no escape strings.
  return `'${quoted}'`
}

/** The values `sqlLiteral` can write. */
export type SqlValue = boolean | Date | null | number | string

/**
 * A value as an SQL literal for the database of `payload`:
 * - `null` becomes `NULL` (compare with `IS NULL`, not `=`);
 * - booleans become `TRUE` / `FALSE`;
 * - numbers must be finite; a negative one is written in parentheses, so that it cannot
 *   form a comment (`--`) with a minus sign in front of it;
 * - dates become their ISO 8601 text, the form Payload writes to SQLite and one Postgres
 *   converts to a timestamp;
 * - text gets its single quotes doubled. On Postgres, text with a backslash is written as
 *   an escape string (`E'…'`), which Postgres reads the same whether or not
 *   `standard_conforming_strings` is on.
 *
 * The literal is only valid for the database of the `payload` it was made with. Throws on
 * an adapter that is not one of Payload's Drizzle adapters.
 */
export const sqlLiteral = (payload: Payload, value: SqlValue): string => {
  const dialect = requireSqlDialect(payload, 'sqlLiteral')
  if (value === null) {
    return 'NULL'
  }
  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE'
  }
  if (typeof value === 'number') {
    return numberLiteral(value, '')
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Expected a valid date')
    }
    return `'${value.toISOString()}'`
  }
  if (typeof value !== 'string') {
    throw new Error(`Cannot write a value of type ${typeof value} as an SQL literal`)
  }
  return textLiteral(dialect, value)
}

/**
 * A document id as an SQL literal for the database of `payload`: a number as a number, a
 * text id (a UUID, a custom id of any content) as quoted text, both written as
 * `sqlLiteral` writes them.
 *
 * The literal has the type of the value it is given, and Postgres refuses to compare a
 * column with a literal of another type (an integer id column with `'abc'`, a UUID column
 * with text that is no UUID). Pass the id in the type the collection uses.
 */
export const sqlIdLiteral = (payload: Payload, id: number | string): string => {
  const dialect = requireSqlDialect(payload, 'sqlIdLiteral')
  if (typeof id === 'number') {
    return numberLiteral(id, ' as document id')
  }
  if (typeof id !== 'string') {
    throw new Error(`Expected a number or a string as document id but got ${typeof id}`)
  }
  return textLiteral(dialect, id)
}

/**
 * Resolves the SQL table behind `defaultTableName` and checks that it has every column in
 * `columns`. Returns the table name, quoted and qualified with the Postgres schema when
 * the adapter uses one, ready to be put into a statement.
 *
 * `defaultTableName` is the name Payload derives when nothing is customised:
 * `toSnakeCase(slug)` for a collection, with `_<field>` appended for one of its array
 * fields (`products_variants`). A collection given a `dbName` is found under its default
 * name too.
 *
 * Returns `undefined` when the adapter is not a Drizzle adapter, or the table or one of
 * the columns is not there (a field with a different name, a localized field, which lives
 * in another table). The caller then has no atomic statement and must decide what to do
 * instead.
 */
export const resolveSqlTable = (
  payload: Payload,
  defaultTableName: string,
  columns: string[] = [],
): string | undefined => {
  const db = adapterInternals(payload)
  if (!db.drizzle || typeof db.execute !== 'function' || !db.tableNameMap || !db.tables) {
    return undefined
  }

  const tableName = db.tableNameMap.get(defaultTableName) ?? defaultTableName
  const table = db.tables[tableName]
  if (!table) {
    return undefined
  }

  const columnNames = new Set(
    Object.values(table)
      .map((column) => (column as { name?: unknown } | null)?.name)
      .filter((name): name is string => typeof name === 'string'),
  )
  if (!columns.every((column) => columnNames.has(column))) {
    return undefined
  }

  return db.schemaName
    ? `${sqlIdentifier(db.schemaName)}.${sqlIdentifier(tableName)}`
    : sqlIdentifier(tableName)
}

/**
 * The error to throw for a statement the database refused.
 *
 * The adapter's own error is not passed on because its message is the whole statement,
 * with every inlined value, which then ends up in logs and error reports. The database's
 * reason (in the adapter error's `cause` on current Payload versions, the error itself on
 * older ones) becomes the message and the `cause`, so a caller can still read its `code`
 * (`40001` for a serialization failure, `55P03` for a lock timeout on Postgres).
 */
const statementError = (error: unknown): Error => {
  const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error
  const message = reason instanceof Error ? reason.message : String(reason)
  return new Error(`The database refused the statement: ${message}`, { cause: reason })
}

// The name of the savepoint around a statement that joins a Postgres transaction. One
// name is enough because the statements of a transaction are sent one after another (see
// `inOrder`), so two of these savepoints are never open at the same time.
const SAVEPOINT = sqlIdentifier('payload_tx_statement')

// The last statement this library sent on each open transaction, by the transaction's
// database handle. Shared between the copies of the library in a process, which may all
// send statements on the same transaction.
const lastStatementBySession = getSharedState(
  'sqlStatementsBySession',
  () => new WeakMap<object, Promise<unknown>>(),
)

/**
 * Runs `statement` after every statement this library sent earlier on the same
 * transaction has finished. A statement that joins a Postgres transaction is sent between
 * a savepoint and its release; were two of them sent at once, undoing a failed one would
 * also undo the other.
 */
const inOrder = <T>(session: object, statement: () => Promise<T>): Promise<T> => {
  const previous = lastStatementBySession.get(session) ?? Promise.resolve()
  const result = previous.then(statement)
  // The next statement waits for this one whether it succeeds or fails.
  lastStatementBySession.set(
    session,
    result.catch(() => undefined),
  )
  return result
}

/**
 * Runs one `UPDATE … RETURNING` statement on a Drizzle adapter and tells whether it
 * changed a row. The statement must end in a `RETURNING` clause: the returned rows are
 * the only result both Postgres and SQLite report in the same shape.
 *
 * The statement runs in the transaction of `req` when it has an open one, so it sees that
 * transaction's writes, is rolled back with it, and does not wait on rows it has locked.
 * Without one (pass `undefined`) it runs, and commits, on its own.
 *
 * When the database refuses the statement, the error thrown has the database's reason as
 * its message and its error as `cause`; the statement and its values are not repeated. A
 * transaction the statement had joined stays usable: on Postgres, where a failed
 * statement otherwise leaves its transaction unable to do anything but roll back (and a
 * later COMMIT is answered with a rollback, without an error), the statement runs inside
 * a savepoint that is rolled back when it fails. That only covers statements sent through
 * this function; do not send other statements on the same transaction at the same time.
 *
 * Throws when the adapter is not a Drizzle adapter; check with `resolveSqlTable` first.
 */
export const executeSqlUpdate = async (
  payload: Payload,
  req: null | TransactionCarrier | undefined,
  raw: string,
): Promise<boolean> => {
  requirePayload(payload, 'executeSqlUpdate')
  const db = adapterInternals(payload)
  const execute = db.execute
  if (!db.drizzle || typeof execute !== 'function') {
    throw new Error(
      `Database adapter "${db.name ?? 'unknown'}" cannot run raw SQL: it is not one of Payload's Drizzle adapters`,
    )
  }
  if (typeof raw !== 'string') {
    throw new TypeError('executeSqlUpdate: the third argument must be the SQL statement')
  }

  const session = await getTransactionSession<object>(payload, req)
  const send = async (statement: string): Promise<boolean> => {
    const result = (await execute({ db: session, drizzle: db.drizzle, raw: statement })) as
      { rows?: unknown[] } | undefined
    return (result?.rows?.length ?? 0) > 0
  }

  // SQLite undoes a failed statement on its own and leaves the transaction as it was.
  if (!session || sqlDialect(db) !== 'postgres') {
    try {
      return await send(raw)
    } catch (error) {
      throw statementError(error)
    }
  }

  return await inOrder(session, async () => {
    try {
      await send(`SAVEPOINT ${SAVEPOINT}`)
    } catch (error) {
      // The transaction was already unusable; the statement would fail the same way.
      throw statementError(error)
    }
    let changed: boolean
    try {
      changed = await send(raw)
    } catch (error) {
      try {
        await send(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
        await send(`RELEASE SAVEPOINT ${SAVEPOINT}`)
      } catch {
        // The connection is gone, and the transaction with it. The reason the statement
        // failed is the error worth reporting.
      }
      throw statementError(error)
    }
    await send(`RELEASE SAVEPOINT ${SAVEPOINT}`)
    return changed
  })
}
