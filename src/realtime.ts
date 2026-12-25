import type { IncomingMessage, ServerResponse } from 'node:http';

interface Subscriber {
  orderId: string;
  res: ServerResponse;
  heartbeat: NodeJS.Timeout;
  close: () => void;
}

/**
 * In-process pub/sub hub for SSE tracking streams. It works for the
 * single-deployable topology this service targets. Multiple replicas would
 * replace publish() with Redis Pub/Sub or similar.
 */
export class RealtimeHub {
  private readonly byOrder = new Map<string, Set<Subscriber>>();
  private closed = false;

  subscribe(
    orderId: string,
    req: IncomingMessage,
    res: ServerResponse,
    initialPayload: Record<string, unknown>,
  ): void {
    if (this.closed) {
      res.statusCode = 503;
      res.end();
      return;
    }

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '*';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    // A small SSE comment flush helps buffering proxies (including Cloudflare
    // quick tunnels) forward the stream before the first real event.
    res.write(`: ${' '.repeat(2048)}\n\n`);
    res.write('retry: 3000\n\n');
    res.write(`data: ${JSON.stringify(initialPayload)}\n\n`);

    let cleaned = false;
    const subscriber: Subscriber = {
      orderId,
      res,
      heartbeat: setInterval(() => {
        if (cleaned) return;
        try {
          res.write(': ping\n\n');
        } catch {
          subscriber.close();
        }
      }, 15000),
      close: () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(subscriber.heartbeat);
        const set = this.byOrder.get(orderId);
        if (set) {
          set.delete(subscriber);
          if (set.size === 0) this.byOrder.delete(orderId);
        }
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // The socket may already be gone.
          }
        }
      },
    };
    subscriber.heartbeat.unref();

    let set = this.byOrder.get(orderId);
    if (!set) {
      set = new Set();
      this.byOrder.set(orderId, set);
    }
    set.add(subscriber);

    req.on('close', () => subscriber.close());
    res.on('error', () => subscriber.close());
  }

  publish(orderId: string, payload: Record<string, unknown>): void {
    const set = this.byOrder.get(orderId);
    if (!set || set.size === 0) return;
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const sub of [...set]) {
      try {
        if (sub.res.writableEnded) {
          sub.close();
          continue;
        }
        sub.res.write(frame);
      } catch {
        sub.close();
      }
    }
  }

  subscriberCount(orderId?: string): number {
    if (orderId) return this.byOrder.get(orderId)?.size ?? 0;
    let total = 0;
    for (const set of this.byOrder.values()) total += set.size;
    return total;
  }

  closeAll(): void {
    this.closed = true;
    for (const set of [...this.byOrder.values()]) {
      for (const sub of [...set]) sub.close();
    }
    this.byOrder.clear();
  }
}
