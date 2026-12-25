import {
  MessageChannel,
  Worker,
  receiveMessageOnPort,
  type MessagePort,
} from 'node:worker_threads';
// Keep the clients in the serverless bundle. The worker thread loads them at runtime.
import { createClient as traceLibsqlClient } from '@libsql/client';
import { createClient as traceTursoClient } from '@tursodatabase/serverless/compat';
import type { Db } from './db.js';

void traceLibsqlClient;
void traceTursoClient;

/**
 * The application uses better-sqlite3's synchronous API. Turso is remote and
 * async, so the main thread sends each call to a worker thread and waits on
 * shared memory for the result. This keeps all existing SQL code unchanged.
 */
const WORKER_SOURCE = `
// Use process.getBuiltinModule so this code runs as either CommonJS or ESM.
const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads');
const signal = new Int32Array(workerData.signal);

let loading = null;
let connection = null;
let tx = null;

function loadClient() {
  if (!loading) {
    loading = (async () => {
      // turso:// is the Turso engine; libsql://, https:// and file: use libSQL.
      const mod = /^turso:/i.test(workerData.url)
        ? await import('@tursodatabase/serverless/compat')
        : await import('@libsql/client');
      connection = mod.createClient({ url: workerData.url, authToken: workerData.authToken });
      return connection;
    })();
  }
  return loading;
}

function normalize(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = normalize(value[key]);
    return out;
  }
  return value;
}

async function execute(sql, args) {
  const target = tx || (await loadClient());
  return target.execute(args === undefined ? sql : { sql, args });
}

async function handle(msg) {
  if (msg.op === 'ping') return { ok: true };
  if (msg.op === 'exec') {
    const client = await loadClient();
    await client.executeMultiple(msg.sql);
    return null;
  }
  if (msg.op === 'get' || msg.op === 'all' || msg.op === 'run') {
    const result = await execute(msg.sql, msg.args);
    if (msg.op === 'run') {
      return {
        changes: Number(result.rowsAffected || 0),
        lastInsertRowid: normalize(result.lastInsertRowid || 0),
      };
    }
    if (msg.op === 'get') return normalize(result.rows[0]);
    return normalize(result.rows);
  }
  if (msg.op === 'begin') {
    const client = await loadClient();
    tx = await client.transaction(msg.mode === 'deferred' ? 'deferred' : 'write');
    return null;
  }
  if (msg.op === 'commit') {
    if (tx) {
      const current = tx;
      tx = null;
      await current.commit();
      current.close();
    }
    return null;
  }
  if (msg.op === 'rollback') {
    if (tx) {
      const current = tx;
      tx = null;
      try {
        await current.rollback();
      } finally {
        current.close();
      }
    }
    return null;
  }
  if (msg.op === 'close') {
    if (tx) {
      try { tx.close(); } catch {}
      tx = null;
    }
    if (connection) {
      try { connection.close(); } catch {}
      connection = null;
    }
    return null;
  }
  throw new Error('Unknown database operation: ' + msg.op);
}

parentPort.on('message', async (msg) => {
  let result = null;
  let error = null;
  try {
    result = await handle(msg);
  } catch (err) {
    error = {
      message: err && err.message ? err.message : String(err),
      code: err && err.code ? String(err.code) : undefined,
    };
  }
  workerData.replyPort.postMessage({ result, error });
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
`;

interface WorkerReply {
  result?: unknown;
  error?: { message: string; code?: string } | null;
}

class TursoDatabase {
  private readonly worker: Worker;
  private readonly replyPort: MessagePort;
  private readonly signal: Int32Array;
  private closed = false;
  private workerError: Error | null = null;

  constructor(url: string, authToken: string) {
    this.signal = new Int32Array(new SharedArrayBuffer(4));
    const channel = new MessageChannel();
    this.replyPort = channel.port1;
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        url,
        authToken,
        signal: this.signal.buffer,
        replyPort: channel.port2,
      },
      transferList: [channel.port2],
    });
    this.worker.unref();
    this.replyPort.unref();
    const fail = (err: Error) => {
      if (!this.workerError) this.workerError = err;
      if (!this.closed) {
        Atomics.store(this.signal, 0, -1);
        Atomics.notify(this.signal, 0);
      }
    };
    this.worker.on('error', (err: Error) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
    this.worker.on('exit', (code: number) => {
      if (!this.closed) {
        fail(new Error('The shared database worker exited with code ' + code + '.'));
      }
    });
  }

  private call(op: string, payload: Record<string, unknown> = {}): unknown {
    if (this.closed) throw new Error('The database connection is closed.');
    if (this.workerError) throw this.workerError;
    Atomics.store(this.signal, 0, 0);
    this.worker.postMessage({ op, ...payload });
    const status = Atomics.wait(this.signal, 0, 0, 20000);
    if (status === 'timed-out') throw new Error('The shared database request timed out.');
    if (this.signal[0] === -1) {
      throw this.workerError ?? new Error('The shared database worker stopped.');
    }
    const incoming = receiveMessageOnPort(this.replyPort);
    if (!incoming) throw new Error('The shared database worker returned no response.');
    const reply = incoming.message as WorkerReply;
    if (reply.error) {
      const err = new Error(reply.error.message) as Error & { code?: string };
      if (reply.error.code) err.code = reply.error.code;
      throw err;
    }
    return reply.result;
  }

  prepare(sql: string) {
    return {
      get: (...args: unknown[]) => this.call('get', { sql, args }),
      all: (...args: unknown[]) => this.call('all', { sql, args }),
      run: (...args: unknown[]) => this.call('run', { sql, args }),
    };
  }

  exec(sql: string): void {
    this.call('exec', { sql });
  }

  // Remote databases manage journal and foreign key behavior on the server.
  pragma(_sql: string): void {}

  transaction(fn: (...args: unknown[]) => unknown) {
    const run = (mode: 'deferred' | 'write') => (...args: unknown[]) => {
      this.call('begin', { mode });
      try {
        const result = fn(...args);
        this.call('commit');
        return result;
      } catch (err) {
        try {
          this.call('rollback');
        } catch {
          // Keep the original error.
        }
        throw err;
      }
    };
    const tx = run('write') as ((...args: unknown[]) => unknown) & {
      immediate: (...args: unknown[]) => unknown;
      deferred: (...args: unknown[]) => unknown;
      exclusive: (...args: unknown[]) => unknown;
    };
    tx.immediate = run('write');
    tx.deferred = run('deferred');
    tx.exclusive = run('write');
    return tx;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.replyPort.close();
    } catch {
      // The port may already be closed.
    }
    void this.worker.terminate();
  }
}

export function createTursoDatabase(url: string, authToken: string): Db {
  return new TursoDatabase(url, authToken) as unknown as Db;
}
