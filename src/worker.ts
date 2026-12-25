import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import {
  claimDueJobs,
  enqueueDispatch,
  publishOrderRefresh,
  reapOffers,
  runDispatchAttempt,
  type ClaimedJob,
} from './dispatch.js';
import type { RealtimeHub } from './realtime.js';

export interface WorkerDeps {
  db: Db;
  config: AppConfig;
  hub: RealtimeHub;
  log?: (message: string, err?: unknown) => void;
}

/**
 * Background dispatch worker. HTTP handlers only write orders and enqueue
 * durable jobs. This worker is the only code that selects riders and creates
 * offers. It also expires offers and marks silent riders offline.
 */
export class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private immediate: NodeJS.Immediate | null = null;
  private started = false;
  private ticking = false;
  private lastReapAt = 0;
  private lastSweepAt = 0;
  private readonly db: Db;
  private readonly config: AppConfig;
  private readonly hub: RealtimeHub;
  private readonly log: (message: string, err?: unknown) => void;

  constructor(deps: WorkerDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.hub = deps.hub;
    this.log = deps.log ?? (() => {});
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.recover();
    // Serverless functions freeze between requests. A fast poll timer there
    // only blocks the event loop with remote database calls, so every request
    // wakes the worker with notify() instead.
    if (!process.env.VERCEL) {
      this.timer = setInterval(() => this.tick(), this.config.workerTickMs);
    }
    this.tick();
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    if (this.immediate) clearImmediate(this.immediate);
    this.timer = null;
    this.immediate = null;
  }

  /** Wake the worker without waiting for the next poll. */
  notify(): void {
    if (!this.started || this.immediate) return;
    this.immediate = setImmediate(() => {
      this.immediate = null;
      this.tick();
    });
  }

  private recover(): void {
    try {
      const now = Date.now();
      this.db
        .prepare("UPDATE dispatch_jobs SET status = 'queued', locked_at = NULL WHERE status = 'processing'")
        .run();
      this.sweepReadyOrders(now);
    } catch (err) {
      this.log('[worker] recovery failed', err);
    }
  }

  private tick(): void {
    if (!this.started || this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      if (now - this.lastReapAt >= 50) {
        this.lastReapAt = now;
        this.reap(now);
      }
      if (now - this.lastSweepAt >= 1000) {
        this.lastSweepAt = now;
        this.sweepReadyOrders(now);
      }
      this.processJobs(now);
    } catch (err) {
      this.log('[worker] tick failed', err);
    } finally {
      this.ticking = false;
    }
  }

  private reap(now: number): void {
    try {
      const result = reapOffers(this.db, this.config, now);
      for (const orderId of result.affectedOrders) {
        publishOrderRefresh(this.db, this.config, this.hub, orderId, 'order_update', now);
      }
    } catch (err) {
      this.log('[worker] offer expiry scan failed', err);
    }
  }

  private sweepReadyOrders(now: number): void {
    try {
      const rows = this.db
        .prepare(
          `SELECT o.id
             FROM orders o
            WHERE o.status = 'READY' AND o.rider_id IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'pending'
              )
              AND NOT EXISTS (
                SELECT 1 FROM dispatch_jobs j
                 WHERE j.order_id = o.id AND j.type = 'dispatch'
                   AND j.status IN ('queued', 'processing')
              )
            LIMIT 500`,
        )
        .all() as Array<{ id: string }>;
      for (const row of rows) enqueueDispatch(this.db, row.id, now);
    } catch (err) {
      this.log('[worker] ready-order sweep failed', err);
    }
  }

  private processJobs(now: number): void {
    // Bound one tick so a large burst does not block the event loop forever.
    for (let batch = 0; batch < 10; batch++) {
      let jobs: ClaimedJob[];
      try {
        jobs = claimDueJobs(this.db, now, 100);
      } catch (err) {
        this.log('[worker] could not claim jobs', err);
        return;
      }
      if (jobs.length === 0) return;

      for (const job of jobs) this.processJob(job, now);
      if (jobs.length < 100) return;
    }
  }

  private processJob(job: ClaimedJob, now: number): void {
    try {
      if (job.type === 'dispatch' && job.order_id) {
        const orderId = job.order_id;
        const result = runDispatchAttempt(this.db, this.config, orderId, now);
        this.db.prepare('DELETE FROM dispatch_jobs WHERE id = ?').run(job.id);
        if (result.action === 'offered' || (result.action === 'wait' && result.changed)) {
          publishOrderRefresh(this.db, this.config, this.hub, orderId, 'order_update', now);
        }
      } else {
        this.db.prepare('DELETE FROM dispatch_jobs WHERE id = ?').run(job.id);
      }
    } catch (err) {
      this.retryOrDropJob(job, now, err);
    }
  }

  private retryOrDropJob(job: ClaimedJob, now: number, err: unknown): void {
    try {
      const attempts = job.attempts + 1;
      if (attempts >= 10) {
        this.db.prepare('DELETE FROM dispatch_jobs WHERE id = ?').run(job.id);
        this.log(`[worker] dropped job ${job.id} after ${attempts} attempts`, err);
        return;
      }
      this.db
        .prepare(
          `UPDATE dispatch_jobs
              SET status = 'queued', attempts = ?, run_at = ?, locked_at = NULL, updated_at = ?
            WHERE id = ?`,
        )
        .run(attempts, now + this.config.dispatchRetryMs, now, job.id);
    } catch (retryErr) {
      this.log(`[worker] could not requeue job ${job.id}`, retryErr);
    }
  }
}
