/**
 * Keyset pagination cursors for article lists.
 *
 * A cursor is the base64url-encoded JSON of the sort value and the id of the
 * last row of the previous page. Lists are ordered by `<sort col> DESC, id DESC`
 * with NULL sort values last (SQLite sorts NULL lowest, so DESC puts them last).
 */

export interface ListCursor {
  /** Sort column value of the last row (null when the column was NULL). */
  v: string | null
  id: number
}

export class InvalidCursorError extends Error {
  constructor() {
    super('Invalid cursor')
    this.name = 'InvalidCursorError'
  }
}

export function encodeCursor(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify({ v: cursor.v, id: cursor.id }), 'utf8').toString('base64url')
}

export function decodeCursor(raw: string): ListCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object') throw new InvalidCursorError()
    const { v, id } = parsed as { v?: unknown; id?: unknown }
    if (typeof id !== 'number' || !Number.isInteger(id)) throw new InvalidCursorError()
    if (v !== null && typeof v !== 'string') throw new InvalidCursorError()
    return { v, id }
  } catch {
    throw new InvalidCursorError()
  }
}

/**
 * SQL condition selecting the rows that come strictly after `cursor` in
 * `<col> DESC, id DESC` order (NULLs last). Binds `@_cursorV` / `@_cursorId`
 * into `params`.
 */
export function cursorCondition(col: string, idCol: string, cursor: ListCursor, params: Record<string, unknown>): string {
  params._cursorId = cursor.id
  if (cursor.v === null) {
    return `(${col} IS NULL AND ${idCol} < @_cursorId)`
  }
  params._cursorV = cursor.v
  return `(${col} < @_cursorV OR (${col} = @_cursorV AND ${idCol} < @_cursorId) OR ${col} IS NULL)`
}

/** Build the cursor pointing at `row` for the given sort field. */
export function cursorFromRow(row: { id: number } & Record<string, unknown>, field: string): ListCursor {
  const v = row[field]
  return { v: typeof v === 'string' ? v : null, id: row.id }
}
