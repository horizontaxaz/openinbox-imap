// D1-compatible SQLite adapter backed by Node's built-in node:sqlite (DatabaseSync).
// Zero native compilation needed (works cleanly on amd64 & arm64 in Docker) with full FTS5,
// WAL mode, foreign keys, and transactional batch() support.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

function normalizeParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return String(value);
}

function toPlainObject<T>(row: unknown): T {
  if (row && typeof row === 'object') return { ...(row as Record<string, unknown>) } as T;
  return row as T;
}

function isReaderSql(sql: string): boolean {
  const cleaned = sql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim();
  return /^(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(cleaned) || /\bRETURNING\b/i.test(cleaned);
}

function makeMeta(db: DatabaseSync, changes = 0, lastRowId = 0): D1Meta & Record<string, unknown> {
  let sizeAfter = 0;
  try {
    const pagesRow = db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined;
    const sizeRow = db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined;
    if (typeof pagesRow?.page_count === 'number' && typeof sizeRow?.page_size === 'number') {
      sizeAfter = pagesRow.page_count * sizeRow.page_size;
    }
  } catch {
    // ignore pragma error
  }
  return {
    duration: 0,
    size_after: sizeAfter,
    rows_read: 0,
    rows_written: changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  };
}

class SqlitePreparedStatement implements D1PreparedStatement {
  private readonly params: SQLInputValue[];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    params: unknown[] = [],
  ) {
    this.params = params.map(normalizeParam);
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqlitePreparedStatement(this.db, this.sql, values);
  }

  _runInBatch<T = Record<string, unknown>>(): D1Result<T> {
    const stmt = this.db.prepare(this.sql);
    if (isReaderSql(this.sql)) {
      const rows = stmt.all(...this.params).map((r) => toPlainObject<T>(r));
      return {
        results: rows,
        success: true,
        meta: makeMeta(this.db, 0, 0),
      };
    }
    const info = stmt.run(...this.params);
    const changes = Number(info.changes ?? 0);
    const lastRowId = Number(info.lastInsertRowid ?? 0);
    return {
      results: [] as T[],
      success: true,
      meta: makeMeta(this.db, changes, lastRowId),
    };
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = isReaderSql(this.sql) ? (stmt.get(...this.params) as Record<string, unknown> | undefined) : undefined;
    if (!row) return null;
    if (colName !== undefined) return (row[colName] ?? null) as T | null;
    return toPlainObject<T>(row);
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this._runInBatch<T>();
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this._runInBatch<T>();
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const stmt = this.db.prepare(this.sql);
    const rows = isReaderSql(this.sql) ? (stmt.all(...this.params) as Record<string, unknown>[]) : [];
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const values = rows.map((r) => cols.map((c) => r[c]) as unknown as T);
    if (options?.columnNames) return [cols, ...values];
    return values;
  }
}

export interface LocalSqliteDatabase extends D1Database {
  readonly rawDb: DatabaseSync;
  close(): void;
}

export function openSqliteD1(dbPath: string): LocalSqliteDatabase {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');

  const d1: LocalSqliteDatabase = {
    rawDb,
    close() {
      rawDb.close();
    },
    prepare(query: string): D1PreparedStatement {
      return new SqlitePreparedStatement(rawDb, query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      rawDb.exec('BEGIN IMMEDIATE');
      try {
        const results = (statements as SqlitePreparedStatement[]).map((s) => s._runInBatch<T>());
        rawDb.exec('COMMIT');
        return results;
      } catch (e) {
        try {
          rawDb.exec('ROLLBACK');
        } catch {
          // ignore rollback failure if already aborted
        }
        throw e;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      const start = Date.now();
      rawDb.exec(query);
      return { count: 1, duration: Date.now() - start };
    },
    withSession(): D1DatabaseSession {
      throw new Error('D1 sessions are not used in local SQLite mode.');
    },
    async dump(): Promise<ArrayBuffer> {
      throw new Error('dump() is not implemented for local SQLite.');
    },
  };

  return d1;
}
