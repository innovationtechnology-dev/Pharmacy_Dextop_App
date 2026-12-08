import { AsyncLocalStorage } from 'async_hooks';
import sqlite3 from 'sqlite3';
import { getDatabaseConnection } from '../database/database.connection';

/**
 * All services share ONE SQLite connection. A raw BEGIN/COMMIT on it is visible to every
 * request, so two overlapping transactions (double-click, two networked terminals) used to
 * fail with "cannot start a transaction within a transaction" and the loser's ROLLBACK undid
 * the winner's half-written sale/purchase. withTransaction() runs transactions one at a time,
 * and statements from outside the active transaction wait until it finishes.
 * Module-level so every DatabaseService instance shares the same lock.
 */
const txContext = new AsyncLocalStorage<number>();
let txQueue: Promise<void> = Promise.resolve();
let activeTx: { id: number; done: Promise<void> } | null = null;
let txSeq = 0;

export class DatabaseService {
  private connection: any;

  constructor() {
    this.connection = getDatabaseConnection();
  }

  private get db(): sqlite3.Database {
    return this.connection.getDatabase();
  }

  /** Wait while another request's transaction owns the connection. */
  private async waitForForeignTransaction(): Promise<void> {
    while (activeTx && txContext.getStore() !== activeTx.id) {
      // eslint-disable-next-line no-await-in-loop
      await activeTx.done;
    }
  }

  /**
   * Run `fn` inside BEGIN/COMMIT, rolling back if it throws. Transactions are serialized;
   * a nested call simply joins the outer transaction.
   */
  public async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (activeTx && txContext.getStore() === activeTx.id) {
      return fn();
    }

    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = txQueue;
    txQueue = previous.then(() => done);
    await previous;
    const id = ++txSeq;
    activeTx = { id, done };

    try {
      return await txContext.run(id, async () => {
        await this.execute('BEGIN TRANSACTION');
        try {
          const result = await fn();
          await this.execute('COMMIT');
          return result;
        } catch (error) {
          await this.execute('ROLLBACK').catch((rollbackErr) =>
            console.error('Rollback failed:', rollbackErr)
          );
          throw error;
        }
      });
    } finally {
      activeTx = null;
      release();
    }
  }

  /**
   * Execute a SELECT query and return all results
   */
  public async query(sql: string, params: any[] = []): Promise<any[]> {
    await this.waitForForeignTransaction();
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => {
        if (err) {
          console.error('Database query error: ', err);
          reject(err);
          return;
        }
        resolve(rows);
      });
    });
  }

  /**
   * Execute a single row query (returns first result)
   */
  public async queryOne(sql: string, params: any[] = []): Promise<any | null> {
    await this.waitForForeignTransaction();
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err, row) => {
        if (err) {
          console.error('Database query error: ', err);
          reject(err);
          return;
        }
        resolve(row || null);
      });
    });
  }

  /**
   * Execute an INSERT, UPDATE, or DELETE query
   */
  public async execute(sql: string, params: any[] = []): Promise<sqlite3.RunResult> {
    await this.waitForForeignTransaction();
    return new Promise((resolve, reject) => {
      const MAX_RETRIES = 5;
      const RETRY_DELAY_MS = 500;

      const runWithRetry = (attempt: number) => {
        // Serialize to prevent concurrent writes on this connection
        this.db.serialize(() => {
          this.db.run(sql, params, function (err) {
            if (err) {
              // Transparent retry for SQLITE_BUSY to avoid "database is locked" flakiness
              const code = (err as any).code;
              if (code === 'SQLITE_BUSY' && attempt < MAX_RETRIES) {
                const nextAttempt = attempt + 1;
                const delay = RETRY_DELAY_MS;
                setTimeout(() => runWithRetry(nextAttempt), delay);
                return;
              }

              console.error('Database execute error: ', err);
              console.error('SQL:', sql);
              console.error('Params:', params);
              reject(err);
              return;
            }
            resolve(this);
          });
        });
      };

      runWithRetry(0);
    });
  }

  /**
   * Run several statements in one sqlite3_exec call. SQLite holds the connection for the whole
   * script, so no other request's statement (e.g. a BEGIN/COMMIT) can run in between.
   * No parameter binding: only pass SQL built from trusted, already-validated values.
   */
  public async executeScript(sql: string): Promise<void> {
    await this.waitForForeignTransaction();
    return new Promise((resolve, reject) => {
      this.db.exec(sql, (err) => (err ? reject(err) : resolve()));
    });
  }

  /**
   * Execute a transaction with multiple queries
   */
  public async transaction(queries: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.db.serialize(() => {
        this.db.run('BEGIN TRANSACTION');

        let completed = 0;
        let hasError = false;

        queries.forEach((sql) => {
          this.db.run(sql, (err) => {
            if (err && !hasError) {
              hasError = true;
              this.db.run('ROLLBACK', () => {
                reject(err);
              });
              return;
            }

            completed++;
            if (completed === queries.length && !hasError) {
              this.db.run('COMMIT', (commitErr) => {
                if (commitErr) {
                  reject(commitErr);
                  return;
                }
                resolve();
              });
            }
          });
        });
      });
    });
  }
}

// Singleton instance to prevent multiple DatabaseService instances
let databaseServiceInstance: DatabaseService | null = null;

export const getDatabaseService = (): DatabaseService => {
  if (!databaseServiceInstance) {
    databaseServiceInstance = new DatabaseService();
  }
  return databaseServiceInstance;
};

export default DatabaseService;
