/**
 * Rebuild a damaged SQLite file ("database disk image is malformed") into a new, healthy one,
 * copying every row that can still be read.
 *
 * Typical cause: the database was copied while the app was running and its "-wal" file was left
 * behind, so some pages the main file points to are missing. Rows stored on those pages cannot be
 * brought back by any tool; everything else is kept. Each table is read in rowid order in small
 * chunks; when a read hits a damaged page, the scan skips ahead to the next readable rowid.
 */

export interface SalvageTableReport {
  table: string;
  copied: number;
  /** True when part of the table could not be read (rows in damaged pages are lost). */
  damaged: boolean;
}

export interface SalvageReport {
  tables: SalvageTableReport[];
  skippedIndexes: string[];
}

type Db = any;

const CHUNK = 500;
const MAX_ROWID = 2 ** 53 - 1;

const quoteIdent = (name: string) => `"${String(name).replace(/"/g, '""')}"`;

function open(sqlite3: any, file: string, mode?: number): Promise<Db> {
  return new Promise((resolve, reject) => {
    const db = mode === undefined
      ? new sqlite3.Database(file, (err: any) => (err ? reject(err) : resolve(db)))
      : new sqlite3.Database(file, mode, (err: any) => (err ? reject(err) : resolve(db)));
  });
}

const all = (db: Db, sql: string, params: any[] = []): Promise<any[]> =>
  new Promise((resolve, reject) => db.all(sql, params, (err: any, rows: any[]) => (err ? reject(err) : resolve(rows))));

const run = (db: Db, sql: string, params: any[] = []): Promise<void> =>
  new Promise((resolve, reject) => db.run(sql, params, (err: any) => (err ? reject(err) : resolve())));

const exec = (db: Db, sql: string): Promise<void> =>
  new Promise((resolve, reject) => db.exec(sql, (err: any) => (err ? reject(err) : resolve())));

const close = (db: Db): Promise<void> => new Promise((resolve) => db.close(() => resolve()));

/** First rowid > `after` that can be read, skipping damaged ranges; null when none is left. */
async function nextReadableRowid(src: Db, table: string, after: number): Promise<number | null> {
  const probe = async (from: number): Promise<number | null | 'err'> => {
    try {
      const rows = await all(src, `SELECT rowid AS r FROM ${quoteIdent(table)} WHERE rowid >= ? ORDER BY rowid LIMIT 1`, [from]);
      return rows.length ? Number(rows[0].r) : null;
    } catch {
      return 'err';
    }
  };

  // Gallop forward until a probe succeeds, then narrow down so as few rows as possible are skipped.
  let bad = after;
  let step = 1;
  let good: number | null = null;
  let goodAt = -1;
  while (after + step <= MAX_ROWID) {
    const at = after + step;
    // eslint-disable-next-line no-await-in-loop
    const res = await probe(at);
    if (res !== 'err') {
      if (res === null) {
        good = null;
        goodAt = at;
      } else {
        good = res;
        goodAt = at;
      }
      break;
    }
    bad = at;
    step *= 2;
  }
  if (goodAt < 0) return null;

  // Binary search for the smallest readable start between the last failing and first good probe.
  let lo = bad + 1;
  let hi = goodAt;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    // eslint-disable-next-line no-await-in-loop
    const res = await probe(mid);
    if (res === 'err') {
      lo = mid + 1;
    } else {
      hi = mid;
      good = res;
    }
  }
  return good;
}

async function copyTable(src: Db, dest: Db, table: string): Promise<SalvageTableReport> {
  const cols = await all(src, `PRAGMA table_info(${quoteIdent(table)})`);
  const names = cols.map((c: any) => c.name as string);
  const colList = names.map(quoteIdent).join(', ');
  const insertSql = `INSERT OR IGNORE INTO ${quoteIdent(table)} (rowid, ${colList}) VALUES (?, ${names.map(() => '?').join(', ')})`;
  const selectSql = `SELECT rowid AS __rid, ${colList} FROM ${quoteIdent(table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`;

  let copied = 0;
  let damaged = false;
  let last = -MAX_ROWID;
  let limit = CHUNK;

  for (;;) {
    let rows: any[];
    try {
      // eslint-disable-next-line no-await-in-loop
      rows = await all(src, selectSql, [last, limit]);
    } catch {
      damaged = true;
      if (limit > 1) {
        // Re-read this stretch one row at a time to keep everything before the damage.
        limit = 1;
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const next = await nextReadableRowid(src, table, last);
      if (next === null) break;
      last = next - 1;
      limit = CHUNK;
      continue;
    }

    if (rows.length === 0) break;
    for (const row of rows) {
      // eslint-disable-next-line no-await-in-loop
      await run(dest, insertSql, [row.__rid, ...names.map((n) => row[n])]);
      copied += 1;
      last = Number(row.__rid);
    }
    if (limit === 1) limit = CHUNK;
  }

  return { table, copied, damaged };
}

/**
 * Rebuild `srcPath` into a new database at `destPath` (overwritten). `sqlite3` is the module
 * returned by require('sqlite3'). Throws when even the schema cannot be read.
 */
export async function salvageDatabase(sqlite3: any, srcPath: string, destPath: string): Promise<SalvageReport> {
  const fs = require('fs');
  for (const f of [destPath, `${destPath}-wal`, `${destPath}-shm`, `${destPath}-journal`]) fs.rmSync(f, { force: true });

  const src = await open(sqlite3, srcPath, sqlite3.OPEN_READONLY);
  const dest = await open(sqlite3, destPath);
  try {
    const schema = await all(
      src,
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'`
    );

    const tables = schema.filter((s: any) => s.type === 'table');
    const later = schema.filter((s: any) => s.type !== 'table');

    await exec(dest, 'PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = OFF;');
    await exec(dest, 'BEGIN');
    for (const t of tables) {
      // eslint-disable-next-line no-await-in-loop
      await exec(dest, t.sql);
    }

    const report: SalvageReport = { tables: [], skippedIndexes: [] };
    for (const t of tables) {
      // eslint-disable-next-line no-await-in-loop
      report.tables.push(await copyTable(src, dest, t.name));
    }
    await exec(dest, 'COMMIT');

    // Indexes, triggers and views after the data. A UNIQUE index can fail on rows that were
    // half-written in the damaged file; skip it rather than lose the import.
    for (const s of later) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await exec(dest, s.sql);
      } catch (err) {
        console.warn(`[salvage] skipped ${s.type} ${s.name}:`, (err as Error)?.message);
        report.skippedIndexes.push(s.name);
      }
    }

    // AUTOINCREMENT counters: keep the highest value either file knows about, so ids are never reused.
    try {
      const seq = await all(src, 'SELECT name, seq FROM sqlite_sequence');
      for (const s of seq) {
        // eslint-disable-next-line no-await-in-loop
        await run(dest, 'UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?', [s.seq, s.name]);
      }
    } catch {
      /* no AUTOINCREMENT tables, or sqlite_sequence unreadable: counters follow copied ids */
    }

    return report;
  } catch (err) {
    await exec(dest, 'ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await close(src);
    await close(dest);
  }
}
